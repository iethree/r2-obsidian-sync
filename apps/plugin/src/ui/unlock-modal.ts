// Asks for the passphrase when there is no remembered unlock (plan §6.1), or
// the recovery key if the passphrase is forgotten (recovery-flow.ts).

import { type App, Modal, Setting } from "obsidian";
import { unlockAccount } from "../account.ts";
import type PrivateSyncPlugin from "../main.ts";
import { describeProblem } from "../status.ts";
import { RecoveryFlow, recoveryLink } from "./recovery-flow.ts";

export class UnlockModal extends Modal {
  private readonly recovery: RecoveryFlow;

  constructor(
    app: App,
    private readonly plugin: PrivateSyncPlugin,
  ) {
    super(app);
    this.recovery = new RecoveryFlow({
      plugin,
      page: (intro) => this.page(intro),
      back: () => this.passphraseStep(),
      done: async (mk) => {
        await this.plugin.unlockWith(mk, "trusted");
        this.close();
      },
    });
  }

  override onOpen(): void {
    this.setTitle(
      `Unlock sync for ${this.plugin.settings.vaultName || "this vault"}`,
    );
    this.passphraseStep();
  }

  override onClose(): void {
    this.recovery.dispose();
    this.contentEl.empty();
  }

  private page(intro: string | null): { el: HTMLElement; error: HTMLElement } {
    const el = this.contentEl;
    el.empty();
    if (intro) el.createEl("p", { text: intro });
    const error = el.createDiv({ cls: "privatesync-error" });
    return { el, error };
  }

  private passphraseStep(): void {
    const { el, error } = this.page(null);
    let passphrase = "";
    const submit = async (button: HTMLButtonElement) => {
      if (!passphrase || button.disabled) return;
      error.setText("");
      button.disabled = true;
      button.setText("Unlocking… (this can take a few seconds)");
      try {
        const mk = await unlockAccount(this.plugin.accountClient(), passphrase);
        try {
          await this.plugin.unlockWith(mk);
        } finally {
          mk.fill(0);
        }
        this.close();
      } catch (e) {
        error.setText(
          e instanceof Error && e.name === "WrongPassphraseError"
            ? "Wrong passphrase."
            : describeProblem(e).message,
        );
        button.disabled = false;
        button.setText("Unlock");
      }
    };
    let unlockButton: HTMLButtonElement | null = null;
    new Setting(el).setName("Passphrase").addText((text) => {
      text.inputEl.type = "password";
      text.inputEl.autocomplete = "current-password";
      text.onChange((v) => (passphrase = v));
      text.inputEl.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && unlockButton) void submit(unlockButton);
      });
      window.setTimeout(() => text.inputEl.focus(), 0);
    });
    new Setting(el)
      .addButton((b) => {
        unlockButton = b.buttonEl;
        b.setButtonText("Unlock")
          .setCta()
          .onClick(() => void submit(b.buttonEl));
      })
      .addButton((b) => b.setButtonText("Not now").onClick(() => this.close()));
    recoveryLink(el, () => this.recovery.start());
  }
}
