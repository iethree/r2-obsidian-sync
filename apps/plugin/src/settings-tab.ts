// The settings tab (plan §6.5). It is a list of sections so later features
// (devices, for one) can add their own with
// `plugin.registerSettingsSection` instead of editing this file.

import { type App, PluginSettingTab, Setting } from "obsidian";
import type PrivateSyncPlugin from "./main.ts";
import { DEBOUNCE_LIMITS, isConfigured } from "./settings.ts";
import { detectSecretStorage } from "./device-key-store.ts";

export interface SettingsSection {
  /** Unique; registering the same ID again replaces the section. */
  id: string;
  /** Shown as the section heading. */
  title: string;
  /**
   * Position: the built-in sections use 0 to 30, so for example devices can
   * use 60.
   */
  order: number;
  /** Adds the section's settings to `containerEl`, below its heading. */
  display(containerEl: HTMLElement, tab: PluginSettingTab): void;
}

export class SyncSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: PrivateSyncPlugin,
  ) {
    super(app, plugin);
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();
    for (const section of this.plugin.settingsSections()) {
      new Setting(containerEl).setName(section.title).setHeading();
      section.display(containerEl, this);
    }
  }
}

export function builtInSections(plugin: PrivateSyncPlugin): SettingsSection[] {
  return [
    connectionSection(plugin),
    unlockSection(plugin),
    syncSection(plugin),
    exclusionsSection(plugin),
  ];
}

function connectionSection(plugin: PrivateSyncPlugin): SettingsSection {
  return {
    id: "connection",
    title: "Connection",
    order: 0,
    display(el, tab) {
      const s = plugin.settings;
      if (!isConfigured(s)) {
        new Setting(el)
          .setName("Not set up")
          .setDesc("Connect this vault to your sync server.")
          .addButton((b) =>
            b
              .setButtonText("Set up")
              .setCta()
              .onClick(() => plugin.openSetup()),
          );
        return;
      }
      new Setting(el)
        .setName(s.vaultName || s.vaultId)
        .setDesc(`Server ${s.serverUrl}, device ${s.deviceId}`)
        .addButton((b) =>
          plugin.unlocked
            ? b.setButtonText("Lock").onClick(async () => {
                await plugin.lock();
                tab.display();
              })
            : b
                .setButtonText("Unlock")
                .setCta()
                .onClick(() => plugin.promptUnlock()),
        )
        .addButton((b) =>
          b.setButtonText("Change vault").onClick(() => plugin.openSetup()),
        );
      new Setting(el)
        .setName("Disconnect")
        .setDesc(
          "Stop syncing, forget the server and device on this vault, and delete the plugin's local database, including its copy of note text. Your files stay as they are.",
        )
        .addButton((b) =>
          b
            .setButtonText("Disconnect")
            .setWarning()
            .onClick(async () => {
              await plugin.disconnect();
              tab.display();
            }),
        );
    },
  };
}

function unlockSection(plugin: PrivateSyncPlugin): SettingsSection {
  return {
    id: "unlock",
    title: "Unlock",
    order: 10,
    display(el) {
      const available = detectSecretStorage(plugin.app) !== null;
      new Setting(el)
        .setName("Remember unlock on this device")
        .setDesc(
          available
            ? "Keep this device's key in Obsidian's secret storage so you are not asked for the passphrase on every launch. Locking forgets it."
            : "This version of Obsidian has no secret storage, so you are asked for the passphrase on every launch.",
        )
        .addToggle((t) =>
          t
            .setDisabled(!available)
            .setValue(available && plugin.settings.rememberUnlock)
            .onChange(async (v) => {
              plugin.settings.rememberUnlock = v;
              await plugin.saveSettings();
              await plugin.rememberUnlockChanged();
            }),
        );
    },
  };
}

function syncSection(plugin: PrivateSyncPlugin): SettingsSection {
  const seconds = (ms: number) => String(ms / 1000);
  return {
    id: "sync",
    title: "Sync",
    order: 20,
    display(el) {
      const s = plugin.settings;
      const numberSetting = (
        name: string,
        desc: string,
        get: () => number,
        set: (ms: number) => void,
        limits: { min: number; max: number },
      ) =>
        new Setting(el)
          .setName(name)
          .setDesc(`${desc} ${limits.min / 1000}–${limits.max / 1000} seconds.`)
          .addText((t) => {
            t.inputEl.type = "number";
            t.setValue(seconds(get())).onChange(async (v) => {
              const ms = Math.round(Number(v) * 1000);
              if (!Number.isFinite(ms) || ms < limits.min || ms > limits.max) {
                return;
              }
              set(ms);
              await plugin.saveSettings();
              plugin.scheduleRestart();
            });
          });
      numberSetting(
        "Upload delay",
        "Upload a file after it has gone this long without an edit.",
        () => s.debounceQuietMs,
        (ms) => {
          s.debounceQuietMs = ms;
          s.debounceMaxWaitMs = Math.max(s.debounceMaxWaitMs, ms);
        },
        DEBOUNCE_LIMITS.quiet,
      );
      numberSetting(
        "Longest upload wait",
        "Upload changes at the latest this long after the first one, even while editing continues.",
        () => s.debounceMaxWaitMs,
        (ms) => (s.debounceMaxWaitMs = Math.max(ms, s.debounceQuietMs)),
        DEBOUNCE_LIMITS.maxWait,
      );
      new Setting(el)
        .setName("Pad file sizes")
        .setDesc(
          "Pad uploads (by at most about 12%) so the server cannot see exact file sizes. Applies to new uploads.",
        )
        .addToggle((t) =>
          t.setValue(s.padding).onChange(async (v) => {
            s.padding = v;
            await plugin.saveSettings();
            plugin.scheduleRestart();
          }),
        );
    },
  };
}

function exclusionsSection(plugin: PrivateSyncPlugin): SettingsSection {
  let timer: number | null = null;
  return {
    id: "exclusions",
    title: "Excluded files",
    order: 30,
    display(el) {
      const s = plugin.settings;
      const configDir = plugin.app.vault.configDir;
      new Setting(el)
        .setName("Excluded paths")
        .setDesc(
          `One glob pattern per line, for example "*.mp4" or "Archive/". "*" matches within a folder name, "**" across folders. Lines starting with # are ignored. ${plugin.pluginDir} is never synced.`,
        )
        .addTextArea((t) => {
          t.inputEl.rows = 5;
          t.setPlaceholder("Archive/\n*.mp4")
            .setValue(s.excludePatterns.join("\n"))
            .onChange((v) => {
              s.excludePatterns = v.split("\n");
              if (timer !== null) window.clearTimeout(timer);
              timer = window.setTimeout(async () => {
                timer = null;
                await plugin.saveSettings();
                plugin.exclusionsChanged();
              }, 1000);
            });
        });
      new Setting(el)
        .setName(`Sync settings folder (${configDir})`)
        .setDesc(
          `Also sync Obsidian's settings, themes and plugins. Checked every minute. Window layout (workspace*.json) and this plugin's own folder stay local.`,
        )
        .addToggle((t) =>
          t.setValue(s.syncConfig).onChange(async (v) => {
            s.syncConfig = v;
            await plugin.saveSettings();
            plugin.exclusionsChanged();
          }),
        );
    },
  };
}
