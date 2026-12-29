import { normalizePath, TFile, type App } from "obsidian";
import type { LocalEntry, LocalFs, Stat } from "./engine.ts";

export const RECOVERY_DIR = ".vault-drive-sync-recovery";

/** The vault, seen through Obsidian's own API so that open notes and the file list stay correct. */
export class VaultFs implements LocalFs {
  private app: App;
  private batch: string;
  /** Paths this sync is touching, so the plugin can tell its own changes from the user's. */
  readonly touching = new Set<string>();
  private parents = new Set<string>();

  constructor(app: App) {
    this.app = app;
    this.batch = `${RECOVERY_DIR}/${new Date().toISOString().replace(/[:.]/g, "-")}`;
  }

  async list(): Promise<LocalEntry[]> {
    return this.app.vault.getFiles().map((f) => ({
      path: f.path.normalize("NFC"), realPath: f.path, size: f.stat.size, mtime: f.stat.mtime,
    }));
  }

  async stat(path: string): Promise<Stat | null> {
    // Ask the disk, not Obsidian's memory.
    if (!(await this.app.vault.adapter.exists(path, true))) return null;
    const s = await this.app.vault.adapter.stat(path);
    if (!s) return null;
    if (s.type !== "file") throw new Error("there is a folder with this name");
    return { size: s.size, mtime: s.mtime };
  }

  read(path: string) { return this.app.vault.adapter.readBinary(path); }

  async mkdirs(path: string) {
    const parts = path.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (await this.app.vault.adapter.exists(dir)) continue;
      try { await this.app.vault.adapter.mkdir(dir); } catch (e) {
        if (!(await this.app.vault.adapter.exists(dir))) throw e; // another worker made it first
      }
    }
  }

  async write(path: string, data: ArrayBuffer, mtime: number): Promise<Stat> {
    this.touching.add(path);
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) await this.app.vault.modifyBinary(file, data, { mtime });
    else {
      await this.mkdirs(path);
      await this.app.vault.adapter.writeBinary(path, data, { mtime });
    }
    const s = await this.stat(path);
    if (!s || s.size !== data.byteLength) throw new Error("the file was not written completely");
    return s;
  }

  async saveRecovery(path: string, data: ArrayBuffer) {
    const a = this.app.vault.adapter;
    let target = normalizePath(`${this.batch}/${path}`);
    for (let i = 2; await a.exists(target); i++) target = normalizePath(`${this.batch}/${path.replace(/(\.[^./]*)?$/, ` (${i})$1`)}`);
    await this.mkdirs(target);
    await a.writeBinary(target, data);
    const s = await a.stat(target);
    if (!s || s.size !== data.byteLength) throw new Error("a recovery copy could not be saved, so nothing was changed");
  }

  async remove(path: string) {
    this.touching.add(path);
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) await this.app.vault.delete(file);
    else await this.app.vault.adapter.remove(path);
    const cut = path.lastIndexOf("/");
    if (cut > 0) this.parents.add(path.slice(0, cut));
  }

  /** Removes folders that this sync emptied. With `all`, removes every empty folder. */
  async pruneEmptyFolders(all = false) {
    const a = this.app.vault.adapter;
    const prune = async (dir: string): Promise<boolean> => {
      const l = await a.list(dir);
      let empty = l.files.length === 0;
      for (const f of l.folders) if (!(await prune(f))) empty = false;
      if (!empty) return false;
      // Obsidian's non-recursive rmdir fails on desktop, so check again right before removing.
      const now = await a.list(dir);
      if (now.files.length || now.folders.length) return false;
      this.touching.add(dir);
      await a.rmdir(dir, true);
      return true;
    };
    if (all) {
      for (const f of (await a.list("/")).folders) if (!f.replace(/^\//, "").startsWith(".")) await prune(f);
      return;
    }
    const hasFiles = async (dir: string): Promise<boolean> => {
      const l = await a.list(dir);
      if (l.files.length) return true;
      for (const f of l.folders) if (await hasFiles(f)) return true;
      return false;
    };
    for (let dir of this.parents) {
      while (dir && (await a.exists(dir)) && !(await hasFiles(dir))) {
        await prune(dir);
        dir = dir.slice(0, Math.max(0, dir.lastIndexOf("/")));
      }
    }
  }
}

export interface Recovered { file: string; path: string; batch: string; when: Date }

export async function listRecovery(app: App): Promise<Recovered[]> {
  const a = app.vault.adapter;
  if (!(await a.exists(RECOVERY_DIR))) return [];
  const out: Recovered[] = [];
  const walk = async (dir: string, batch: string, when: Date) => {
    const l = await a.list(dir);
    for (const file of l.files) out.push({ file, path: file.slice(batch.length + 1), batch, when });
    for (const d of l.folders) await walk(d, batch, when);
  };
  for (const b of (await a.list(RECOVERY_DIR)).folders) {
    const when = new Date(b.slice(RECOVERY_DIR.length + 1).replace(/T(\d\d)-(\d\d)-(\d\d)-(\d+)Z$/, "T$1:$2:$3.$4Z"));
    if (!Number.isNaN(when.getTime())) await walk(b, b, when);
  }
  return out.sort((x, y) => +y.when - +x.when || x.path.localeCompare(y.path));
}

export async function restore(app: App, r: Recovered): Promise<string> {
  const a = app.vault.adapter;
  let target = r.path;
  for (let i = 1; await a.exists(target); i++) target = r.path.replace(/(\.[^./]*)?$/, ` (recovered${i > 1 ? ` ${i}` : ""})$1`);
  await new VaultFs(app).mkdirs(target);
  await a.writeBinary(target, await a.readBinary(r.file));
  return target;
}

export async function cleanRecovery(app: App, days: number) {
  if (days <= 0) return;
  const old = (await listRecovery(app)).filter((r) => Date.now() - +r.when > days * 864e5);
  for (const b of new Set(old.map((r) => r.batch))) await app.vault.adapter.rmdir(b, true);
}
