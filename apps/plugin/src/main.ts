// The Obsidian plugin (plan §6). It wires Obsidian's events, timers and UI to
// the sync engine and holds the keys while the vault is unlocked. The logic
// lives in Obsidian-free modules (session, account, vault adapter, status,
// exclusions), which have tests; this file is glue.

import {
  Notice,
  Plugin,
  requestUrl,
  type TAbstractFile,
  TFile,
  TFolder,
} from "obsidian";
import {
  deriveVaultSubkeys,
  DecryptionError,
  type VaultSubkeys,
} from "@r2os/crypto";
import {
  AccountClient,
  headSocketUrl,
  listRemoteVaults,
  openVaultKey,
  type RemoteVault,
} from "./account.ts";
import { exclusionFilter } from "./exclusions.ts";
import { HeadSocket } from "./head-socket.ts";
import { SyncSession } from "./session.ts";
import { type PluginSettings, isConfigured, loadSettings } from "./settings.ts";
import {
  type SettingsSection,
  SyncSettingTab,
  builtInSections,
} from "./settings-tab.ts";
import { statusView, type StatusView } from "./status.ts";
import type { SyncEvent } from "./sync/engine.ts";
import { SyncEngine } from "./sync/engine.ts";
import type { GcOptions } from "./sync/gc.ts";
import { HttpApiClient, type HttpTransport } from "./sync/http-api.ts";
import { VersionHistory } from "./sync/history.ts";
import { IndexedDbIndexStore } from "./sync/index-store.ts";
import { requestUrlTransport } from "./transport.ts";
import { ConflictsModal, type ConflictEntry } from "./ui/conflicts-modal.ts";
import { GcModal } from "./ui/gc-modal.ts";
import {
  type HistoryDeps,
  registerHistoryCommands,
} from "./ui/history-modal.ts";
import { retentionSection } from "./ui/retention-section.ts";
import { SetupModal } from "./ui/setup-modal.ts";
import { UnlockModal } from "./ui/unlock-modal.ts";
import {
  detectSecretStorage,
  SecretStorageUnlockStore,
  type UnlockStore,
  unlockSecretId,
} from "./unlock-store.ts";
import { ObsidianVaultAdapter } from "./vault-adapter.ts";

/** Fallback pull interval (plan §6.3). */
const PULL_INTERVAL_MS = 60_000;

interface OpenSession {
  session: SyncSession;
  index: IndexedDbIndexStore;
  keys: VaultSubkeys;
  history: VersionHistory;
  vault: ObsidianVaultAdapter;
}

export default class R2SyncPlugin extends Plugin {
  declare settings: PluginSettings;
  /** Conflict copies made since the user last cleared the list. */
  conflicts: ConflictEntry[] = [];
  readonly transport: HttpTransport = requestUrlTransport(requestUrl);
  private statusEl!: HTMLElement;
  private view: StatusView | null = null;
  private current: OpenSession | null = null;
  /** The master key, in memory only while unlocked. */
  private mk: Uint8Array | null = null;
  private isExcluded: (path: string) => boolean = () => true;
  private readonly sections: SettingsSection[] = [];
  private restartTimer: number | null = null;

  override async onload(): Promise<void> {
    this.settings = loadSettings(await this.loadData());
    this.rebuildExclusions();
    for (const section of builtInSections(this)) {
      this.registerSettingsSection(section);
    }
    this.registerSettingsSection(retentionSection(this));

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("mod-clickable");
    this.registerDomEvent(this.statusEl, "click", () => this.onStatusClick());
    this.refreshStatus();

    this.addCommand({
      id: "sync-now",
      name: "Sync now",
      callback: () => void this.syncNow(),
    });
    this.addCommand({
      id: "lock",
      name: "Lock",
      checkCallback: (checking) => {
        if (!this.unlocked) return false;
        if (!checking) void this.lock();
        return true;
      },
    });
    this.addCommand({
      id: "unlock",
      name: "Unlock",
      checkCallback: (checking) => {
        if (this.unlocked || !isConfigured(this.settings)) return false;
        if (!checking) this.promptUnlock();
        return true;
      },
    });
    this.addCommand({
      id: "setup",
      name: "Set up or change the synced vault",
      callback: () => this.openSetup(),
    });
    this.addCommand({
      id: "clean-up",
      name: "Clean up old versions",
      checkCallback: (checking) => {
        if (!this.unlocked) return false;
        if (!checking) new GcModal(this.app, this).open();
        return true;
      },
    });
    this.addCommand({
      id: "show-conflicts",
      name: "Show sync conflicts",
      callback: () => new ConflictsModal(this.app, this).open(),
    });
    registerHistoryCommands(this);

    this.addSettingTab(new SyncSettingTab(this.app, this));

    // Registering vault events after layout ready skips the `create` event
    // Obsidian fires for every file while it loads the vault.
    this.app.workspace.onLayoutReady(() => {
      this.registerVaultEvents();
      void this.startUp();
    });

    this.registerDomEvent(document, "visibilitychange", () => {
      const session = this.current?.session;
      if (!session) return;
      if (document.visibilityState === "hidden") void session.hidden();
      else void session.visible();
    });
    this.registerInterval(
      window.setInterval(
        () => void this.current?.session.tick(),
        PULL_INTERVAL_MS,
      ),
    );
    this.registerEvent(
      this.app.workspace.on("quit", (tasks) => {
        const session = this.current?.session;
        if (session) tasks.add(() => session.flush());
      }),
    );
  }

  override onunload(): void {
    if (this.restartTimer !== null) window.clearTimeout(this.restartTimer);
    this.stopSession();
    this.mk?.fill(0);
    this.mk = null;
  }

  // ------------------------------------------------------------ state

  get unlocked(): boolean {
    return this.current !== null;
  }

  get session(): SyncSession | null {
    return this.current?.session ?? null;
  }

  /** This plugin's folder, never synced: data.json holds the device token. */
  get pluginDir(): string {
    return (
      this.manifest.dir ??
      `${this.app.vault.configDir}/plugins/${this.manifest.id}`
    );
  }

  /** What the version history UI needs; `null` while locked. */
  historyDeps(): HistoryDeps | null {
    const current = this.current;
    if (!current) return null;
    const { session } = current;
    return {
      history: current.history,
      vault: current.vault,
      deviceId: this.settings.deviceId,
      sync: {
        notifyChange: (path) => session.fileChanged(path),
        flush: () => session.flush(),
        get pendingPaths() {
          return session.engine.pendingPaths;
        },
      },
    };
  }

  get unlockStore(): UnlockStore {
    return new SecretStorageUnlockStore(
      detectSecretStorage(this.app),
      unlockSecretId(this.settings.serverUrl, this.settings.deviceId),
    );
  }

  accountClient(): AccountClient {
    return new AccountClient(
      this.settings.serverUrl,
      this.transport,
      this.settings.deviceToken,
    );
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  /** Sections of the settings tab, in display order. */
  settingsSections(): SettingsSection[] {
    return [...this.sections].sort((a, b) => a.order - b.order);
  }

  /**
   * Adds a section to the settings tab. Version history, device pairing and
   * retention add theirs here.
   */
  registerSettingsSection(section: SettingsSection): void {
    const i = this.sections.findIndex((s) => s.id === section.id);
    if (i >= 0) this.sections[i] = section;
    else this.sections.push(section);
  }

  /**
   * What GC needs, with its own copy of k_meta (the caller wipes it), or
   * `null` while locked.
   */
  gcOptions(): GcOptions | null {
    const current = this.current;
    if (!current) return null;
    const s = this.settings;
    return {
      api: new HttpApiClient({
        baseUrl: s.serverUrl,
        deviceToken: s.deviceToken,
        transport: this.transport,
      }),
      keys: { meta: current.keys.meta.slice() },
      vaultId: s.vaultId,
    };
  }

  rebuildExclusions(): void {
    this.isExcluded = exclusionFilter({
      configDir: this.app.vault.configDir,
      pluginDir: this.pluginDir,
      syncConfig: this.settings.syncConfig,
      patterns: this.settings.excludePatterns,
    });
  }

  /** After the exclusions change: rescan, in case something is now included. */
  exclusionsChanged(): void {
    this.rebuildExclusions();
    void this.current?.session.folderChanged();
  }

  refreshStatus(): void {
    const session = this.current?.session;
    const view = statusView({
      configured: isConfigured(this.settings),
      unlocked: this.unlocked,
      busy: session?.busy ?? false,
      pending: session?.pending ?? 0,
      problem: session?.problem ?? null,
      conflicts: this.conflicts.length,
    });
    if (this.view?.text === view.text && this.view.tooltip === view.tooltip) {
      return;
    }
    this.view = view;
    this.statusEl.setText(view.text);
    this.statusEl.setAttribute("aria-label", view.tooltip);
    this.statusEl.setAttribute("data-tooltip-position", "top");
  }

  clearConflicts(): void {
    this.conflicts = [];
    this.refreshStatus();
  }

  // ------------------------------------------------------------- events

  private registerVaultEvents(): void {
    const changed = (file: TAbstractFile) => {
      const session = this.current?.session;
      if (!session) return;
      if (file instanceof TFile) void session.fileChanged(file.path);
      else if (file instanceof TFolder) void session.folderChanged();
    };
    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (file instanceof TFile) changed(file);
      }),
    );
    this.registerEvent(this.app.vault.on("modify", changed));
    this.registerEvent(this.app.vault.on("delete", changed));
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        const session = this.current?.session;
        if (!session) return;
        if (file instanceof TFile) void session.fileRenamed(oldPath, file.path);
        else void session.folderChanged();
      }),
    );
  }

  private onSyncEvent(event: SyncEvent): void {
    if (event.type === "conflict") {
      // The engine's conflict policy, and the three-way merge resolver when
      // it lands, decide what happens; this only tells the user.
      if (event.kind === "both-modified") {
        this.conflicts.push({
          path: event.path,
          copyPath: event.copyPath,
          deviceId: event.deviceId,
          at: Date.now(),
        });
        new Notice(
          `Sync conflict in ${event.path}. The other version was saved as ${event.copyPath}.`,
        );
      } else if (event.kind === "merged") {
        new Notice(`Merged changes to ${event.path} from another device.`);
      } else {
        new Notice(
          event.kept === "local"
            ? `${event.path} was deleted on another device but edited here; your version was kept.`
            : `${event.path} was edited on another device after you deleted it; it was restored.`,
        );
      }
    } else if (event.type === "reloaded") {
      new Notice(
        `Old history was cleaned up on the server, so sync caught up from the checkpoint at commit ${event.seq}.`,
      );
    } else if (event.type === "rollback") {
      new Notice(
        `Sync stopped: the server reports fewer commits (${event.head}) than this device has seen (${event.highestSeq}). It may have lost data.`,
        0,
      );
    }
  }

  private onStatusClick(): void {
    switch (this.view?.status) {
      case "setup":
        this.openSetup();
        break;
      case "locked":
        this.promptUnlock();
        break;
      case "conflict":
        new ConflictsModal(this.app, this).open();
        break;
      default:
        void this.syncNow();
    }
  }

  // ------------------------------------------------------- unlock/lock

  private async startUp(): Promise<void> {
    if (!isConfigured(this.settings)) {
      this.refreshStatus();
      return;
    }
    const store = this.unlockStore;
    const remembered =
      this.settings.rememberUnlock && store.available
        ? await store.load()
        : null;
    if (remembered) {
      try {
        await this.unlockWith(remembered);
        return;
      } catch (e) {
        // The master key changed (or the secret is corrupt): forget it.
        if (e instanceof DecryptionError) await store.clear();
        else console.error("r2os: unlock failed", e);
      } finally {
        remembered.fill(0);
      }
    }
    this.promptUnlock();
  }

  openSetup(): void {
    new SetupModal(this.app, this).open();
  }

  promptUnlock(): void {
    if (this.unlocked || !isConfigured(this.settings)) return;
    new UnlockModal(this.app, this).open();
  }

  /**
   * Opens the vault with the master key and starts syncing. Throws
   * `DecryptionError` if the key does not open the vault. The plugin keeps
   * its own copy of the key, so the caller may wipe `mk` afterwards.
   */
  async unlockWith(mk: Uint8Array): Promise<void> {
    const keys = await this.vaultSubkeys(mk);
    this.stopSession();
    try {
      await this.startSession(keys);
    } catch (e) {
      wipeSubkeys(keys);
      throw e;
    }
    if (this.mk !== mk) {
      this.mk?.fill(0);
      this.mk = mk.slice();
    }
    const store = this.unlockStore;
    if (this.settings.rememberUnlock && store.available) await store.save(mk);
  }

  /** Connects this Obsidian vault to a remote vault, then unlocks it. */
  async connectVault(mk: Uint8Array, vault: RemoteVault): Promise<void> {
    this.stopSession();
    this.settings.vaultId = vault.vaultId;
    this.settings.vaultName = vault.name;
    this.settings.wrappedVK = vault.record.wrappedVK;
    await this.saveSettings();
    await this.unlockWith(mk);
  }

  /** Stops syncing and forgets the keys, here and in secret storage. */
  async lock(): Promise<void> {
    this.stopSession();
    this.mk?.fill(0);
    this.mk = null;
    await this.unlockStore.clear();
    this.refreshStatus();
  }

  /** Forgets the server, device and vault. Local files stay as they are. */
  async disconnect(): Promise<void> {
    await this.lock();
    Object.assign(this.settings, {
      serverUrl: "",
      deviceId: "",
      deviceToken: "",
      vaultId: "",
      vaultName: "",
      wrappedVK: "",
    });
    this.conflicts = [];
    await this.saveSettings();
    this.refreshStatus();
  }

  /** Applies "remember unlock" now: save or clear the stored secret. */
  async rememberUnlockChanged(): Promise<void> {
    const store = this.unlockStore;
    if (this.settings.rememberUnlock && store.available && this.mk) {
      await store.save(this.mk);
    } else {
      await store.clear();
    }
  }

  /** After a setting the engine reads at startup changes: reopen it. */
  scheduleRestart(): void {
    if (this.restartTimer !== null) window.clearTimeout(this.restartTimer);
    this.restartTimer = window.setTimeout(() => {
      this.restartTimer = null;
      const mk = this.mk;
      if (!mk || !this.current) return;
      void this.current.session
        .flush()
        .then(() => this.unlockWith(mk))
        .catch((e) => console.error("r2os: restart failed", e));
    }, 1000);
  }

  async syncNow(): Promise<void> {
    const session = this.current?.session;
    if (!session) {
      if (!isConfigured(this.settings)) this.openSetup();
      else this.promptUnlock();
      return;
    }
    await session.syncNow();
    const problem = session.problem;
    if (problem) new Notice(`Sync failed: ${problem.message}`);
  }

  /**
   * The vault's subkeys. Uses the wrapped vault key saved at setup, so
   * unlocking works offline; fetches the registry if that is missing or no
   * longer opens (for example after a master key rotation).
   */
  private async vaultSubkeys(mk: Uint8Array): Promise<VaultSubkeys> {
    const { vaultId } = this.settings;
    const local = this.settings.wrappedVK;
    if (local) {
      try {
        return subkeys(openVaultKey(mk, { vaultId, wrappedVK: local }));
      } catch (e) {
        if (!(e instanceof DecryptionError)) throw e;
      }
    }
    const vaults = await listRemoteVaults(this.accountClient(), mk);
    const found = vaults.find((v) => v.vaultId === vaultId);
    if (!found) throw new DecryptionError();
    this.settings.wrappedVK = found.record.wrappedVK;
    this.settings.vaultName = found.name;
    await this.saveSettings();
    return subkeys(openVaultKey(mk, found.record));
  }

  private async startSession(keys: VaultSubkeys): Promise<void> {
    const s = this.settings;
    // One index per vault instance: two Obsidian vaults on this device that
    // sync the same remote vault must not share one.
    const index = await IndexedDbIndexStore.open(`${s.vaultId}.${s.deviceId}`);
    const vault = new ObsidianVaultAdapter(this.app, {
      includeConfig: () => this.settings.syncConfig,
      skipFolder: (path) => this.isExcluded(path),
    });
    const api = new HttpApiClient({
      baseUrl: s.serverUrl,
      deviceToken: s.deviceToken,
      transport: this.transport,
    });
    let engine: SyncEngine;
    try {
      engine = await SyncEngine.open({
        vaultId: s.vaultId,
        deviceId: s.deviceId,
        keys,
        vault,
        api,
        index,
        debounce: {
          quietMs: s.debounceQuietMs,
          maxWaitMs: s.debounceMaxWaitMs,
        },
        padme: s.padding,
        checkpointInterval: s.checkpointInterval,
        isExcluded: (path) => this.isExcluded(path),
        // No conflictResolver: the engine's default applies (the three-way
        // text merge, else a conflict copy; plan §4.3). onSyncEvent reports it.
      });
    } catch (e) {
      index.close();
      throw e;
    }
    let session: SyncSession | null = null;
    const socket = new HeadSocket({
      url: headSocketUrl(s.serverUrl, s.vaultId),
      deviceToken: s.deviceToken,
      onHead: (head) => session?.onHead(head),
    });
    session = new SyncSession({
      engine,
      socket,
      scanOnTick: () => this.settings.syncConfig,
      onChange: () => this.refreshStatus(),
      onEvent: (event) => this.onSyncEvent(event),
      onError: (error) => console.warn("r2os: sync failed", error),
    });
    const history = new VersionHistory({ vaultId: s.vaultId, keys, api });
    this.current = { session, index, keys, history, vault };
    this.refreshStatus();
    void session.start();
  }

  private stopSession(): void {
    const current = this.current;
    if (!current) return;
    this.current = null;
    current.session.stop();
    // A push may still be running; close the index once it settles.
    void current.session.engine.idle().finally(() => {
      current.index.close();
      wipeSubkeys(current.keys);
    });
    this.refreshStatus();
  }
}

function subkeys(vk: Uint8Array): VaultSubkeys {
  try {
    return deriveVaultSubkeys(vk);
  } finally {
    vk.fill(0);
  }
}

function wipeSubkeys(keys: VaultSubkeys): void {
  keys.content.fill(0);
  keys.meta.fill(0);
  keys.id.fill(0);
}
