// Runs garbage collection (plan §4.4, §6.5): a dry run first, then, if the
// user confirms with the admin secret, the deletion. The secret lives only in
// this modal while it is open; it is never saved.

import { type App, Modal, Notice, Setting } from "obsidian";
import { gcResultSummary, gcSummary } from "../gc-summary.ts";
import type PrivateSyncPlugin from "../main.ts";
import { retentionPolicy } from "../settings.ts";
import { describeProblem } from "../status.ts";
import { type GcOptions, type GcPlan, planGc, runGc } from "../sync/gc.ts";

export class GcModal extends Modal {
  private gc: GcOptions | null = null;
  private adminSecret = "";
  /** The dry run or deletion in flight; the key is wiped once it settles. */
  private work: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(
    app: App,
    private readonly plugin: PrivateSyncPlugin,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.setTitle("Clean up old versions");
    this.work = this.dryRun();
  }

  private async dryRun(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("p", { text: "Reading the vault's history…" });
    try {
      this.gc = this.plugin.gcOptions();
      if (!this.gc) throw new Error("unlock the vault first");
      // Upload this device's pending changes, so the plan sees them.
      await this.plugin.session?.flush();
      const plan = await planGc(
        this.gc,
        retentionPolicy(this.plugin.settings),
        Date.now(),
      );
      if (!this.closed) this.render(plan);
    } catch (e) {
      if (!this.closed) this.showError(e);
    }
  }

  private render(plan: GcPlan): void {
    const { contentEl } = this;
    contentEl.empty();
    const summary = gcSummary(plan);
    for (const line of summary.lines) contentEl.createEl("p", { text: line });
    if (summary.nothingToDo) {
      new Setting(contentEl).addButton((b) =>
        b.setButtonText("Close").onClick(() => this.close()),
      );
      return;
    }
    const error = contentEl.createDiv({ cls: "privatesync-error" });
    new Setting(contentEl)
      .setName("Admin secret")
      .setDesc(
        "The server's ADMIN_SECRET. Used for this cleanup only; never saved.",
      )
      .addText((text) => {
        text.inputEl.type = "password";
        text.inputEl.autocomplete = "off";
        text.onChange((v) => (this.adminSecret = v));
      });
    new Setting(contentEl)
      .addButton((b) =>
        b
          .setButtonText("Delete")
          .setWarning()
          .onClick(() => {
            const gc = this.gc;
            if (!this.adminSecret || !gc) return;
            error.setText("");
            b.setDisabled(true);
            b.setButtonText("Deleting…");
            this.work = runGc(gc, plan, this.adminSecret).then(
              (result) => {
                new Notice(gcResultSummary(result));
                this.close();
              },
              (e) => {
                if (this.closed) {
                  new Notice(`Cleanup failed: ${describeProblem(e).message}`);
                  return;
                }
                error.setText(describeProblem(e).message);
                b.setDisabled(false);
                b.setButtonText("Delete");
              },
            );
          }),
      )
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
  }

  private showError(e: unknown): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createDiv({
      cls: "privatesync-error",
      text: `Could not read the history: ${describeProblem(e).message}`,
    });
    new Setting(contentEl).addButton((b) =>
      b.setButtonText("Close").onClick(() => this.close()),
    );
  }

  override onClose(): void {
    this.closed = true;
    this.adminSecret = "";
    const gc = this.gc;
    this.gc = null;
    // A deletion keeps running if the modal closes; wipe the key after it.
    void this.work.finally(() => gc?.keys.meta.fill(0));
    this.contentEl.empty();
  }
}
