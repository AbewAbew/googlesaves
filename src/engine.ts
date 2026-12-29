/**
 * The sync engine. It knows nothing about Obsidian or HTTP, so it can be tested with fake devices.
 *
 * Rules:
 *  - "Did this file change?" is answered by content hash, never by timestamp.
 *  - Each device remembers the hash it last had in common with Drive (the "base"). A file that is
 *    missing on one side is a deletion only if the other side still equals the base.
 *  - An edit always beats a deletion.
 *  - If both sides were edited, the newer one stays and the older one goes to recovery.
 *  - Every step re-checks the live state just before it changes anything. If something moved,
 *    the step is skipped and the next sync decides again.
 */

export interface Stat { size: number; mtime: number }
export interface LocalEntry extends Stat { path: string; realPath: string }
export interface RemoteEntry extends Stat { path: string; id: string; hash: string }
export interface BaseEntry extends Stat { hash: string; id: string }
export type Base = Record<string, BaseEntry>;

export interface LocalFs {
  list(): Promise<LocalEntry[]>;
  stat(realPath: string): Promise<Stat | null>;
  read(realPath: string): Promise<ArrayBuffer>;
  /** Creates or replaces the file, and returns its new stat. */
  write(realPath: string, data: ArrayBuffer, mtime: number): Promise<Stat>;
  /** Copies the content to the recovery area. */
  saveRecovery(path: string, data: ArrayBuffer): Promise<void>;
  remove(realPath: string): Promise<void>;
}

export interface RemoteListing {
  files: Map<string, RemoteEntry>;
  /** Extra Drive files that share a path with a newer one. */
  duplicates: RemoteEntry[];
  /** Paths that exist on Drive but cannot be synced. They are left alone. */
  blocked: Set<string>;
}

export interface RemoteFs {
  list(): Promise<RemoteListing>;
  /** True only if Drive confirms that the file is trashed, deleted, or moved out of the folder. */
  isGone(id: string): Promise<boolean>;
  /** Asks Drive directly whether the file still has this content. */
  isUnchanged(entry: RemoteEntry): Promise<boolean>;
  read(entry: RemoteEntry): Promise<ArrayBuffer>;
  create(path: string, data: ArrayBuffer, mtime: number): Promise<{ id: string; hash: string }>;
  /** `overwritten` holds versions that another device uploaded at the same moment. */
  update(id: string, data: ArrayBuffer, mtime: number): Promise<{ id: string; hash: string; overwritten: ArrayBuffer[] }>;
  trash(id: string): Promise<void>;
  /** "path\nhash" of files in the Drive trash. */
  listTrashed(): Promise<Set<string>>;
}

export type Kind = "push" | "pull" | "deleteLocal" | "deleteRemote";
export interface Action {
  kind: Kind;
  path: string;
  local?: LocalEntry & { hash: string };
  remote?: RemoteEntry;
  base?: BaseEntry;
  /** The version being replaced was never synced, so keep a copy. */
  conflict?: boolean;
  /** A deletion whose content still exists at another path. */
  moved?: boolean;
}

export type Mode = "normal" | "match-drive" | "match-device" | "merge";

export interface Plan {
  mode: Mode;
  actions: Action[];
  /** New base entries for files that are already identical. */
  equal: Base;
  /** Base entries to forget, because the file is gone on both sides. */
  forget: string[];
  duplicates: RemoteEntry[];
  winners: Map<string, RemoteEntry>;
  skipped: { path: string; reason: string }[];
  localCount: number;
  remoteCount: number;
}

export interface Options {
  ignore(path: string): boolean;
  maxSize: number; // bytes, 0 = no limit
  /** Hold deletions when there are more than this many. */
  maxDeletes: number;
  concurrency: number;
}

export interface Result {
  done: { kind: Kind; path: string; conflict?: boolean }[];
  held: Action[];
  problems: { path: string; kind?: Kind; message: string }[];
}

/** Stops the whole sync: signed out, offline, folder missing. */
export class FatalError extends Error {}

export async function sha256(data: ArrayBuffer): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  let s = "";
  for (const b of d) s += b.toString(16).padStart(2, "0");
  return s;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sameStat = (a: Stat | null | undefined, b: Stat | null | undefined) =>
  !!a && !!b && a.size === b.size && a.mtime === b.mtime;

export async function parallel<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  let failed = false;
  let error: unknown;
  // Always wait for every worker, so nothing keeps running after this returns.
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length && !failed) {
        const item = items[i++]!;
        try { await fn(item); } catch (e) { if (!failed) error = e; failed = true; }
      }
    }),
  );
  if (failed) throw error;
}

export async function makePlan(
  local: LocalFs, remote: RemoteFs, base: Base, mode: Mode, opt: Options,
): Promise<Plan> {
  const listing = await remote.list();
  const locals = new Map<string, LocalEntry & { hash: string }>();
  const skipped: Plan["skipped"] = [];
  const unknown = new Set<string>(listing.blocked);
  for (const p of listing.blocked) skipped.push({ path: p, reason: "Drive cannot provide a checksum or a usable name for it" });

  const tooBig = (s: Stat) => opt.maxSize > 0 && s.size > opt.maxSize;
  const seen = new Set<string>();
  const entries = (await local.list()).filter((e) => {
    if (opt.ignore(e.path)) return false;
    if (seen.has(e.path)) {
      unknown.add(e.path);
      skipped.push({ path: e.path, reason: "two files here have the same name in different Unicode forms" });
      return false;
    }
    seen.add(e.path);
    return true;
  });
  await parallel(entries, opt.concurrency, async (e) => {
    if (tooBig(e)) {
      unknown.add(e.path);
      skipped.push({ path: e.path, reason: "over the size limit" });
      return;
    }
    const b = base[e.path];
    if (b && sameStat(b, e)) {
      locals.set(e.path, { ...e, hash: b.hash });
      return;
    }
    try {
      locals.set(e.path, { ...e, hash: await sha256(await local.read(e.realPath)) });
    } catch (err) {
      // Unreadable is not the same as deleted: leave the path alone.
      unknown.add(e.path);
      skipped.push({ path: e.path, reason: `could not be read: ${message(err)}` });
    }
  });

  const trashed = mode === "merge" ? await remote.listTrashed() : new Set<string>();
  const actions: Action[] = [];
  const equal: Base = {};
  const forget: string[] = [];

  for (const path of new Set([...locals.keys(), ...listing.files.keys(), ...Object.keys(base)])) {
    if (unknown.has(path) || opt.ignore(path)) continue;
    const l = locals.get(path);
    const r = listing.files.get(path);
    const b = base[path];
    if (r && tooBig(r)) {
      skipped.push({ path, reason: "over the size limit" });
      continue;
    }
    const add = (kind: Kind, conflict = false) =>
      actions.push({ kind, path, local: l, remote: r, base: b, conflict });

    if (l && r) {
      if (l.hash === r.hash) equal[path] = { hash: l.hash, id: r.id, size: l.size, mtime: l.mtime };
      else if (mode === "match-drive") add("pull", true);
      else if (mode === "match-device") add("push", true);
      else if (b && l.hash === b.hash) add("pull");
      else if (b && r.hash === b.hash) add("push");
      else add(l.mtime > r.mtime ? "push" : "pull", true);
    } else if (l) {
      if (mode === "match-drive") add("deleteLocal");
      else if (mode === "match-device") add("push");
      else if (b && l.hash === b.hash) add("deleteLocal");
      else if (trashed.has(`${path}\n${l.hash}`)) add("deleteLocal");
      else add("push");
    } else if (r) {
      if (mode === "match-device") add("deleteRemote");
      else if (b && r.hash === b.hash) add("deleteRemote");
      else add("pull");
    } else forget.push(path);
  }

  // A moved file is a deletion plus a creation. Do not count it as lost content.
  const localHashes = new Set([...locals.values()].map((e) => e.hash));
  const remoteHashes = new Set([...listing.files.values()].map((e) => e.hash));
  for (const a of actions) {
    if (a.kind === "deleteLocal") a.moved = remoteHashes.has(a.local!.hash);
    if (a.kind === "deleteRemote") a.moved = localHashes.has(a.remote!.hash);
  }
  return {
    mode, actions, equal, forget, skipped,
    duplicates: listing.duplicates.filter((d) => !opt.ignore(d.path)),
    winners: listing.files,
    localCount: locals.size, remoteCount: listing.files.size,
  };
}

const isDelete = (a: Action) => a.kind === "deleteLocal" || a.kind === "deleteRemote";
export const actionKey = (a: Action) => `${a.kind}:${a.path}`;

/**
 * Deletions that need a yes from the user before they run. The device where the files were deleted
 * asks. The others follow, because they keep recovery copies, unless most of the vault would go.
 */
export function deletionsToHold(plan: Plan, baseCount: number, maxDeletes: number, approved: Set<string>): Action[] {
  const lost = plan.actions.filter((a) => isDelete(a) && !a.moved && !approved.has(actionKey(a)));
  const mostOfVault = lost.length >= 5 && lost.length * 2 >= baseCount;
  if (mostOfVault) return lost;
  const fromHere = lost.filter((a) => a.kind === "deleteRemote");
  return fromHere.length > maxDeletes ? fromHere : [];
}

export async function runPlan(
  local: LocalFs, remote: RemoteFs, base: Base, plan: Plan, opt: Options,
  hooks: {
    approved?: Set<string>;
    save?: () => Promise<void>;
    progress?: (done: number, total: number) => void;
  } = {},
): Promise<Result> {
  const result: Result = { done: [], held: [], problems: [] };
  const baseCount = Object.keys(base).length;
  if (plan.mode === "normal") {
    result.held = deletionsToHold(plan, baseCount, opt.maxDeletes, hooks.approved ?? new Set());
  }
  const held = new Set(result.held.map(actionKey));

  Object.assign(base, plan.equal);
  for (const p of plan.forget) delete base[p];

  const todo = plan.actions.filter((a) => !held.has(actionKey(a)));
  let count = 0;
  let saving: Promise<void> = Promise.resolve();
  const step = async (a: Action) => {
    try {
      const skippedBecause = await runAction(local, remote, base, a);
      if (skippedBecause) result.problems.push({ path: a.path, kind: a.kind, message: skippedBecause });
      else result.done.push({ kind: a.kind, path: a.path, conflict: a.conflict });
    } catch (e) {
      if (e instanceof FatalError) throw e;
      result.problems.push({ path: a.path, kind: a.kind, message: message(e) });
    }
    hooks.progress?.(++count, todo.length);
    if (count % 20 === 0 && hooks.save) {
      saving = saving.then(hooks.save);
      await saving;
    }
  };

  try {
    // Local deletions go first, so that a rename that only changes letter case works on
    // file systems that ignore case. Drive deletions go last, after new content is uploaded.
    const of = (k: Kind) => todo.filter((a) => a.kind === k);
    await parallel(of("deleteLocal"), opt.concurrency, step);
    await parallel(of("pull"), opt.concurrency, step);
    await parallel(of("push"), opt.concurrency, step);
    await parallel(of("deleteRemote"), opt.concurrency, step);

    for (const d of plan.duplicates) {
      try {
        const winner = plan.winners.get(d.path);
        if (!winner || winner.id === d.id || (await remote.isGone(winner.id)) || !(await remote.isUnchanged(d))) continue;
        if (winner.hash !== d.hash) await local.saveRecovery(d.path, await remote.read(d));
        await remote.trash(d.id);
      } catch (e) {
        if (e instanceof FatalError) throw e;
        result.problems.push({ path: d.path, message: message(e) });
      }
    }
  } finally {
    await saving.catch(() => {});
    await hooks.save?.();
  }
  return result;
}

const CHANGED_HERE = "changed on this device during the sync, will retry";
const CHANGED_DRIVE = "changed on Drive during the sync, will retry";

/** Some systems report slightly different times for the same file, so let the content decide. */
async function sameFile(local: LocalFs, realPath: string, now: Stat | null, l: Stat & { hash: string }) {
  if (!now || now.size !== l.size) return false;
  return now.mtime === l.mtime || (await sha256(await local.read(realPath))) === l.hash;
}

/** Returns a reason if the step was skipped. */
async function runAction(
  local: LocalFs, remote: RemoteFs, base: Base, a: Action,
): Promise<string | undefined> {
  const { path, local: l, remote: r } = a;
  const realPath = l?.realPath ?? path;
  const now = await local.stat(realPath);
  if (l ? !(await sameFile(local, realPath, now, l)) : now !== null) return CHANGED_HERE;

  switch (a.kind) {
    case "deleteLocal": {
      if (a.base && !(await remote.isGone(a.base.id))) return CHANGED_DRIVE;
      const data = await local.read(realPath);
      if ((await sha256(data)) !== l!.hash) return CHANGED_HERE;
      await local.saveRecovery(path, data);
      if (!(await sameFile(local, realPath, await local.stat(realPath), l!))) return CHANGED_HERE;
      await local.remove(realPath);
      delete base[path];
      return;
    }
    case "deleteRemote": {
      if (!(await remote.isUnchanged(r!))) return CHANGED_DRIVE;
      await remote.trash(r!.id);
      delete base[path];
      return;
    }
    case "pull": {
      if (!(await remote.isUnchanged(r!))) return CHANGED_DRIVE;
      const data = await remote.read(r!);
      if ((await sha256(data)) !== r!.hash) return "the download did not match its checksum, will retry";
      if (l && a.conflict) await local.saveRecovery(path, await local.read(realPath));
      const again = await local.stat(realPath);
      if (l ? !(await sameFile(local, realPath, again, l)) : again !== null) return CHANGED_HERE;
      const stat = await local.write(realPath, data, r!.mtime);
      base[path] = { hash: r!.hash, id: r!.id, size: stat.size, mtime: stat.mtime };
      return;
    }
    case "push": {
      const data = await local.read(realPath);
      const hash = await sha256(data);
      let sent;
      if (r) {
        if (!(await remote.isUnchanged(r))) return CHANGED_DRIVE;
        if (a.conflict) await local.saveRecovery(path, await remote.read(r));
        const updated = await remote.update(r.id, data, l!.mtime);
        for (const lost of updated.overwritten) await local.saveRecovery(path, lost);
        sent = updated;
      } else {
        // The listing can lag behind. Do not create a second copy of a file that is still there.
        if (a.base && !(await remote.isGone(a.base.id))) return CHANGED_DRIVE;
        sent = await remote.create(path, data, l!.mtime);
      }
      if (sent.hash && sent.hash !== hash) throw new Error("the upload did not match its checksum");
      base[path] = { hash, id: sent.id, size: l!.size, mtime: l!.mtime };
      return;
    }
  }
}
