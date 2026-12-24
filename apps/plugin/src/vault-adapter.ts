// The sync engine's VaultAdapter over Obsidian's vault (plan §6.3). Notes and
// attachments go through `app.vault` and `app.fileManager`, so Obsidian's
// caches and events stay right. Files under the config folder are not in the
// vault index, so with config sync on (plan §6.4) they go through
// `vault.adapter` instead.
//
// Only types are imported from `obsidian`, so tests pass a fake `App`.

import type { App, DataAdapter, TFile } from "obsidian";
import { isWithin } from "./exclusions.ts";
import type { FileStat, VaultAdapter } from "./sync/types.ts";
import { toArrayBuffer } from "./transport.ts";

export interface ObsidianVaultAdapterOptions {
  /** Whether to list and handle files under the config folder. */
  includeConfig: () => boolean;
  /** Folders under the config folder not to descend into when listing. */
  skipFolder?: (path: string) => boolean;
}

type AppLike = Pick<App, "vault" | "fileManager">;

export class ObsidianVaultAdapter implements VaultAdapter {
  constructor(
    private readonly app: AppLike,
    private readonly options: ObsidianVaultAdapterOptions,
  ) {}

  private get vault() {
    return this.app.vault;
  }

  private get adapter(): DataAdapter {
    return this.app.vault.adapter;
  }

  private isConfig(path: string): boolean {
    return isWithin(path, this.vault.configDir);
  }

  async list(): Promise<string[]> {
    const paths = this.vault.getFiles().map((f) => f.path);
    if (this.options.includeConfig()) {
      paths.push(...(await this.listConfig(this.vault.configDir)));
    }
    return paths;
  }

  private async listConfig(folder: string): Promise<string[]> {
    if (!(await this.adapter.exists(folder))) return [];
    const { files, folders } = await this.adapter.list(folder);
    const out = [...files];
    for (const sub of folders) {
      if (this.options.skipFolder?.(sub)) continue;
      out.push(...(await this.listConfig(sub)));
    }
    return out;
  }

  async stat(path: string): Promise<FileStat | null> {
    if (this.isConfig(path)) {
      const s = await this.adapter.stat(path);
      return s?.type === "file" ? { size: s.size, mtime: s.mtime } : null;
    }
    const file = this.vault.getFileByPath(path);
    return file ? { size: file.stat.size, mtime: file.stat.mtime } : null;
  }

  async read(path: string): Promise<Uint8Array> {
    if (this.isConfig(path)) {
      return new Uint8Array(await this.adapter.readBinary(path));
    }
    return new Uint8Array(await this.vault.readBinary(this.file(path)));
  }

  async write(
    path: string,
    data: Uint8Array,
    options: { mtime?: number } = {},
  ): Promise<void> {
    const buffer = toArrayBuffer(data);
    const writeOptions =
      options.mtime === undefined ? {} : { mtime: options.mtime };
    if (this.isConfig(path)) {
      await this.ensureConfigFolder(parentOf(path));
      await this.adapter.writeBinary(path, buffer, writeOptions);
      return;
    }
    const file = this.vault.getFileByPath(path);
    if (file) {
      await this.vault.modifyBinary(file, buffer, writeOptions);
    } else {
      await this.ensureFolder(parentOf(path));
      await this.vault.createBinary(path, buffer, writeOptions);
    }
  }

  async delete(path: string): Promise<void> {
    if (this.isConfig(path)) {
      if (await this.adapter.exists(path)) await this.adapter.remove(path);
      return;
    }
    const file = this.vault.getFileByPath(path);
    // Goes to the trash the user chose in Obsidian's settings.
    if (file) await this.app.fileManager.trashFile(file);
  }

  async rename(from: string, to: string): Promise<void> {
    if (this.isConfig(from) || this.isConfig(to)) {
      if (this.isConfig(from) !== this.isConfig(to)) {
        // A move across the boundary: copy then delete.
        await this.write(to, await this.read(from));
        await this.delete(from);
        return;
      }
      await this.ensureConfigFolder(parentOf(to));
      await this.adapter.rename(from, to);
      return;
    }
    await this.ensureFolder(parentOf(to));
    // `vault.rename`, not `fileManager.renameFile`: the device that made the
    // rename already updated the links to it, and those edits arrive as their
    // own commits. Updating them again here would edit the same notes twice.
    await this.vault.rename(this.file(from), to);
  }

  private file(path: string): TFile {
    const file = this.vault.getFileByPath(path);
    if (!file) throw new Error(`no file at ${path}`);
    return file;
  }

  private async ensureFolder(folder: string): Promise<void> {
    if (folder === "" || this.vault.getFolderByPath(folder)) return;
    await this.ensureFolder(parentOf(folder));
    try {
      await this.vault.createFolder(folder);
    } catch (e) {
      // Created meanwhile (for example by another write in the same batch).
      if (!this.vault.getFolderByPath(folder)) throw e;
    }
  }

  private async ensureConfigFolder(folder: string): Promise<void> {
    if (folder === "" || (await this.adapter.exists(folder))) return;
    await this.ensureConfigFolder(parentOf(folder));
    await this.adapter.mkdir(folder);
  }
}

function parentOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}
