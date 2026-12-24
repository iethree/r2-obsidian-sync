// A yes/no question with a warning-styled confirm button.

import { type App, Modal, Setting } from "obsidian";

export class ConfirmModal extends Modal {
  constructor(
    app: App,
    private readonly options: {
      title: string;
      message: string;
      confirm: string;
      onConfirm: () => void;
    },
  ) {
    super(app);
  }

  override onOpen(): void {
    this.setTitle(this.options.title);
    this.contentEl.createEl("p", { text: this.options.message });
    new Setting(this.contentEl)
      .addButton((b) =>
        b
          .setButtonText(this.options.confirm)
          .setWarning()
          .onClick(() => {
            this.close();
            this.options.onConfirm();
          }),
      )
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
