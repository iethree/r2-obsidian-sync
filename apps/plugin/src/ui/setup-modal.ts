// The setup flow (plan §6.1):
//   1. Server: the Worker URL plus the admin secret or a pairing code.
//   2. Account: create one (passphrase, then the recovery key, shown once) or
//      unlock the existing one. A device that enrolled with a pairing code
//      instead waits for the pairing device to wrap MK to it (plan §3.2), so
//      it needs no passphrase.
//   3. Vault: connect this Obsidian vault to a new or existing remote vault.
// A device that is already enrolled starts at step 2.

import { type App, Modal, Notice, Setting } from "obsidian";
import {
  AccountClient,
  checkNewPassphrase,
  createAccount,
  createRemoteVault,
  hasAccount,
  listRemoteVaults,
  MIN_PASSPHRASE_LENGTH,
  normalizeServerUrl,
  type RemoteVault,
  unlockAccount,
} from "../account.ts";
import {
  enrollWithPairingCode,
  PAIRING_POLL_MS,
  PAIRING_WAIT_MS,
  type PairingEnrolment,
  poll,
  receivePairedKey,
} from "../devices.ts";
import type PrivateSyncPlugin from "../main.ts";
import { isEnrolled } from "../settings.ts";
import { describeProblem } from "../status.ts";
import { ApiError } from "../sync/api.ts";
import { RecoveryFlow, recoveryLink } from "./recovery-flow.ts";

export class SetupModal extends Modal {
  /** The master key once created or unlocked. Wiped when the modal closes. */
  private mk: Uint8Array | null = null;
  private closed = false;
  private readonly recovery: RecoveryFlow;

  constructor(
    app: App,
    private readonly plugin: PrivateSyncPlugin,
  ) {
    super(app);
    this.recovery = new RecoveryFlow({
      plugin,
      page: (intro) => this.page(intro),
      back: () => this.unlockStep(),
      done: async (mk) => {
        this.mk?.fill(0);
        this.mk = mk.slice();
        await this.vaultStep();
      },
    });
  }

  override onOpen(): void {
    this.closed = false;
    this.setTitle("Set up encrypted sync");
    if (isEnrolled(this.plugin.settings)) void this.accountStep();
    else this.serverStep();
  }

  override onClose(): void {
    this.closed = true;
    this.recovery.dispose();
    this.contentEl.empty();
    this.mk?.fill(0);
    this.mk = null;
  }

  // ----------------------------------------------------------- helpers

  private page(intro: string): { el: HTMLElement; error: HTMLElement } {
    const el = this.contentEl;
    el.empty();
    el.createEl("p", { text: intro });
    const error = el.createDiv({ cls: "privatesync-error" });
    return { el, error };
  }

  /** Runs `task` with the button disabled, showing failures in `error`. */
  private async busy(
    button: HTMLButtonElement,
    label: string,
    error: HTMLElement,
    task: () => Promise<void>,
  ): Promise<void> {
    const original = button.textContent ?? "";
    button.disabled = true;
    button.setText(label);
    error.setText("");
    try {
      await task();
    } catch (e) {
      error.setText(message(e));
      button.disabled = false;
      button.setText(original);
    }
  }

  // ------------------------------------------------------ 1. server

  private serverStep(): void {
    const settings = this.plugin.settings;
    const { el, error } = this.page(
      "Step 1 of 3: connect to your sync server. The first device uses the server's admin secret; later devices use a pairing code from a device that is already set up.",
    );
    let url = settings.serverUrl;
    let kind: "admin" | "pairing" = "admin";
    let secret = "";
    new Setting(el)
      .setName("Server URL")
      .setDesc("The URL of your Cloudflare Worker.")
      .addText((t) =>
        t
          .setPlaceholder("https://privatesync.infopanel.org")
          .setValue(url)
          .onChange((v) => (url = v)),
      );
    let secretSetting: Setting | null = null;
    new Setting(el).setName("Sign in with").addDropdown((d) =>
      d
        .addOption("admin", "Admin secret (first device)")
        .addOption("pairing", "Pairing code (another device)")
        .setValue(kind)
        .onChange((v) => {
          kind = v as typeof kind;
          secretSetting?.setName(
            kind === "admin" ? "Admin secret" : "Pairing code",
          );
          secretSetting?.setDesc(
            kind === "admin"
              ? ""
              : 'In Settings > Devices on a device that is set up, choose "Pair" to get a code.',
          );
          if (secretInput) {
            secretInput.type = kind === "admin" ? "password" : "text";
            secretInput.placeholder =
              kind === "admin" ? "" : "ABCDE-FGHJK-MNPQR-STVWX";
          }
        }),
    );
    let secretInput: HTMLInputElement | null = null;
    secretSetting = new Setting(el).setName("Admin secret").addText((t) => {
      secretInput = t.inputEl;
      t.inputEl.type = "password";
      t.onChange((v) => (secret = v.trim()));
    });
    new Setting(el).addButton((b) =>
      b
        .setButtonText("Connect")
        .setCta()
        .onClick(() =>
          this.busy(b.buttonEl, "Connecting…", error, async () => {
            const serverUrl = normalizeServerUrl(url);
            if (!secret)
              throw new Error(
                kind === "admin"
                  ? "Enter the admin secret."
                  : "Enter the pairing code.",
              );
            const transport = this.plugin.transport;
            let pairing: PairingEnrolment | null = null;
            let enrolled: { deviceId: string; deviceToken: string };
            if (kind === "admin") {
              enrolled = await new AccountClient(serverUrl, transport).enroll({
                kind,
                adminSecret: secret,
              });
            } else {
              pairing = await enrollWithPairingCode(
                serverUrl,
                transport,
                secret,
              );
              enrolled = pairing;
            }
            await this.plugin.disconnect();
            Object.assign(settings, {
              serverUrl,
              deviceId: enrolled.deviceId,
              deviceToken: enrolled.deviceToken,
            });
            await this.plugin.saveSettings();
            if (pairing) await this.pairingStep(pairing);
            else await this.accountStep();
          }),
        ),
    );
  }

  // ----------------------------------------------------- 2. pairing

  /** Waits for the device that showed the code to wrap MK to this one. */
  private async pairingStep(enrolment: PairingEnrolment): Promise<void> {
    const { el, error } = this.page(
      "Step 2 of 3: waiting for the other device to finish pairing. Keep its pairing window open. It shows this fingerprint when it is done; check that they match:",
    );
    el.createEl("pre", {
      text: enrolment.fingerprint,
      cls: "privatesync-recovery-key",
    });
    const passphraseButton = (s: Setting) =>
      s.addButton((b) =>
        b
          .setButtonText("Use the passphrase instead")
          .onClick(() => void this.accountStep()),
      );
    passphraseButton(new Setting(el));
    let mk: Uint8Array | null;
    try {
      mk = await poll(
        () => receivePairedKey(this.plugin.accountClient(), enrolment),
        {
          intervalMs: PAIRING_POLL_MS,
          deadline: Date.now() + PAIRING_WAIT_MS,
          cancelled: () => this.closed,
        },
      );
    } catch (e) {
      if (this.closed) return;
      const { el: page, error: err } = this.page("Pairing failed.");
      err.setText(message(e));
      passphraseButton(new Setting(page));
      return;
    }
    if (this.closed) return;
    if (!mk) {
      error.setText("The other device did not finish pairing in time.");
      new Setting(el).addButton((b) =>
        b
          .setButtonText("Keep waiting")
          .setCta()
          .onClick(() => void this.pairingStep(enrolment)),
      );
      return;
    }
    this.mk = mk;
    await this.plugin.keepPairedDeviceKey(enrolment.seed);
    enrolment.seed.fill(0);
    enrolment.key.fill(0);
    new Notice("Paired. This device can unlock without your passphrase.");
    await this.vaultStep();
  }

  // ----------------------------------------------------- 2. account

  private async accountStep(): Promise<void> {
    const { el, error } = this.page("Step 2 of 3: checking the account…");
    let exists: boolean;
    try {
      exists = await hasAccount(this.plugin.accountClient());
    } catch (e) {
      error.setText(message(e));
      new Setting(el)
        .addButton((b) =>
          b.setButtonText("Retry").onClick(() => void this.accountStep()),
        )
        .addButton((b) =>
          b
            .setButtonText("Use another server")
            .onClick(() => this.serverStep()),
        );
      return;
    }
    if (exists) this.unlockStep();
    else this.createStep();
  }

  private unlockStep(): void {
    const { el, error } = this.page(
      `Step 2 of 3: this server already has an account. Enter its passphrase to unlock it on this device. (Server: ${this.plugin.settings.serverUrl})`,
    );
    let passphrase = "";
    new Setting(el).setName("Passphrase").addText((t) => {
      t.inputEl.type = "password";
      t.inputEl.autocomplete = "current-password";
      t.onChange((v) => (passphrase = v));
    });
    new Setting(el)
      .addButton((b) =>
        b
          .setButtonText("Unlock")
          .setCta()
          .onClick(() =>
            this.busy(
              b.buttonEl,
              "Unlocking… (this can take a few seconds)",
              error,
              async () => {
                this.mk = await unlockAccount(
                  this.plugin.accountClient(),
                  passphrase,
                );
                await this.vaultStep();
              },
            ),
          ),
      )
      .addButton((b) =>
        b.setButtonText("Use another server").onClick(() => this.serverStep()),
      );
    recoveryLink(el, () => this.recovery.start());
  }

  private createStep(): void {
    const { el, error } = this.page(
      "Step 2 of 3: create your account. Your files are encrypted with a key that only your passphrase, your recovery key and your set-up devices can unlock. The server cannot recover it: if you lose the passphrase, the recovery key and every device, your synced data is lost.",
    );
    let passphrase = "";
    let confirm = "";
    new Setting(el)
      .setName("Passphrase")
      .setDesc(
        `At least ${MIN_PASSPHRASE_LENGTH} characters. A few random words work well.`,
      )
      .addText((t) => {
        t.inputEl.type = "password";
        t.inputEl.autocomplete = "new-password";
        t.onChange((v) => (passphrase = v));
      });
    new Setting(el).setName("Confirm passphrase").addText((t) => {
      t.inputEl.type = "password";
      t.inputEl.autocomplete = "new-password";
      t.onChange((v) => (confirm = v));
    });
    new Setting(el).addButton((b) =>
      b
        .setButtonText("Create account")
        .setCta()
        .onClick(() =>
          this.busy(
            b.buttonEl,
            "Creating… (this can take a few seconds)",
            error,
            async () => {
              checkNewPassphrase(passphrase, confirm);
              const created = await createAccount(
                this.plugin.accountClient(),
                passphrase,
              );
              this.mk = created.mk;
              this.recoveryStep(created.recoveryKey);
            },
          ),
        ),
    );
  }

  private recoveryStep(recoveryKey: string): void {
    const { el } = this.page(
      "Your recovery key. It unlocks your account if you forget the passphrase. Print it or store it somewhere safe and offline. It is shown only this once.",
    );
    el.createEl("pre", { text: recoveryKey, cls: "privatesync-recovery-key" });
    let saved = false;
    let next: HTMLButtonElement | null = null;
    new Setting(el).addButton((b) =>
      b.setButtonText("Copy").onClick(async () => {
        await navigator.clipboard.writeText(recoveryKey);
        new Notice(
          "Recovery key copied. Store it safely, then clear your clipboard.",
        );
      }),
    );
    new Setting(el).setName("I have saved my recovery key").addToggle((t) =>
      t.onChange((v) => {
        saved = v;
        if (next) next.disabled = !saved;
      }),
    );
    new Setting(el).addButton((b) => {
      next = b.buttonEl;
      b.buttonEl.disabled = true;
      b.setButtonText("Continue")
        .setCta()
        .onClick(() => {
          if (saved) void this.vaultStep();
        });
    });
  }

  // ------------------------------------------------------- 3. vault

  private async vaultStep(): Promise<void> {
    const mk = this.mk;
    if (!mk) return this.unlockStep();
    const { el, error } = this.page("Step 3 of 3: loading your vaults…");
    let vaults: RemoteVault[];
    try {
      vaults = await listRemoteVaults(this.plugin.accountClient(), mk);
    } catch (e) {
      error.setText(message(e));
      new Setting(el).addButton((b) =>
        b.setButtonText("Retry").onClick(() => void this.vaultStep()),
      );
      return;
    }
    el.empty();
    el.createEl("p", {
      text: "Step 3 of 3: choose the remote vault this Obsidian vault syncs with. If both already have files, they are merged; a file that differs on both sides keeps your version and gets a conflict copy of the other.",
    });
    const err = el.createDiv({ cls: "privatesync-error" });
    for (const v of vaults) {
      new Setting(el)
        .setName(v.name)
        .setDesc(
          v.vaultId === this.plugin.settings.vaultId ? "Connected now" : "",
        )
        .addButton((b) =>
          b
            .setButtonText("Connect")
            .onClick(() =>
              this.busy(b.buttonEl, "Connecting…", err, () =>
                this.finish(mk, v),
              ),
            ),
        );
    }
    let name = this.app.vault.getName();
    new Setting(el)
      .setName("New remote vault")
      .setDesc("Its name is encrypted.")
      .addText((t) => t.setValue(name).onChange((v) => (name = v.trim())))
      .addButton((b) =>
        b
          .setButtonText("Create and connect")
          .setCta()
          .onClick(() =>
            this.busy(b.buttonEl, "Creating…", err, async () => {
              if (!name) throw new Error("Enter a name.");
              const vault = await createRemoteVault(
                this.plugin.accountClient(),
                mk,
                name,
              );
              await this.finish(mk, vault);
            }),
          ),
      );
  }

  private async finish(mk: Uint8Array, vault: RemoteVault): Promise<void> {
    await this.plugin.connectVault(mk, vault);
    new Notice(`Syncing with ${vault.name}.`);
    this.close();
  }
}

function message(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === "invalid_admin_secret") return "Wrong admin secret.";
    if (e.code === "invalid_pairing_code") {
      return "That pairing code is unknown, used or expired.";
    }
  }
  return describeProblem(e).message;
}
