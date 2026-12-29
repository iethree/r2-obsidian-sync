// The Obsidian plugin (plan §6). It wires Obsidian's events, timers and UI to
// the sync engine and holds the keys while the vault is unlocked. The logic
// lives in Obsidian-free modules (session, account, vault adapter, status,
// exclusions), which have tests; this file is glue.

import {
  Notice,
  Platform,
  Plugin,
  requestUrl,
  type TAbstractFile,
  TFile,
  TFolder,
} from "obsidian";
import {
  deriveVaultSubkeys,
  DecryptionError,
  generateDeviceKeyPair,
  type VaultSubkeys,
} from "@privatesync/crypto";
import {
  type DeviceKeyStore,
  detectSecretStorage,
  SecretStorageDeviceKeyStore,
} from "./device-key-store.ts";
import {
  checkVaultKey,
  type PreparedRotation,
  registerDeviceKey,
  revokeDevice as revokeAccountDevice,
  type RotationResult,
  type UnlockSource,
  unlockWithDeviceKey,
  UnverifiedUnlockError,
  VaultKeyMismatchError,
} from "./devices.ts";
import type { DeviceInfo } from "@privatesync/protocol";
import {
  createRegistry,
  RegistryMissingError,
  RegistryRollbackError,
  type RegistryStatus,
  registryStatus,
  type RegistryTracker,
  RegistryUnreadableError,
  ServerOutdatedError,
  UntrustedDevicesError,
} from "./registry.ts";
import {
  AccountClient,
  headSocketUrl,
  listRemoteVaults,
  openVaultKey,
  type RemoteVault,
} from "./account.ts";
import { exclusionFilter } from "./exclusions.ts";
import { HeadSocket } from "./head-socket.ts";
import { ProgressNotices } from "./progress-notice.ts";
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
import { HttpApiClient } from "./sync/http-api.ts";
import { IndexedDbIndexStore } from "./sync/index-store.ts";
import { ProgressMeter } from "./sync/progress.ts";
import { type AbandonableTransport, requestUrlTransport } from "./transport.ts";
import { registerBenchmarkCommand } from "./ui/benchmark-modal.ts";
import { ConflictsModal, type ConflictEntry } from "./ui/conflicts-modal.ts";
import { GcModal } from "./ui/gc-modal.ts";
import { retentionSection } from "./ui/retention-section.ts";
import { ConfirmDevicesModal } from "./ui/confirm-devices-modal.ts";
import { SetupModal } from "./ui/setup-modal.ts";
import { devicesSection } from "./ui/devices-section.ts";
import { UnlockModal } from "./ui/unlock-modal.ts";
import { ObsidianVaultAdapter } from "./vault-adapter.ts";

/** Fallback pull interval (plan §6.3). */
const PULL_INTERVAL_MS = 60_000;

interface OpenSession {
  session: SyncSession;
  index: IndexedDbIndexStore;
  keys: VaultSubkeys;
  /** Counts for long syncs (plan §6.6). */
  meter: ProgressMeter;
}

export default class PrivateSyncPlugin extends Plugin {
  declare settings: PluginSettings;
  /** Conflict copies made since the user last cleared the list. */
  conflicts: ConflictEntry[] = [];
  readonly transport: AbandonableTransport = requestUrlTransport(requestUrl);
  private statusEl!: HTMLElement;
  private view: StatusView | null = null;
  private current: OpenSession | null = null;
  /** The master key, in memory only while unlocked. */
  private mk: Uint8Array | null = null;
  private isExcluded: (path: string) => boolean = () => true;
  private readonly sections: SettingsSection[] = [];
  private restartTimer: number | null = null;
  /** The device registry was checked since the last unlock. */
  private registryChecked = false;
  private readonly progressNotices = new ProgressNotices({
    show: (message, ms) => new Notice(message, ms),
    // Obsidian mobile shows no status bar.
    live: Platform.isMobile,
  });

  override async onload(): Promise<void> {
    this.settings = loadSettings(await this.loadData());
    this.rebuildExclusions();
    for (const section of builtInSections(this)) {
      this.registerSettingsSection(section);
    }
    this.registerSettingsSection(retentionSection(this));
    this.registerSettingsSection(devicesSection(this));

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
    registerBenchmarkCommand(this);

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
    // Back online: pull, and push what failed while offline.
    this.registerDomEvent(window, "online", () => {
      void this.current?.session.visible();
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

  /** Where this device's X-Wing seed is remembered between launches. */
  get deviceKeyStore(): DeviceKeyStore {
    return new SecretStorageDeviceKeyStore(
      detectSecretStorage(this.app),
      this.settings.serverUrl,
      this.settings.deviceId,
    );
  }

  /** Whether "remember unlock" is on and this device can do it. */
  get remembersUnlock(): boolean {
    return this.settings.rememberUnlock && this.deviceKeyStore.available;
  }

  /**
   * The highest device registry version this device has seen, kept in
   * data.json, so a server that serves an older registry is caught.
   */
  get registryTracker(): RegistryTracker {
    return {
      highest: () => this.settings.deviceRegistryVersion,
      record: async (version) => {
        if (version <= this.settings.deviceRegistryVersion) return;
        this.settings.deviceRegistryVersion = version;
        await this.saveSettings();
      },
    };
  }

  /** A copy of the master key while unlocked, for pairing a new device. */
  masterKey(): Uint8Array | null {
    return this.mk ? this.mk.slice() : null;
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
   * Adds a section to the settings tab. Device pairing and retention add
   * theirs here.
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
    const meter = this.current?.meter;
    const active = session ? session.busy || session.pending > 0 : false;
    const finished = meter?.settle(active) ?? null;
    const progress = active && meter ? meter.snapshot() : null;
    this.progressNotices.update(progress, finished);
    const view = statusView({
      configured: isConfigured(this.settings),
      unlocked: this.unlocked,
      busy: session?.busy ?? false,
      pending: session?.pending ?? 0,
      problem: session?.problem ?? null,
      conflicts: this.conflicts.length,
      progress,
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
    if (this.remembersUnlock) {
      if (await this.migrateLegacyUnlock()) return;
      if (await this.unlockFromDeviceKey()) return;
    }
    this.promptUnlock();
  }

  /**
   * Unlocks with this device's seed and its wrap on the server. Returns false
   * if that is not possible, so the caller asks for the passphrase.
   */
  private async unlockFromDeviceKey(): Promise<boolean> {
    const store = this.deviceKeyStore;
    const seed = await store.load();
    if (!seed) return false;
    let mk: Uint8Array | null = null;
    try {
      mk = await unlockWithDeviceKey(
        this.accountClient(),
        this.settings.deviceId,
        seed,
      );
      if (!mk) return false; // No wrap on the server: the passphrase makes one.
      await this.unlockWith(mk, "device-wrap");
      return true;
    } catch (e) {
      if (e instanceof VaultKeyMismatchError) {
        new Notice(e.message, 0);
      } else if (e instanceof DecryptionError) {
        // The wrap is for another key, or its MK opens nothing: forget the
        // seed, and the passphrase unlock registers a fresh key.
        await store.clear();
      } else if (!(e instanceof UnverifiedUnlockError)) {
        console.error("privatesync: unlock with the device key failed", e);
      }
      return false;
    } finally {
      seed.fill(0);
      mk?.fill(0);
    }
  }

  /**
   * Moves an install that kept MK itself in secret storage (before device
   * wraps) over: unlocks with that MK, which came from this device's own
   * storage and so is trusted, registers a device key, and deletes the stored
   * MK. Returns true if it unlocked.
   */
  private async migrateLegacyUnlock(): Promise<boolean> {
    const store = this.deviceKeyStore;
    const legacy = await store.loadLegacyMasterKey();
    if (!legacy) return false;
    try {
      const registered = await this.unlockWith(legacy, "trusted");
      // Keep the old secret until the device key is registered, so a failed
      // request does not cost the user a passphrase prompt.
      if (registered) await store.clearLegacyMasterKey();
      return true;
    } catch (e) {
      if (e instanceof DecryptionError) await store.clearLegacyMasterKey();
      else console.error("privatesync: unlock failed", e);
      return false;
    } finally {
      legacy.fill(0);
    }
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
   * `DecryptionError` if the key does not open the vault. For a
   * `device-wrap` unlock, also throws `VaultKeyMismatchError` or
   * `UnverifiedUnlockError` unless the vault key matches its stored
   * commitment. A `trusted` unlock records the commitment and, if "remember
   * unlock" is on, wraps MK to this device's key; it returns whether that
   * worked. The plugin keeps its own copy of the key, so the caller may wipe
   * `mk` afterwards.
   */
  async unlockWith(
    mk: Uint8Array,
    source: UnlockSource = "trusted",
  ): Promise<boolean> {
    const keys = await this.vaultSubkeys(mk, source);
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
    const registered =
      source === "trusted" ? await this.rememberDeviceKey(mk) : true;
    // The vault key checked out, so MK is genuine: compare the server's
    // devices with the registry, or ask the user to confirm them once.
    if (!this.registryChecked) {
      this.registryChecked = true;
      void this.checkDeviceRegistry();
    }
    return registered;
  }

  /**
   * After an unlock: warns if the server lists devices the registry does not
   * authorise, or served an older registry, and opens the confirmation of
   * the account's devices if it has no registry yet.
   */
  private async checkDeviceRegistry(): Promise<void> {
    try {
      const status = await this.deviceRegistryStatus();
      if (!status) return;
      if (status.kind === "outdated") {
        new Notice(new ServerOutdatedError().message, 15_000);
      } else if (status.kind === "missing") {
        const others = status.devices.filter(
          (d) => d.deviceId !== this.settings.deviceId,
        );
        // Only this device (or none) has a wrap: nothing to ask about.
        if (others.length === 0) await this.confirmDevices(status.devices, []);
        else new ConfirmDevicesModal(this.app, this, status.devices).open();
      } else if (status.untrusted.length > 0) {
        new Notice(new UntrustedDevicesError(status.untrusted).message, 0);
      }
    } catch (e) {
      if (
        e instanceof RegistryRollbackError ||
        e instanceof RegistryUnreadableError
      ) {
        new Notice(e.message, 0);
      } else {
        console.warn("privatesync: could not check the device registry", e);
      }
    }
  }

  /** The device registry compared with the server's devices; `null` while locked. */
  async deviceRegistryStatus(): Promise<RegistryStatus | null> {
    const mk = this.mk;
    if (!mk) return null;
    return registryStatus(this.accountClient(), mk, this.registryTracker);
  }

  /**
   * Stores the registry of an account that has none, with the devices the
   * user confirmed, and revokes the ones they did not. Then registers this
   * device's key, now that the registry can list it.
   */
  async confirmDevices(
    confirmed: readonly DeviceInfo[],
    rejected: readonly DeviceInfo[],
  ): Promise<void> {
    const mk = this.mk;
    if (!mk) throw new Error("Unlock sync on this device first.");
    const client = this.accountClient();
    await createRegistry(client, mk, this.registryTracker, confirmed);
    for (const d of rejected) {
      await revokeAccountDevice(client, mk, d.deviceId, this.registryTracker);
    }
    if (rejected.length > 0) {
      this.settings.rotationPending = true;
      await this.saveSettings();
    }
    await this.rememberDeviceKey(mk);
  }

  /**
   * Wraps MK to this device's X-Wing key (made now if there is none) and
   * keeps the seed in secret storage. Does nothing unless "remember unlock"
   * is on. Returns false if that is off or the request failed.
   */
  private async rememberDeviceKey(mk: Uint8Array): Promise<boolean> {
    if (!this.remembersUnlock) return false;
    const store = this.deviceKeyStore;
    let seed = await store.load();
    try {
      // Save a new seed before its wrap exists: a wrap whose seed was lost
      // could never be opened.
      if (!seed) {
        seed = generateDeviceKeyPair().seed;
        await store.save(seed);
      }
      await registerDeviceKey(
        this.accountClient(),
        this.settings.deviceId,
        mk,
        seed,
        this.registryTracker,
      );
      return true;
    } catch (e) {
      // Until the account's devices are confirmed (or the server is
      // updated), the key cannot be registered; checkDeviceRegistry says so.
      if (
        !(e instanceof RegistryMissingError) &&
        !(e instanceof ServerOutdatedError)
      ) {
        console.warn("privatesync: could not register this device's key", e);
      }
      return false;
    } finally {
      seed?.fill(0);
    }
  }

  /**
   * After pairing: keeps the device's seed, whose wrap the pairing device
   * stored, if "remember unlock" is on.
   */
  async keepPairedDeviceKey(seed: Uint8Array): Promise<void> {
    if (this.remembersUnlock) await this.deviceKeyStore.save(seed);
  }

  /** Connects this Obsidian vault to a remote vault, then unlocks it. */
  async connectVault(mk: Uint8Array, vault: RemoteVault): Promise<void> {
    const stopped = this.stopSession();
    const { vaultId: oldVaultId, deviceId } = this.settings;
    if (oldVaultId !== "" && oldVaultId !== vault.vaultId) {
      // Keep the old vault's index, but not its note text. Best effort, and
      // not awaited: a request still in flight can take a while to give up.
      const old = `${oldVaultId}.${deviceId}`;
      void stopped
        .then(() => IndexedDbIndexStore.clearBases(old))
        .catch((e) => console.warn("privatesync: could not clear bases", e));
    }
    this.settings.vaultId = vault.vaultId;
    this.settings.vaultName = vault.name;
    this.settings.wrappedVK = vault.record.wrappedVK;
    await this.saveSettings();
    await this.unlockWith(mk);
  }

  /**
   * Stops syncing and forgets the keys, here and in secret storage. The
   * device's wrap stays on the server but cannot be opened without the seed;
   * the next passphrase unlock replaces it.
   */
  async lock(): Promise<void> {
    this.stopSession();
    this.mk?.fill(0);
    this.mk = null;
    this.registryChecked = false;
    const store = this.deviceKeyStore;
    await store.clear();
    await store.clearLegacyMasterKey();
    this.refreshStatus();
  }

  /**
   * Forgets the server, device and vault, and deletes the local index with
   * its copies of note text. The vault's files stay as they are.
   */
  async disconnect(): Promise<void> {
    await this.lock();
    const { vaultId, deviceId } = this.settings;
    if (vaultId !== "" && deviceId !== "") {
      // Not awaited: it waits for the stopped session to close the index.
      void IndexedDbIndexStore.remove(`${vaultId}.${deviceId}`).catch((e) =>
        console.warn("privatesync: could not delete the local index", e),
      );
    }
    Object.assign(this.settings, {
      serverUrl: "",
      deviceId: "",
      deviceToken: "",
      vaultId: "",
      vaultName: "",
      wrappedVK: "",
      rotationPending: false,
      deviceRegistryVersion: 0,
    });
    this.conflicts = [];
    await this.saveSettings();
    this.refreshStatus();
  }

  /** Applies "remember unlock" now: register the device key or forget it. */
  async rememberUnlockChanged(): Promise<void> {
    if (this.remembersUnlock && this.mk) {
      await this.rememberDeviceKey(this.mk);
    } else {
      await this.deviceKeyStore.clear();
    }
  }

  // ------------------------------------------------------ devices

  /**
   * Revokes another device: removes it from the device registry, then
   * deletes its token and wrap. Needs MK, so only while unlocked. The master
   * key still needs rotating; until that succeeds, Settings > Devices warns.
   */
  async revokeDevice(deviceId: string): Promise<void> {
    const mk = this.mk;
    if (!mk) throw new Error("Unlock sync on this device first.");
    await revokeAccountDevice(
      this.accountClient(),
      mk,
      deviceId,
      this.registryTracker,
    );
    this.settings.rotationPending = true;
    await this.saveSettings();
  }

  /**
   * Sends a prepared rotation and switches this device to the new master
   * key. Sessions keep running: vault keys do not change.
   */
  async commitRotation(prepared: PreparedRotation): Promise<RotationResult> {
    const result = await prepared.commit();
    if (this.mk) {
      this.mk.fill(0);
      this.mk = result.mk.slice();
    }
    const mine = result.vaults.find((v) => v.vaultId === this.settings.vaultId);
    if (mine) this.settings.wrappedVK = mine.wrappedVK;
    this.settings.rotationPending = false;
    await this.saveSettings();
    result.mk.fill(0);
    return result;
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
        // The key was checked when it was unlocked; "device-wrap" checks it
        // against the commitment again and skips re-registering the key.
        .then(() => this.unlockWith(mk, "device-wrap"))
        .catch((e) => console.error("privatesync: restart failed", e));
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
   * longer opens (for example after a master key rotation). Checks the vault
   * key against its commitment (see `checkVaultKey`).
   */
  private async vaultSubkeys(
    mk: Uint8Array,
    source: UnlockSource,
  ): Promise<VaultSubkeys> {
    const { vaultId } = this.settings;
    let vk: Uint8Array | null = null;
    let found: RemoteVault | undefined;
    const local = this.settings.wrappedVK;
    if (local) {
      try {
        vk = openVaultKey(mk, { vaultId, wrappedVK: local });
      } catch (e) {
        if (!(e instanceof DecryptionError)) throw e;
      }
    }
    if (!vk) {
      const vaults = await listRemoteVaults(this.accountClient(), mk);
      found = vaults.find((v) => v.vaultId === vaultId);
      if (!found) throw new DecryptionError();
      vk = openVaultKey(mk, found.record);
    }
    try {
      const stored = this.settings.vaultKeyCommitments[vaultId];
      const commitment = checkVaultKey(vk, stored, source);
      if (found || commitment !== stored) {
        if (found) {
          this.settings.wrappedVK = found.record.wrappedVK;
          this.settings.vaultName = found.name;
        }
        this.settings.vaultKeyCommitments[vaultId] = commitment;
        await this.saveSettings();
      }
      return deriveVaultSubkeys(vk);
    } finally {
      vk.fill(0);
    }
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
    const meter = new ProgressMeter({ onChange: () => this.refreshStatus() });
    let engine: SyncEngine;
    try {
      engine = await SyncEngine.open({
        vaultId: s.vaultId,
        deviceId: s.deviceId,
        keys,
        vault: meter.vault(vault),
        api: meter.api(api),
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
      onError: (error) => console.warn("privatesync: sync failed", error),
      abandonRequests: () => this.transport.abandonPending(),
    });
    this.current = { session, index, keys, meter };
    this.refreshStatus();
    void session.start();
  }

  /** Resolves once the session has let go of its index. */
  private stopSession(): Promise<void> {
    const current = this.current;
    if (!current) return Promise.resolve();
    this.current = null;
    this.progressNotices.dispose();
    current.session.stop();
    // A push may still be running; close the index once it settles.
    const stopped = current.session.engine.idle().finally(() => {
      current.index.close();
      wipeSubkeys(current.keys);
    });
    this.refreshStatus();
    return stopped;
  }
}

function wipeSubkeys(keys: VaultSubkeys): void {
  keys.content.fill(0);
  keys.meta.fill(0);
  keys.id.fill(0);
}
