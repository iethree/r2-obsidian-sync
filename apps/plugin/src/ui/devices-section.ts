// Settings > Devices (plan §6.5): the enrolled devices, pairing a new one,
// revoking one, and rotating the master key. While unlocked it also compares
// the server's devices with the device registry and flags any device with a
// wrap that the registry does not authorise.

import { Setting } from "obsidian";
import type { DeviceInfo } from "@privatesync/protocol";
import type { RegistryStatus } from "../registry.ts";
import type PrivateSyncPlugin from "../main.ts";
import type { SettingsSection } from "../settings-tab.ts";
import { isEnrolled } from "../settings.ts";
import { describeProblem } from "../status.ts";
import { ConfirmDevicesModal } from "./confirm-devices-modal.ts";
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

/**
 * Shows what the registry check found above the device list, and returns
 * the devices to flag as untrusted.
 */
function registryNotes(
  el: HTMLElement,
  status: RegistryStatus | null | { kind: "error"; error: unknown },
  refresh: () => void,
  plugin: PrivateSyncPlugin,
): Set<string> {
  if (!status) {
    new Setting(el).setDesc(
      "Unlock sync on this device to check these devices against your list of authorised devices.",
    );
    return new Set();
  }
  switch (status.kind) {
    case "error":
      el.createDiv({
        cls: "privatesync-error",
        text: describeProblem(status.error).message,
      });
      return new Set();
    case "outdated":
      el.createDiv({
        cls: "privatesync-error",
        text: "Your PrivateSync server is out of date, so devices cannot be checked, paired, revoked or rotated. Deploy the current Worker.",
      });
      return new Set();
    case "missing":
      new Setting(el)
        .setName("Confirm your devices")
        .setDesc(
          "This account has no list of authorised devices yet. Confirm which devices are yours before pairing, revoking or rotating.",
        )
        .addButton((b) =>
          b
            .setButtonText("Confirm devices")
            .setCta()
            .onClick(() =>
              new ConfirmDevicesModal(
                plugin.app,
                plugin,
                status.devices,
                refresh,
              ).open(),
            ),
        )
        .settingEl.addClass("privatesync-warning");
      return new Set();
    case "ok":
      return new Set(status.untrusted);
  }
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
      void Promise.all([
        plugin.accountClient().listDevices(),
        // The registry check needs MK; a failure is shown, not fatal.
        plugin
          .deviceRegistryStatus()
          .catch((e: unknown) => ({ kind: "error", error: e }) as const),
      ])
        .then(([devices, status]) => {
          list.empty();
          const untrusted = registryNotes(list, status, refresh, plugin);
          for (const d of devices) {
            const me = d.deviceId === plugin.settings.deviceId;
            const s = new Setting(list)
              .setName(
                me
                  ? `This device (${shortId(d.deviceId)})`
                  : shortId(d.deviceId),
              )
              .setDesc(describeDevice(d));
            if (untrusted.has(d.deviceId)) {
              s.descEl.createDiv({
                cls: "privatesync-error",
                text: "None of your devices authorised this device's key. The server may be compromised: revoke it unless you know why.",
              });
              s.settingEl.addClass("privatesync-warning");
            }
            if (me) continue;
            s.addButton((b) =>
              b
                .setButtonText("Revoke")
                .setWarning()
                .setDisabled(!plugin.unlocked)
                .setTooltip(
                  plugin.unlocked ? "" : "Unlock sync on this device first.",
                )
                .onClick(() =>
                  new ConfirmModal(plugin.app, {
                    title: `Revoke device ${shortId(d.deviceId)}?`,
                    message:
                      "It loses access at once: it is removed from your list of devices, and its token and its key are deleted from the server. Next you rotate the master key, which needs your passphrase.",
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
