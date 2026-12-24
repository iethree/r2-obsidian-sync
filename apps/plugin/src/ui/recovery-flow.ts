// "Use recovery key instead", shared by the unlock modal and setup's unlock
// step (plan §3.2):
//   1. The printed recovery key. A typo fails its checksum; another account's
//      key fails to open the wrap. Each says so.
//   2. A new passphrase, required: MK is not used until the keyring holds it
//      under the new passphrase, so the forgotten one stops working.
// The logic is in recovery.ts.

import { Setting } from "obsidian";
import { checkNewPassphrase, MIN_PASSPHRASE_LENGTH } from "../account.ts";
import type PrivateSyncPlugin from "../main.ts";
import {
  type RecoveryUnlock,
  resetPassphrase,
  unlockWithRecoveryKey,
} from "../recovery.ts";
import { describeProblem } from "../status.ts";

export interface RecoveryFlowHost {
  plugin: PrivateSyncPlugin;
  /** Clears the modal and shows `intro`; returns where to render and the error line. */
  page(intro: string): { el: HTMLElement; error: HTMLElement };
  /** Back to the passphrase. */
  back(): void;
  /**
   * Called with MK once the new passphrase is stored. The flow wipes `mk`
   * when this returns, so keep a copy if it is needed later.
   */
  done(mk: Uint8Array): Promise<void>;
}

export class RecoveryFlow {
  private unlocked: RecoveryUnlock | null = null;

  constructor(private readonly host: RecoveryFlowHost) {}

  start(): void {
    this.dispose();
    const { el, error } = this.host.page(
      "Enter the recovery key you printed or saved when you created the account. Case, spaces and hyphens do not matter. You will then choose a new passphrase.",
    );
    let typed = "";
    const submit = (button: HTMLButtonElement) =>
      busy(button, "Checking…", error, async () => {
        if (!typed.trim()) throw new Error("Enter your recovery key.");
        this.unlocked = await unlockWithRecoveryKey(
          this.host.plugin.accountClient(),
          typed,
        );
        this.newPassphraseStep();
      });
    let button: HTMLButtonElement | null = null;
    new Setting(el).setName("Recovery key").addTextArea((t) => {
      t.setPlaceholder("XXXX-XXXX-XXXX-…");
      t.inputEl.rows = 3;
      t.inputEl.spellcheck = false;
      t.inputEl.autocapitalize = "characters";
      t.inputEl.addClass("privatesync-recovery-input");
      t.onChange((v) => (typed = v));
      t.inputEl.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && button) {
          ev.preventDefault();
          void submit(button);
        }
      });
      window.setTimeout(() => t.inputEl.focus(), 0);
    });
    new Setting(el)
      .addButton((b) => {
        button = b.buttonEl;
        b.setButtonText("Continue")
          .setCta()
          .onClick(() => void submit(b.buttonEl));
      })
      .addButton((b) =>
        b.setButtonText("Use passphrase instead").onClick(() => {
          this.dispose();
          this.host.back();
        }),
      );
  }

  /** Wipes MK if the flow did not finish. Call when the modal closes. */
  dispose(): void {
    this.unlocked?.mk.fill(0);
    this.unlocked = null;
  }

  private newPassphraseStep(): void {
    const { el, error } = this.host.page(
      "Recovery key accepted. Choose a new passphrase: it replaces the forgotten one on every device. Your recovery key keeps working.",
    );
    let passphrase = "";
    let confirm = "";
    new Setting(el)
      .setName("New passphrase")
      .setDesc(
        `At least ${MIN_PASSPHRASE_LENGTH} characters. A few random words work well.`,
      )
      .addText((t) => {
        t.inputEl.type = "password";
        t.inputEl.autocomplete = "new-password";
        t.onChange((v) => (passphrase = v));
        window.setTimeout(() => t.inputEl.focus(), 0);
      });
    new Setting(el).setName("Confirm new passphrase").addText((t) => {
      t.inputEl.type = "password";
      t.inputEl.autocomplete = "new-password";
      t.onChange((v) => (confirm = v));
    });
    new Setting(el).addButton((b) =>
      b
        .setButtonText("Save passphrase and unlock")
        .setCta()
        .onClick(() =>
          busy(
            b.buttonEl,
            "Saving… (this can take a few seconds)",
            error,
            async () => {
              checkNewPassphrase(passphrase, confirm);
              const unlocked = this.unlocked;
              if (!unlocked) throw new Error("Enter the recovery key again.");
              await resetPassphrase(
                this.host.plugin.accountClient(),
                unlocked,
                passphrase,
              );
              this.unlocked = null;
              try {
                await this.host.done(unlocked.mk);
              } catch (e) {
                this.savedButFailed(e);
              } finally {
                unlocked.mk.fill(0);
              }
            },
          ),
        ),
    );
  }

  /** The new passphrase is stored, but opening the vault failed. */
  private savedButFailed(e: unknown): void {
    const { el, error } = this.host.page(
      "Your new passphrase is saved, but unlocking failed. Unlock with the new passphrase.",
    );
    error.setText(describeProblem(e).message);
    new Setting(el).addButton((b) =>
      b
        .setButtonText("Unlock with passphrase")
        .setCta()
        .onClick(() => this.host.back()),
    );
  }
}

/** "Forgot your passphrase? Use recovery key instead", under a passphrase field. */
export function recoveryLink(el: HTMLElement, onClick: () => void): void {
  const p = el.createEl("p", {
    text: "Forgot your passphrase? ",
    cls: "privatesync-recovery-link",
  });
  p.createEl("a", {
    text: "Use recovery key instead",
    href: "#",
  }).addEventListener("click", (ev) => {
    ev.preventDefault();
    onClick();
  });
}

/** Runs `task` with the button disabled, showing failures in `error`. */
async function busy(
  button: HTMLButtonElement,
  label: string,
  error: HTMLElement,
  task: () => Promise<void>,
): Promise<void> {
  if (button.disabled) return;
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
