// Settings > Devices (plan §6.5): the enrolled devices, pairing a new one,
// revoking one, and rotating the master key.

import { Setting } from "obsidian";
import type { DeviceInfo } from "@privatesync/protocol";
import type PrivateSyncPlugin from "../main.ts";
import type { SettingsSection } from "../settings-tab.ts";
import { isEnrolled } from "../settings.ts";
import { describeProblem } from "../status.ts";
import { ConfirmModal } from "./confirm-modal.ts";
import { PairingModal } from "./pairing-modal.ts";
import { RotateModal } from "./rotate-modal.ts";

/** A device ID short enough to read. */
function shortId(deviceId: string): string {
  return deviceId.slice(0, 8);
}

/** One line about how a device enrolled and how it unlocks. */
export function describeDevice(d: DeviceInfo): string {
  const added = `Added ${new Date(d.createdAt).toLocaleString()}`;
  const via =
    d.enrolledVia === "admin"
      ? "with the admin secret"
      : `with a pairing code from ${d.pairedBy ? shortId(d.pairedBy) : "a revoked device"}`;
  const unlock = d.hasWrap
    ? "Unlocks without the passphrase."
    : d.xwingPublicKey && d.pairedBy
      ? "Waiting for pairing to finish."
      : "Unlocks with the passphrase.";
  return `${added} ${via}. ${unlock}`;
}

export function devicesSection(plugin: PrivateSyncPlugin): SettingsSection {
  return {
    id: "devices",
    title: "Devices",
    order: 60,
    display(el, tab) {
      if (!isEnrolled(plugin.settings)) {
        new Setting(el).setDesc("Set up sync to manage devices.");
        return;
      }
      const refresh = () => tab.display();
      const rotate = (reason?: string) =>
        new RotateModal(plugin.app, plugin, {
          reason,
          onClose: refresh,
        }).open();

      if (plugin.settings.rotationPending) {
        new Setting(el)
          .setName("Master key rotation pending")
          .setDesc(
            "A device was revoked, but the master key has not been rotated since. Until it is, a revoked device that kept the key could open vault keys it gets hold of.",
          )
          .addButton((b) =>
            b
              .setButtonText("Rotate now")
              .setWarning()
              .onClick(() => rotate()),
          )
          .settingEl.addClass("privatesync-warning");
      }

      new Setting(el)
        .setName("Pair a new device")
        .setDesc(
          plugin.unlocked
            ? "Show a one-time code to type on the new device. It can then unlock without your passphrase."
            : "Unlock sync on this device first.",
        )
        .addButton((b) =>
          b
            .setButtonText("Pair")
            .setDisabled(!plugin.unlocked)
            .onClick(() =>
              new PairingModal(plugin.app, plugin, refresh).open(),
            ),
        );

      new Setting(el)
        .setName("Rotate master key")
        .setDesc(
          "Make a new master key and rewrap every vault key and device under it. Needs your passphrase. Files are not re-encrypted.",
        )
        .addButton((b) => b.setButtonText("Rotate").onClick(() => rotate()));

      const list = el.createDiv();
      list.createEl("p", {
        text: "Loading devices…",
        cls: "setting-item-description",
      });
      void plugin
        .accountClient()
        .listDevices()
        .then((devices) => {
          list.empty();
          for (const d of devices) {
            const me = d.deviceId === plugin.settings.deviceId;
            const s = new Setting(list)
              .setName(
                me
                  ? `This device (${shortId(d.deviceId)})`
                  : shortId(d.deviceId),
              )
              .setDesc(describeDevice(d));
            if (me) continue;
            s.addButton((b) =>
              b
                .setButtonText("Revoke")
                .setWarning()
                .onClick(() =>
                  new ConfirmModal(plugin.app, {
                    title: `Revoke device ${shortId(d.deviceId)}?`,
                    message:
                      "It loses access at once: its token and its key are deleted from the server. Next you rotate the master key, which needs your passphrase.",
                    confirm: "Revoke",
                    onConfirm: () =>
                      void plugin
                        .revokeDevice(d.deviceId)
                        .then(() => {
                          refresh();
                          rotate(`Device ${shortId(d.deviceId)} was revoked.`);
                        })
                        .catch((e) =>
                          list.createDiv({
                            cls: "privatesync-error",
                            text: `Could not revoke: ${describeProblem(e).message}`,
                          }),
                        ),
                  }).open(),
                ),
            );
          }
        })
        .catch((e) => {
          list.empty();
          list.createDiv({
            cls: "privatesync-error",
            text: `Could not load devices: ${describeProblem(e).message}`,
          });
        });
    },
  };
}
