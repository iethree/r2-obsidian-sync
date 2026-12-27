// Rotating the master key (plan §3.2), usually right after a revocation:
//   1. The passphrase (required), and whether to keep the recovery key (type
//      it in) or make a new one (the default).
//   2. A new recovery key is shown and must be confirmed as saved before the
//      old one is replaced.
//   3. The rotation is sent: one request replaces the keyring, every device
//      wrap and every vault's wrapped key.

import { type App, Modal, Notice, Setting } from "obsidian";
import {
  type PreparedRotation,
  prepareRotation,
  type RecoveryChoice,
  type RotationResult,
} from "../devices.ts";
import type PrivateSyncPlugin from "../main.ts";
import { describeProblem } from "../status.ts";

export class RotateModal extends Modal {
  private prepared: PreparedRotation | null = null;

  constructor(
    app: App,
    private readonly plugin: PrivateSyncPlugin,
    private readonly options: { reason?: string; onClose?: () => void } = {},
  ) {
    super(app);
  }

  override onOpen(): void {
    this.setTitle("Rotate the master key");
    this.choose();
  }

  override onClose(): void {
    this.prepared?.dispose();
    this.prepared = null;
    this.contentEl.empty();
    this.options.onClose?.();
  }

  private page(intro: string): { el: HTMLElement; error: HTMLElement } {
    const el = this.contentEl;
    el.empty();
    el.createEl("p", { text: intro });
    const error = el.createDiv({ cls: "privatesync-error" });
    return { el, error };
  }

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
      error.setText(describeProblem(e).message);
      button.disabled = false;
      button.setText(original);
    }
  }

  // ------------------------------------------------------- 1. choose

  private choose(): void {
    const { el, error } = this.page(
      `${this.options.reason ? `${this.options.reason} ` : ""}Rotating makes a new master key and rewraps every vault key, every remaining device, your passphrase and your recovery key under it. Files are not re-encrypted. A revoked device that kept the old key cannot open what is wrapped under the new one.`,
    );
    let passphrase = "";
    let kind: RecoveryChoice["kind"] = "new";
    let recoveryKey = "";
    new Setting(el).setName("Passphrase").addText((t) => {
      t.inputEl.type = "password";
      t.inputEl.autocomplete = "current-password";
      t.onChange((v) => (passphrase = v));
    });
    let keySetting: Setting | null = null;
    new Setting(el)
      .setName("Recovery key")
      .setDesc(
        "The recovery key is wrapped under the master key too. Keep it by typing it in, or replace it with a new one.",
      )
      .addDropdown((d) =>
        d
          .addOption("new", "Make a new recovery key")
          .addOption("keep", "Keep my current recovery key")
          .setValue(kind)
          .onChange((v) => {
            kind = v as RecoveryChoice["kind"];
            keySetting?.settingEl.toggle(kind === "keep");
          }),
      );
    keySetting = new Setting(el)
      .setName("Current recovery key")
      .addTextArea((t) => {
        t.inputEl.rows = 2;
        t.setPlaceholder("XXXX-XXXX-…").onChange((v) => (recoveryKey = v));
      });
    keySetting.settingEl.toggle(false);
    new Setting(el)
      .addButton((b) =>
        b
          .setButtonText("Continue")
          .setCta()
          .onClick(() =>
            this.busy(
              b.buttonEl,
              "Checking… (this can take a few seconds)",
              error,
              async () => {
                if (!passphrase) throw new Error("Enter your passphrase.");
                this.prepared?.dispose();
                this.prepared = await prepareRotation(
                  this.plugin.accountClient(),
                  passphrase,
                  kind === "keep" ? { kind, recoveryKey } : { kind },
                  this.plugin.registryTracker,
                );
                if (this.prepared.newRecoveryKey) {
                  this.confirmRecoveryKey(this.prepared.newRecoveryKey);
                } else {
                  this.ready();
                }
              },
            ),
          ),
      )
      .addButton((b) => b.setButtonText("Not now").onClick(() => this.close()));
  }

  // ------------------------------------------- 2. new recovery key

  private confirmRecoveryKey(recoveryKey: string): void {
    const { el, error } = this.page(
      "Your new recovery key. Print it or store it somewhere safe and offline. It is shown only this once. Your current recovery key stops working when you rotate.",
    );
    el.createEl("pre", { text: recoveryKey, cls: "privatesync-recovery-key" });
    new Setting(el).addButton((b) =>
      b.setButtonText("Copy").onClick(async () => {
        await navigator.clipboard.writeText(recoveryKey);
        new Notice(
          "Recovery key copied. Store it safely, then clear your clipboard.",
        );
      }),
    );
    let rotate: HTMLButtonElement | null = null;
    new Setting(el).setName("I have saved my new recovery key").addToggle((t) =>
      t.onChange((v) => {
        if (rotate) rotate.disabled = !v;
      }),
    );
    new Setting(el)
      .addButton((b) => {
        rotate = b.buttonEl;
        b.buttonEl.disabled = true;
        b.setButtonText("Rotate")
          .setCta()
          .onClick(() => this.commit(b.buttonEl, error));
      })
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
  }

  private ready(): void {
    const { el, error } = this.page(
      "Ready to rotate. Your passphrase and recovery key stay the same.",
    );
    new Setting(el)
      .addButton((b) =>
        b
          .setButtonText("Rotate")
          .setCta()
          .onClick(() => this.commit(b.buttonEl, error)),
      )
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
  }

  // ------------------------------------------------------ 3. commit

  private commit(button: HTMLButtonElement, error: HTMLElement): void {
    const prepared = this.prepared;
    if (!prepared) return this.choose();
    void this.busy(button, "Rotating…", error, async () => {
      try {
        this.done(await this.plugin.commitRotation(prepared));
        this.prepared = null;
      } catch (e) {
        if (e instanceof Error && e.name === "KeyringChangedError") {
          this.prepared = null;
          this.choose();
        }
        throw e;
      }
    });
  }

  private done(result: RotationResult): void {
    const vaults = result.vaults.length - result.skippedVaults.length;
    const { el } = this.page(
      `The master key was rotated: ${vaults} vault key${vaults === 1 ? "" : "s"} and ${result.devices} device${result.devices === 1 ? "" : "s"} rewrapped.`,
    );
    if (result.skippedVaults.length > 0) {
      el.createEl("p", {
        cls: "privatesync-error",
        text: `${result.skippedVaults.length} vault(s) did not open with the old key and were left as they were: ${result.skippedVaults.join(", ")}.`,
      });
    }
    new Notice("Master key rotated.");
    new Setting(el).addButton((b) =>
      b
        .setButtonText("Done")
        .setCta()
        .onClick(() => this.close()),
    );
  }
}
