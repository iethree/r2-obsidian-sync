// Lists the conflict copies made since the user last cleared the list (plan
// §4.3, §6.5).

import { type App, Modal, Setting } from "obsidian";
import type PrivateSyncPlugin from "../main.ts";

export interface ConflictEntry {
  /** The file that kept the local version. */
  path: string;
  /** Where the other device's version was written. */
  copyPath: string;
  deviceId: string;
  at: number;
}

export class ConflictsModal extends Modal {
  constructor(
    app: App,
    private readonly plugin: PrivateSyncPlugin,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.setTitle("Sync conflicts");
    this.render();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    const entries = this.plugin.conflicts;
    if (entries.length === 0) {
      contentEl.createEl("p", { text: "No conflicts." });
      return;
    }
    contentEl.createEl("p", {
      text: "These files were edited here and on another device at the same time. Your version kept its name; the other device's version was saved next to it. Compare them, keep what you need and delete the copy.",
    });
    for (const c of entries) {
      new Setting(contentEl)
        .setName(c.path)
        .setDesc(
          `Other version: ${c.copyPath} (device ${c.deviceId}, ${new Date(c.at).toLocaleString()})`,
        )
        .addButton((b) =>
          b.setButtonText("Open yours").onClick(() => this.openFile(c.path)),
        )
        .addButton((b) =>
          b.setButtonText("Open copy").onClick(() => this.openFile(c.copyPath)),
        );
    }
    new Setting(contentEl).addButton((b) =>
      b.setButtonText("Clear list").onClick(() => {
        this.plugin.clearConflicts();
        this.close();
      }),
    );
  }

  private openFile(path: string): void {
    void this.app.workspace.openLinkText(path, "", true);
    this.close();
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
