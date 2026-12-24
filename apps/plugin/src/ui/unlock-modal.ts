// Asks for the passphrase when there is no remembered unlock (plan §6.1).

import { type App, Modal, Setting } from "obsidian";
import { unlockAccount } from "../account.ts";
import type R2SyncPlugin from "../main.ts";
import { describeProblem } from "../status.ts";

export class UnlockModal extends Modal {
  constructor(
    app: App,
    private readonly plugin: R2SyncPlugin,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    this.setTitle(
      `Unlock sync for ${this.plugin.settings.vaultName || "this vault"}`,
    );
    let passphrase = "";
    const error = contentEl.createDiv({ cls: "r2os-error" });
    const submit = async (button: HTMLButtonElement) => {
      if (!passphrase) return;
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
    new Setting(contentEl).setName("Passphrase").addText((text) => {
      text.inputEl.type = "password";
      text.inputEl.autocomplete = "current-password";
      text.onChange((v) => (passphrase = v));
      text.inputEl.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && unlockButton) void submit(unlockButton);
      });
      window.setTimeout(() => text.inputEl.focus(), 0);
    });
    new Setting(contentEl)
      .addButton((b) => {
        unlockButton = b.buttonEl;
        b.setButtonText("Unlock")
          .setCta()
          .onClick(() => void submit(b.buttonEl));
      })
      .addButton((b) => b.setButtonText("Not now").onClick(() => this.close()));
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
