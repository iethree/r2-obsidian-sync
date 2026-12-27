// Confirming an account's devices once (plan §3.2), for an account made
// before the device registry: the devices the server lists with a wrap of
// MK, each with a toggle. The confirmed ones go into the registry; the
// others are revoked, and the master key should then be rotated. This is
// trust on first use: after it, the registry, not the server, decides which
// devices a wrap of MK may go to.

import { type App, Modal, Notice, Setting } from "obsidian";
import type { DeviceInfo } from "@privatesync/protocol";
import type PrivateSyncPlugin from "../main.ts";
import { describeProblem } from "../status.ts";
import { describeDevice } from "./devices-section.ts";
import { RotateModal } from "./rotate-modal.ts";

export class ConfirmDevicesModal extends Modal {
  constructor(
    app: App,
    private readonly plugin: PrivateSyncPlugin,
    private readonly devices: readonly DeviceInfo[],
    private readonly onDone: () => void = () => {},
  ) {
    super(app);
  }

  override onOpen(): void {
    this.setTitle("Confirm your devices");
    const el = this.contentEl;
    el.empty();
    el.createEl("p", {
      text: "PrivateSync now keeps its own encrypted list of the devices allowed to unlock your account, so the server cannot add one of its own. These devices can unlock without your passphrase today. Leave on the ones that are yours and turn off any you do not recognise: those are revoked.",
    });
    const keep = new Map(this.devices.map((d) => [d.deviceId, true]));
    for (const d of this.devices) {
      const me = d.deviceId === this.plugin.settings.deviceId;
      new Setting(el)
        .setName(me ? `This device (${d.deviceId})` : d.deviceId)
        .setDesc(describeDevice(d))
        .addToggle((t) =>
          t
            .setValue(true)
            .setDisabled(me)
            .onChange((v) => keep.set(d.deviceId, v)),
        );
    }
    const error = el.createDiv({ cls: "privatesync-error" });
    new Setting(el)
      .addButton((b) =>
        b
          .setButtonText("Confirm")
          .setCta()
          .onClick(async () => {
            b.setDisabled(true);
            error.setText("");
            const confirmed = this.devices.filter((d) => keep.get(d.deviceId));
            const rejected = this.devices.filter((d) => !keep.get(d.deviceId));
            try {
              await this.plugin.confirmDevices(confirmed, rejected);
            } catch (e) {
              error.setText(describeProblem(e).message);
              b.setDisabled(false);
              return;
            }
            this.close();
            this.onDone();
            if (rejected.length > 0) {
              new RotateModal(this.app, this.plugin, {
                reason: `${rejected.length} device${rejected.length === 1 ? " was" : "s were"} revoked.`,
              }).open();
            } else {
              new Notice("Devices confirmed.");
            }
          }),
      )
      .addButton((b) =>
        b.setButtonText("Not now").onClick(() => {
          new Notice(
            "Pairing, revoking and rotating stay off until you confirm your devices in Settings > PrivateSync > Devices.",
          );
          this.close();
        }),
      );
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
