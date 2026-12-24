// The "History and cleanup" settings section (plan §4.1, §4.4, §6.5):
// checkpoint interval, retention policy, and a button that runs GC.

import { Setting } from "obsidian";
import type PrivateSyncPlugin from "../main.ts";
import {
  CHECKPOINT_INTERVAL_LIMITS,
  RETENTION_DAYS_LIMITS,
} from "../settings.ts";
import type { SettingsSection } from "../settings-tab.ts";
import { GcModal } from "./gc-modal.ts";

export function retentionSection(plugin: PrivateSyncPlugin): SettingsSection {
  return {
    id: "retention",
    title: "History and cleanup",
    order: 70,
    display(el, tab) {
      const s = plugin.settings;
      const intNumber = (
        setting: Setting,
        get: () => number,
        set: (n: number) => void,
        limits: { min: number; max: number },
        after: () => void,
      ) =>
        setting.addText((t) => {
          t.inputEl.type = "number";
          t.setValue(String(get())).onChange(async (v) => {
            const n = Number(v);
            if (!Number.isInteger(n) || n < limits.min || n > limits.max) {
              return;
            }
            set(n);
            await plugin.saveSettings();
            after();
          });
        });

      intNumber(
        new Setting(el)
          .setName("Checkpoint every")
          .setDesc(
            `Upload a snapshot of the vault every this many commits, so new devices (and ones that fell behind a cleanup) start from it. ${CHECKPOINT_INTERVAL_LIMITS.min}–${CHECKPOINT_INTERVAL_LIMITS.max} commits.`,
          ),
        () => s.checkpointInterval,
        (n) => (s.checkpointInterval = n),
        CHECKPOINT_INTERVAL_LIMITS,
        () => plugin.scheduleRestart(),
      );

      new Setting(el)
        .setName("Keep history")
        .setDesc(
          "What cleanup keeps. Every version is never deleted. Recent versions only keeps every version from the last few days, plus each file as it was before then.",
        )
        .addDropdown((d) =>
          d
            .addOption("all", "Every version")
            .addOption("days", "Recent versions only")
            .setValue(s.retentionMode)
            .onChange(async (v) => {
              s.retentionMode = v === "days" ? "days" : "all";
              await plugin.saveSettings();
              tab.display();
            }),
        );

      if (s.retentionMode === "days") {
        intNumber(
          new Setting(el)
            .setName("Days of history")
            .setDesc(
              `Keep every version from this many days. ${RETENTION_DAYS_LIMITS.min}–${RETENTION_DAYS_LIMITS.max} days.`,
            ),
          () => s.retentionDays,
          (n) => (s.retentionDays = n),
          RETENTION_DAYS_LIMITS,
          () => {},
        );
      }

      new Setting(el)
        .setName("Clean up now")
        .setDesc(
          plugin.unlocked
            ? "Shows what would be deleted first. Deleting needs the server's admin secret, which is not saved."
            : "Unlock the vault to clean up.",
        )
        .addButton((b) =>
          b
            .setButtonText("Clean up…")
            .setDisabled(!plugin.unlocked)
            .onClick(() => new GcModal(plugin.app, plugin).open()),
        );
    },
  };
}
