// Version history (plan §6.5): the file history modal, the deleted-file
// picker, and the commands and file menu item that open them. Restoring
// writes a new version through the normal push path; history is never
// rewritten.

import {
  type App,
  type FuzzyMatch,
  FuzzySuggestModal,
  Modal,
  Notice,
  TFile,
} from "obsidian";
import type PrivateSyncPlugin from "../main.ts";
import { describeProblem } from "../status.ts";
import { sha256Hex } from "../sync/codec.ts";
import {
  type DeletedFileInfo,
  type FileVersionInfo,
  restoreDeleted,
  type RestoreSink,
  restoreVersion,
  UnsyncedChangesError,
  type VersionHistory,
  VersionUnavailableError,
} from "../sync/history.ts";
import type { VaultAdapter } from "../sync/types.ts";
import { decodeText, formatSize, lineDiff } from "../text-diff.ts";

/** What the history UI needs from an unlocked session. */
export interface HistoryDeps {
  history: VersionHistory;
  vault: VaultAdapter;
  sync: RestoreSink;
  /** This device, to label its versions. */
  deviceId: string;
}

export function registerHistoryCommands(plugin: PrivateSyncPlugin): void {
  const { app } = plugin;
  plugin.addCommand({
    id: "show-file-history",
    name: "Show file history",
    checkCallback: (checking) => {
      const file = app.workspace.getActiveFile();
      if (!file || !plugin.historyDeps()) return false;
      if (!checking) new FileHistoryModal(app, plugin, file.path).open();
      return true;
    },
  });
  plugin.addCommand({
    id: "restore-deleted-file",
    name: "Restore a deleted file",
    checkCallback: (checking) => {
      if (!plugin.historyDeps()) return false;
      if (!checking) void openDeletedFiles(plugin);
      return true;
    },
  });
  plugin.registerEvent(
    app.workspace.on("file-menu", (menu, file) => {
      if (!(file instanceof TFile) || !plugin.historyDeps()) return;
      menu.addItem((item) =>
        item
          .setTitle("Show sync history")
          .setIcon("history")
          .onClick(() => new FileHistoryModal(app, plugin, file.path).open()),
      );
    }),
  );
}

function describeError(e: unknown): string {
  if (e instanceof VersionUnavailableError) {
    return "This version's content was deleted by garbage collection.";
  }
  if (e instanceof UnsyncedChangesError) {
    return "This file has changes that could not be synced, and restoring would lose them. Sync, then try again.";
  }
  return describeProblem(e).message;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

// ---------------------------------------------------------------- modal

/** Content loaded for the selected version, or for the current file. */
interface Loaded {
  bytes: Uint8Array;
  text: string | null;
}

export class FileHistoryModal extends Modal {
  private versions: FileVersionInfo[] = [];
  private selected: FileVersionInfo | null = null;
  private current: Loaded | null = null;
  private currentSha: string | null = null;
  private mode: "preview" | "diff" = "diff";
  private readonly cache = new Map<string, Promise<Loaded>>();
  private listEl!: HTMLElement;
  private detailEl!: HTMLElement;
  private errorEl!: HTMLElement;
  private busy = false;

  constructor(
    app: App,
    private readonly plugin: PrivateSyncPlugin,
    private readonly path: string,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.setTitle(`History of ${this.path}`);
    this.modalEl.addClass("privatesync-history-modal");
    const { contentEl } = this;
    this.errorEl = contentEl.createDiv({ cls: "privatesync-error" });
    const body = contentEl.createDiv({ cls: "privatesync-history" });
    this.listEl = body.createDiv({ cls: "privatesync-history-list" });
    this.detailEl = body.createDiv({ cls: "privatesync-history-detail" });
    void this.load();
  }

  override onClose(): void {
    this.contentEl.empty();
  }

  private deps(): HistoryDeps | null {
    const deps = this.plugin.historyDeps();
    if (!deps)
      this.errorEl.setText("Sync is locked. Unlock it to see history.");
    return deps;
  }

  private async load(): Promise<void> {
    const deps = this.deps();
    if (!deps) return;
    this.listEl.setText("Loading history…");
    try {
      const [versions, current] = await Promise.all([
        deps.history.versions(this.path),
        this.readCurrent(deps),
      ]);
      this.versions = versions;
      this.current = current;
      this.currentSha = current && sha256Hex(current.bytes);
    } catch (e) {
      this.listEl.empty();
      this.errorEl.setText(describeError(e));
      return;
    }
    this.renderList(deps);
    const first =
      this.versions.find((v) => v.sha256 !== this.currentSha) ??
      this.versions[0];
    if (first) void this.select(first);
  }

  private async readCurrent(deps: HistoryDeps): Promise<Loaded | null> {
    if (!(await deps.vault.stat(this.path))) return null;
    const bytes = await deps.vault.read(this.path);
    return { bytes, text: decodeText(bytes) };
  }

  private renderList(deps: HistoryDeps): void {
    const { listEl } = this;
    listEl.empty();
    if (this.versions.length === 0) {
      listEl.createEl("p", {
        cls: "privatesync-history-empty",
        text: "No synced versions of this file yet.",
      });
      return;
    }
    const start = deps.history.startSeq;
    for (const v of this.versions) {
      const row = listEl.createDiv({ cls: "privatesync-history-item" });
      row.toggleClass("is-selected", v === this.selected);
      row.setAttribute("tabindex", "0");
      row.createDiv({
        cls: "privatesync-history-time",
        text: formatTime(v.ts),
      });
      const device =
        v.deviceId === null
          ? "checkpoint"
          : v.deviceId === deps.deviceId
            ? `${v.deviceId} (this device)`
            : v.deviceId;
      const notes = [device, formatSize(v.size)];
      if (v.kind === "rename") notes.push(`renamed from ${v.renamedFrom}`);
      else if (v.path !== this.path) notes.push(`as ${v.path}`);
      if (v.sha256 === this.currentSha) notes.push("current");
      row.createDiv({
        cls: "privatesync-history-meta",
        text: notes.join(" · "),
      });
      row.addEventListener("click", () => void this.select(v));
      row.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          void this.select(v);
        }
      });
    }
    if (start > 0) {
      listEl.createEl("p", {
        cls: "privatesync-history-empty",
        text: "Older versions were removed by retention.",
      });
    }
  }

  private loadVersion(deps: HistoryDeps, v: FileVersionInfo): Promise<Loaded> {
    let p = this.cache.get(v.sha256);
    if (!p) {
      p = deps.history.content(v).then((bytes) => ({
        bytes,
        text: decodeText(bytes),
      }));
      p.catch(() => this.cache.delete(v.sha256));
      this.cache.set(v.sha256, p);
    }
    return p;
  }

  private async select(v: FileVersionInfo): Promise<void> {
    const deps = this.deps();
    if (!deps) return;
    this.selected = v;
    this.renderList(deps);
    const { detailEl } = this;
    detailEl.empty();
    detailEl.createDiv({
      cls: "privatesync-history-loading",
      text: "Loading…",
    });
    let loaded: Loaded;
    try {
      loaded = await this.loadVersion(deps, v);
    } catch (e) {
      if (this.selected !== v) return;
      detailEl.empty();
      detailEl.createDiv({ cls: "privatesync-error", text: describeError(e) });
      return;
    }
    if (this.selected === v) this.renderDetail(deps, v, loaded);
  }

  private renderDetail(
    deps: HistoryDeps,
    v: FileVersionInfo,
    loaded: Loaded,
  ): void {
    const { detailEl } = this;
    detailEl.empty();
    const bar = detailEl.createDiv({ cls: "privatesync-history-bar" });
    const canDiff = loaded.text !== null && this.current?.text != null;
    const mode = canDiff ? this.mode : "preview";
    if (canDiff) {
      for (const [m, label] of [
        ["diff", "Diff with current"],
        ["preview", "Preview"],
      ] as const) {
        const b = bar.createEl("button", { text: label });
        b.toggleClass("is-active", mode === m);
        b.addEventListener("click", () => {
          this.mode = m;
          this.renderDetail(deps, v, loaded);
        });
      }
    }
    bar.createDiv({ cls: "privatesync-history-spacer" });
    const isCurrent = v.sha256 === this.currentSha;
    const restore = bar.createEl("button", {
      text: isCurrent ? "This is the current version" : "Restore this version",
      cls: isCurrent ? "" : "mod-cta",
    });
    restore.disabled = isCurrent || this.busy;
    restore.addEventListener("click", () => void this.restore(v, restore));

    const view = detailEl.createDiv({ cls: "privatesync-history-view" });
    if (loaded.text === null) {
      view.createEl("p", {
        text: `No preview: ${formatSize(v.size)}, not text or too large. SHA-256 ${v.sha256}.`,
      });
    } else if (mode === "preview") {
      view.createEl("pre", {
        cls: "privatesync-history-text",
        text: loaded.text,
      });
    } else {
      this.renderDiff(view, loaded.text, this.current!.text!);
    }
  }

  private renderDiff(el: HTMLElement, before: string, after: string): void {
    el.createEl("p", {
      cls: "privatesync-history-caption",
      text: "From this version (−) to the current file (+).",
    });
    const pre = el.createEl("pre", { cls: "privatesync-history-diff" });
    const diff = lineDiff(before, after);
    if (diff.every((d) => d.kind === "same" || d.kind === "skipped")) {
      pre.createDiv({ text: "No differences in the text." });
      return;
    }
    for (const d of diff) {
      if (d.kind === "skipped") {
        pre.createDiv({
          cls: "privatesync-diff-skipped",
          text: `… ${d.count} unchanged line${d.count === 1 ? "" : "s"}`,
        });
        continue;
      }
      const sign = d.kind === "added" ? "+" : d.kind === "removed" ? "−" : " ";
      pre.createDiv({
        cls: `privatesync-diff-${d.kind}`,
        text: `${sign} ${d.text}`,
      });
    }
  }

  private async restore(
    v: FileVersionInfo,
    button: HTMLButtonElement,
  ): Promise<void> {
    const deps = this.deps();
    if (!deps || this.busy) return;
    this.busy = true;
    button.disabled = true;
    button.setText("Restoring…");
    this.errorEl.setText("");
    try {
      await restoreVersion(deps, v, this.path);
      new Notice(
        `Restored ${this.path} to the version from ${formatTime(v.ts)}.`,
      );
      this.close();
    } catch (e) {
      this.errorEl.setText(describeError(e));
      button.disabled = false;
      button.setText("Restore this version");
    } finally {
      this.busy = false;
    }
  }
}

// --------------------------------------------------------- deleted files

async function openDeletedFiles(plugin: PrivateSyncPlugin): Promise<void> {
  const deps = plugin.historyDeps();
  if (!deps) return;
  let deleted: DeletedFileInfo[];
  try {
    deleted = await deps.history.deletedFiles();
  } catch (e) {
    new Notice(`Could not load deleted files: ${describeError(e)}`);
    return;
  }
  if (deleted.length === 0) {
    new Notice("No deleted files to restore.");
    return;
  }
  new DeletedFilesModal(plugin.app, plugin, deleted).open();
}

class DeletedFilesModal extends FuzzySuggestModal<DeletedFileInfo> {
  constructor(
    app: App,
    private readonly plugin: PrivateSyncPlugin,
    private readonly deleted: DeletedFileInfo[],
  ) {
    super(app);
    this.setPlaceholder("Choose a deleted file to restore");
  }

  getItems(): DeletedFileInfo[] {
    return this.deleted;
  }

  getItemText(item: DeletedFileInfo): string {
    return item.path;
  }

  override renderSuggestion(
    match: FuzzyMatch<DeletedFileInfo>,
    el: HTMLElement,
  ): void {
    super.renderSuggestion(match, el);
    const d = match.item;
    el.createEl("small", {
      cls: "privatesync-suggestion-note",
      text: `Deleted ${formatTime(d.deletedTs)} by ${d.deletedBy} · ${formatSize(d.last.size)}`,
    });
  }

  onChooseItem(item: DeletedFileInfo): void {
    void this.restore(item);
  }

  private async restore(item: DeletedFileInfo): Promise<void> {
    const deps = this.plugin.historyDeps();
    if (!deps) {
      new Notice("Sync is locked. Unlock it to restore files.");
      return;
    }
    try {
      const path = await restoreDeleted(deps, item);
      new Notice(`Restored ${path}.`);
      void this.app.workspace.openLinkText(path, "", false);
    } catch (e) {
      new Notice(`Could not restore ${item.path}: ${describeError(e)}`);
    }
  }
}
