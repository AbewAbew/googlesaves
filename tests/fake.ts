import { createHash } from "node:crypto";
import { Drive, type Http, type HttpRequest } from "../src/drive.ts";
import { makePlan, runPlan, type Base, type LocalFs, type Mode, type Options, type Plan, type Result } from "../src/engine.ts";

export const buf = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
export const str = (b: ArrayBuffer) => new TextDecoder().decode(b);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const FOLDER = "application/vnd.google-apps.folder";

interface F { id: string; name: string; mimeType: string; parents: string[]; data?: Uint8Array; modifiedTime: string; createdTime: string; explicitlyTrashed: boolean; appProperties?: any; revisions: { id: string; data: Uint8Array }[] }

/** A small Google Drive that speaks the same HTTP requests as the real one. */
export class FakeDrive {
  files = new Map<string, F>();
  n = 0;
  uploads = 0;
  /** ids hidden from listings, to imitate listing lag */
  lag = new Set<string>();
  pageSize = 7;
  incomplete = false;
  before?: (r: HttpRequest) => Promise<void> | void;
  failNext = 0;
  sessions = new Map<string, { method: string; id?: string; meta: any }>();

  trashed(f: F): boolean {
    if (f.explicitlyTrashed) return true;
    const p = this.files.get(f.parents[0]!);
    return p ? this.trashed(p) : false;
  }
  view(f: F) {
    return {
      id: f.id, name: f.name, mimeType: f.mimeType, parents: f.parents, modifiedTime: f.modifiedTime, createdTime: f.createdTime,
      trashed: this.trashed(f), ...(f.data ? { size: String(f.data.length), sha256Checksum: sha(f.data), headRevisionId: f.revisions.at(-1)!.id } : {}),
    };
  }
  add(meta: any, data?: Uint8Array) {
    const id = `id${String(++this.n).padStart(6, "0")}`;
    const t = new Date(1.8e12 + this.n).toISOString();
    const f: F = { id, name: meta.name, mimeType: meta.mimeType ?? "application/octet-stream", parents: meta.parents ?? ["ROOT"], data, modifiedTime: meta.modifiedTime ?? t, createdTime: t, explicitlyTrashed: false, appProperties: meta.appProperties, revisions: data ? [{ id: `r${this.n}`, data }] : [] };
    this.files.set(id, f);
    return f;
  }
  store(method: string, id: string | undefined, meta: any, data: Uint8Array) {
    this.uploads++;
    if (method === "POST") return this.add(meta, data);
    const f = this.files.get(id!)!;
    f.data = data;
    f.revisions.push({ id: `r${++this.n}`, data });
    f.modifiedTime = meta.modifiedTime;
    return f;
  }

  http: Http = async (r) => {
    await this.before?.(r);
    const ok = (o: any, status = 200, headers = {}) => ({ status, headers, body: buf(JSON.stringify(o)) });
    if (this.failNext > 0) { this.failNext--; return ok({}, 503); }
    const u = new URL(r.url);
    if (u.host === "oauth2.googleapis.com") return ok({ access_token: "t", expires_in: 3600 });
    if (r.headers.Authorization !== "Bearer t") return ok({}, 401);
    const id = u.pathname.match(/\/files\/([^/]+)$/)?.[1];
    if (id && !this.files.has(id)) return ok({ error: { message: "not found" } }, 404);
    const rev = u.pathname.match(/\/files\/([^/]+)\/revisions(?:\/(.+))?$/);
    if (rev) {
      const list = this.files.get(rev[1]!)!.revisions;
      return rev[2] ? { status: 200, headers: {}, body: list.find((v) => v.id === rev[2])!.data.slice().buffer as ArrayBuffer } : ok({ revisions: list.map((v) => ({ id: v.id })) });
    }
    const bytes = typeof r.body === "string" ? new TextEncoder().encode(r.body) : new Uint8Array(r.body ?? new ArrayBuffer(0));

    if (u.pathname === "/session") {
      const s = this.sessions.get(u.searchParams.get("s")!)!;
      return ok(this.view(this.store(s.method, s.id, s.meta, bytes.slice())));
    }
    if (u.pathname.startsWith("/upload")) {
      if (u.searchParams.get("uploadType") === "resumable") {
        const s = String(++this.n);
        this.sessions.set(s, { method: r.method, id, meta: JSON.parse(r.body as string) });
        return ok({}, 200, { Location: `https://www.googleapis.com/session?s=${s}` });
      }
      const b = Buffer.from(bytes);
      const boundary = r.headers["Content-Type"]!.split("boundary=")[1]!;
      const h1 = b.indexOf("\r\n\r\n") + 4;
      const e1 = b.indexOf(`\r\n--${boundary}`, h1);
      const h2 = b.indexOf("\r\n\r\n", e1 + 4) + 4;
      const e2 = b.lastIndexOf(`\r\n--${boundary}--`);
      return ok(this.view(this.store(r.method, id, JSON.parse(b.subarray(h1, e1).toString()), new Uint8Array(b.subarray(h2, e2)))));
    }
    if (r.method === "GET" && id) {
      const f = this.files.get(id)!;
      if (u.searchParams.get("alt") === "media") return { status: 200, headers: {}, body: f.data!.slice().buffer as ArrayBuffer };
      return ok(this.view(f));
    }
    if (r.method === "GET") {
      const q = u.searchParams.get("q")!;
      const want = !q.includes("trashed=true");
      let l = [...this.files.values()].filter((f) => this.trashed(f) !== want && !this.lag.has(f.id));
      const parent = q.match(/^'([^']+)' in parents/)?.[1];
      if (parent) l = l.filter((f) => f.parents[0] === parent);
      if (q.includes("appProperties")) l = l.filter((f) => f.appProperties?.vds && q.includes(`name='${f.name}'`));
      const at = Number(u.searchParams.get("pageToken") ?? 0);
      const next = at + this.pageSize < l.length ? { nextPageToken: String(at + this.pageSize) } : {};
      return ok({ files: l.slice(at, at + this.pageSize).map((f) => this.view(f)), incompleteSearch: this.incomplete, ...next });
    }
    const j = JSON.parse(r.body as string);
    if (r.method === "POST") return ok(this.view(this.add(j)));
    if (j.trashed !== undefined) this.files.get(id!)!.explicitlyTrashed = j.trashed;
    return ok(this.view(this.files.get(id!)!));
  };

  /** What a person sees in the folder. */
  tree(rootId: string) {
    const out: Record<string, string> = {};
    const path = (f: F): string | null => f.id === rootId ? "" : this.files.has(f.parents[0]!) ? ((p) => p === null ? null : `${p}${p ? "/" : ""}${f.name}`)(path(this.files.get(f.parents[0]!)!)) : null;
    for (const f of this.files.values()) if (f.data && !this.trashed(f)) { const p = path(f); if (p) out[p] = str(f.data.slice().buffer as ArrayBuffer); }
    return out;
  }
}

let clock = 1_800_000_000_000;
export class Device implements LocalFs {
  files = new Map<string, { data: string; mtime: number }>();
  recovery: { path: string; data: string }[] = [];
  base: Base = {};
  drive: Drive;
  unreadable = new Set<string>();
  /** like iOS, where the time asked for is not always the time stored */
  ignoresMtime = false;
  opt: Options = { ignore: () => false, maxSize: 0, maxDeletes: 1e9, concurrency: 4 };

  constructor(fake: FakeDrive, rootId: string) {
    this.drive = new Drive(fake.http, { clientId: "c", clientSecret: "s", refreshToken: "r" }, rootId, async () => {});
  }
  put(path: string, data: string) { this.files.set(path, { data, mtime: (clock += 1000) }); }
  del(path: string) { this.files.delete(path); }
  tree() { return Object.fromEntries([...this.files].map(([k, v]) => [k, v.data])); }

  async list() { return [...this.files].map(([p, f]) => ({ path: p.normalize("NFC"), realPath: p, size: buf(f.data).byteLength, mtime: f.mtime })); }
  async stat(p: string) { const f = this.files.get(p); return f ? { size: buf(f.data).byteLength, mtime: f.mtime } : null; }
  async read(p: string) { if (this.unreadable.has(p)) throw new Error("offloaded"); return buf(this.files.get(p)!.data); }
  async write(p: string, d: ArrayBuffer, mtime: number) { this.files.set(p, { data: str(d), mtime: this.ignoresMtime ? (clock += 1000) : mtime }); return (await this.stat(p))!; }
  async saveRecovery(path: string, d: ArrayBuffer) { this.recovery.push({ path, data: str(d) }); }
  async remove(p: string) { this.files.delete(p); }

  plan(mode: Mode = "normal"): Promise<Plan> { return makePlan(this, this.drive, this.base, mode, this.opt); }
  async sync(mode: Mode = "normal", approved?: Set<string>): Promise<Result> {
    if (mode !== "normal") this.base = {};
    return runPlan(this, this.drive, this.base, await this.plan(mode), this.opt, { approved });
  }
}

export async function setup() {
  const fake = new FakeDrive();
  const d = new Drive(fake.http, { clientId: "c", clientSecret: "s", refreshToken: "r" }, "", async () => {});
  const root = (await d.findOrCreateRoot("Vault")).id;
  return { fake, root, pc: new Device(fake, root), phone: new Device(fake, root) };
}
