// The sync engine's VaultAdapter over Obsidian's vault (plan §6.3). Notes and
// attachments go through `app.vault` and `app.fileManager`, so Obsidian's
// caches and events stay right. Files under the config folder are not in the
// vault index, so with config sync on (plan §6.4) they go through
// `vault.adapter` instead.
//
// Only types are imported from `obsidian`, so tests pass a fake `App`.
//
// Conditional writes (card #24). The engine writes and deletes only if the
// file still has the hash it decided on. How close to atomic that check is
// depends on what Obsidian offers:
//
// - A text write over an existing note goes through `vault.process`, which
//   Obsidian documents as an atomic read, modify and save. Its callback is
//   synchronous, so the hash is a synchronous SHA-256 (@noble/hashes). No
//   window.
// - Creating a file uses `vault.createBinary`, which refuses to overwrite a
//   file that appeared meanwhile. No window.
// - Binary data (and text whose bytes do not survive a read as a string, such
//   as a BOM) has no conditional write in Obsidian's API. The adapter reads
//   and hashes the file, then calls `modifyBinary` straight away. A save that
//   lands between that read and the write is lost.
// - Deletes read and hash, then call `fileManager.trashFile`. A save in
//   between goes to the trash with the file (unless the user set Obsidian to
//   delete permanently).
// - The config folder goes through `vault.adapter`, outside the vault index:
//   read and hash, then write or remove. Same window as binary.
//
// Edits still in an editor's buffer (Obsidian saves about 2 s after typing
// stops) are invisible to every vault API. Obsidian itself reconciles an open
// note that changes on disk.

import type { App, DataAdapter, TFile } from "obsidian";
import { isWithin } from "./exclusions.ts";
import { sha256Hex } from "./sync/codec.ts";
import type { FileStat, VaultAdapter } from "./sync/types.ts";
import { toArrayBuffer } from "./transport.ts";

/** Thrown inside `vault.process` to abort a write whose file changed. */
class FileChanged extends Error {}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

/** `data` as a string that encodes back to the same bytes, or `null`. */
function asText(data: Uint8Array): string | null {
  // Whether Obsidian's text read and write keep a BOM is not documented.
  if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) return null;
  try {
    return strictUtf8.decode(data);
  } catch {
    return null;
  }
}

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

  async writeIfUnchanged(
    path: string,
    expected: string | null,
    data: Uint8Array,
    options: { mtime?: number } = {},
  ): Promise<FileStat | null> {
    const buffer = toArrayBuffer(data);
    const writeOptions =
      options.mtime === undefined ? {} : { mtime: options.mtime };
    if (this.isConfig(path)) {
      if ((await this.configHash(path)) !== expected) return null;
      await this.writeConfig(path, buffer, writeOptions);
      return this.stat(path);
    }
    const file = this.vault.getFileByPath(path);
    if (!file) {
      if (expected !== null) return null;
      await this.ensureFolder(parentOf(path));
      try {
        await this.vault.createBinary(path, buffer, writeOptions);
      } catch (e) {
        // createBinary does not overwrite: a file appeared meanwhile.
        if (this.vault.getFileByPath(path)) return null;
        throw e;
      }
      return this.stat(path);
    }
    if (expected === null) return null;
    const text = asText(data);
    if (text !== null) {
      try {
        await this.vault.process(
          file,
          (current) => {
            if (sha256Hex(encoder.encode(current)) !== expected) {
              throw new FileChanged();
            }
            return text;
          },
          writeOptions,
        );
        return this.stat(path);
      } catch (e) {
        if (!(e instanceof FileChanged)) throw e;
        // The text differs. Either the file changed, or its bytes do not
        // survive a read as text (invalid UTF-8, a BOM). The bytes decide.
      }
    }
    if ((await this.vaultHash(file)) !== expected) return null;
    // No await between the check and the write call, but modifyBinary is not
    // conditional: a save that lands before its write is lost.
    await this.vault.modifyBinary(file, buffer, writeOptions);
    return this.stat(path);
  }

  async deleteIfUnchanged(path: string, expected: string): Promise<boolean> {
    if (this.isConfig(path)) {
      if ((await this.configHash(path)) !== expected) return false;
      await this.adapter.remove(path);
      return true;
    }
    const file = this.vault.getFileByPath(path);
    if (!file || (await this.vaultHash(file)) !== expected) return false;
    // Goes to the trash the user chose in Obsidian's settings.
    await this.app.fileManager.trashFile(file);
    return true;
  }

  async rename(from: string, to: string): Promise<void> {
    if (this.isConfig(from) || this.isConfig(to)) {
      if (await this.adapter.exists(to)) throw new Error(`${to} exists`);
      if (this.isConfig(from) !== this.isConfig(to)) {
        // A move across the boundary: copy then delete.
        const data = await this.read(from);
        if (this.isConfig(to)) {
          await this.writeConfig(to, toArrayBuffer(data), {});
          await this.app.fileManager.trashFile(this.file(from));
        } else {
          await this.ensureFolder(parentOf(to));
          await this.vault.createBinary(to, toArrayBuffer(data));
          await this.adapter.remove(from);
        }
        return;
      }
      await this.ensureConfigFolder(parentOf(to));
      await this.adapter.rename(from, to);
      return;
    }
    if (this.vault.getFileByPath(to) || this.vault.getFolderByPath(to)) {
      throw new Error(`${to} exists`);
    }
    await this.ensureFolder(parentOf(to));
    // `vault.rename`, not `fileManager.renameFile`: the device that made the
    // rename already updated the links to it, and those edits arrive as their
    // own commits. Updating them again here would edit the same notes twice.
    await this.vault.rename(this.file(from), to);
  }

  private async vaultHash(file: TFile): Promise<string> {
    return sha256Hex(new Uint8Array(await this.vault.readBinary(file)));
  }

  /** The hash of a file under the config folder, or `null` if there is none. */
  private async configHash(path: string): Promise<string | null> {
    const st = await this.adapter.stat(path);
    if (st?.type !== "file") return null;
    return sha256Hex(new Uint8Array(await this.adapter.readBinary(path)));
  }

  private async writeConfig(
    path: string,
    buffer: ArrayBuffer,
    options: { mtime?: number },
  ): Promise<void> {
    await this.ensureConfigFolder(parentOf(path));
    await this.adapter.writeBinary(path, buffer, options);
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
