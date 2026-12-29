import { FatalError, type RemoteEntry, type RemoteFs, type RemoteListing } from "./engine.ts";

export interface HttpRequest {
  url: string; method: string; headers: Record<string, string>; body?: ArrayBuffer | string;
}
export interface HttpResponse { status: number; headers: Record<string, string>; body: ArrayBuffer }
export type Http = (req: HttpRequest) => Promise<HttpResponse>;

export interface Credentials { clientId: string; clientSecret: string; refreshToken: string }

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const SCOPE = "https://www.googleapis.com/auth/drive.file";
const FOLDER = "application/vnd.google-apps.folder";
const FIELDS = "id,name,mimeType,parents,size,modifiedTime,createdTime,sha256Checksum,trashed,headRevisionId";
const MULTIPART_LIMIT = 4 * 1024 * 1024;

interface DriveFile {
  id: string; name: string; mimeType: string; parents?: string[]; size?: string;
  modifiedTime: string; createdTime: string; sha256Checksum?: string; trashed?: boolean;
  headRevisionId?: string;
}

export const parseJson = (b: ArrayBuffer): any => {
  try { return JSON.parse(new TextDecoder().decode(b)); } catch { return {}; }
};
const quote = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
const goodName = (n: string) => n !== "" && !/[/\\\0]/.test(n) && !n.startsWith(".");
const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class Drive implements RemoteFs {
  private http: Http;
  private cred: Credentials;
  private rootId: string;
  private sleep: (ms: number) => Promise<void>;
  private token = "";
  private tokenUntil = 0;
  private refreshing: Promise<void> | null = null;
  private folders = new Map<string, Promise<string>>();
  private folderIds = new Set<string>();
  /** Revision of each file when we last checked it. */
  private heads = new Map<string, string>();

  constructor(http: Http, cred: Credentials, rootId = "", sleep = sleepReal) {
    this.http = http; this.cred = cred; this.rootId = rootId; this.sleep = sleep;
  }

  private async refresh() {
    const res = await this.send({
      url: TOKEN_URL, method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.cred.clientId, client_secret: this.cred.clientSecret,
        refresh_token: this.cred.refreshToken, grant_type: "refresh_token",
      }).toString(),
    });
    const j = parseJson(res.body);
    if (res.status !== 200 || !j.access_token) {
      throw new FatalError(j.error === "invalid_grant"
        ? "Google signed this device out. Sign in again in the settings. (If this happens every 7 days, the Google app is still in \"Testing\".)"
        : `Google sign-in failed: ${j.error_description ?? j.error ?? res.status}`);
    }
    this.token = j.access_token;
    this.tokenUntil = Date.now() + (Number(j.expires_in ?? 3600) - 120) * 1000;
  }

  /** Retries temporary failures. */
  private async send(req: HttpRequest): Promise<HttpResponse> {
    for (let attempt = 0; ; attempt++) {
      let res: HttpResponse | undefined;
      let error: unknown;
      try { res = await this.http(req); } catch (e) { error = e; }
      if (res) {
        const reason = res.status === 403 ? JSON.stringify(parseJson(res.body)) : "";
        const temporary = res.status === 429 || res.status >= 500 || /rateLimitExceeded/i.test(reason);
        if (!temporary) return res;
      }
      if (attempt >= 4) {
        throw new FatalError(res ? `Google Drive is not answering properly (${res.status})` : `No connection to Google: ${error instanceof Error ? error.message : error}`);
      }
      await this.sleep(500 * 2 ** attempt + Math.random() * 400);
    }
  }

  private async call(req: HttpRequest): Promise<HttpResponse> {
    for (let attempt = 0; ; attempt++) {
      if (Date.now() > this.tokenUntil) {
        this.refreshing ??= this.refresh().finally(() => { this.refreshing = null; });
        await this.refreshing;
      }
      const res = await this.send({ ...req, headers: { ...req.headers, Authorization: `Bearer ${this.token}` } });
      if (res.status !== 401) return res;
      if (attempt) throw new FatalError("Google rejected the sign-in. Sign in again in the settings.");
      this.tokenUntil = 0;
    }
  }

  private fail(res: HttpResponse, what: string): never {
    const e = parseJson(res.body).error;
    const text = `${what}: ${e?.message ?? `error ${res.status}`}`;
    const reason = JSON.stringify(e ?? "");
    if (/accessNotConfigured|SERVICE_DISABLED|storageQuotaExceeded|insufficient/i.test(reason)) throw new FatalError(text);
    throw new Error(text);
  }

  private async json(method: string, url: string, body: unknown, what: string): Promise<any> {
    const res = await this.call({
      url, method,
      headers: body === undefined ? {} : { "Content-Type": "application/json; charset=UTF-8" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status < 200 || res.status > 299) this.fail(res, what);
    return parseJson(res.body);
  }

  private async get(id: string): Promise<DriveFile | null> {
    const res = await this.call({ url: `${API}/files/${encodeURIComponent(id)}?fields=${FIELDS}`, method: "GET", headers: {} });
    if (res.status === 404) return null;
    if (res.status !== 200) this.fail(res, "Could not check a file on Drive");
    const f = parseJson(res.body);
    if (!f.id) throw new Error("Drive sent an incomplete answer");
    return f;
  }

  private async query(q: string): Promise<DriveFile[]> {
    // Keyed by id: a file that changes while we page through the list can show up twice.
    const out = new Map<string, DriveFile>();
    let page = "";
    do {
      const p = new URLSearchParams({
        q, pageSize: "1000", spaces: "drive", fields: `nextPageToken,incompleteSearch,files(${FIELDS})`,
      });
      if (page) p.set("pageToken", page);
      const j = await this.json("GET", `${API}/files?${p}`, undefined, "Could not list the Drive folder");
      // A partial list would look like deletions.
      if (!Array.isArray(j.files) || j.incompleteSearch) throw new FatalError("Drive sent an incomplete file list. Nothing was changed.");
      for (const f of j.files as DriveFile[]) out.set(f.id, f);
      page = j.nextPageToken ?? "";
    } while (page);
    return [...out.values()];
  }

  // ---- setup ----

  async findOrCreateRoot(name: string): Promise<{ id: string; created: boolean }> {
    const found = await this.query(`mimeType='${FOLDER}' and trashed=false and name='${quote(name)}' and appProperties has { key='vds' and value='root' }`);
    found.sort((a, b) => a.createdTime.localeCompare(b.createdTime));
    if (found[0]) return { id: found[0].id, created: false };
    const j = await this.json("POST", `${API}/files?fields=id`, { name, mimeType: FOLDER, appProperties: { vds: "root" } }, "Could not create the Drive folder");
    return { id: j.id, created: true };
  }

  // ---- RemoteFs ----

  private buildPaths(files: DriveFile[]) {
    const folders = new Map(files.filter((f) => f.mimeType === FOLDER).map((f) => [f.id, f]));
    const memo = new Map<string, string | null>([[this.rootId, ""]]);
    /** Path with a trailing slash, or null if it is outside our folder. */
    const dir = (id: string | undefined, depth = 0): string | null => {
      if (!id || depth > 100) return null;
      const known = memo.get(id);
      if (known !== undefined) return known;
      const f = folders.get(id);
      const parent = f ? dir(f.parents?.[0], depth + 1) : null;
      const path = parent === null ? null : `${parent}${f!.name.normalize("NFC")}/`;
      memo.set(id, path);
      return path;
    };
    return { folders, dir };
  }

  async list(): Promise<RemoteListing> {
    if (!this.rootId) throw new FatalError("No Drive folder is set up yet.");
    const root = await this.get(this.rootId);
    if (!root || root.trashed) {
      throw new FatalError("The Drive folder is missing or in the trash. Nothing was changed. Restore it on Drive, or connect a new folder in the settings.");
    }
    const all = await this.query("trashed=false");
    const { folders, dir } = this.buildPaths(all);
    this.folders.clear();
    this.folderIds = new Set([this.rootId]);
    for (const f of [...folders.values()].sort((a, b) => a.createdTime.localeCompare(b.createdTime))) {
      const p = dir(f.id);
      if (p === null || p === "") continue;
      this.folderIds.add(f.id);
      if (!this.folders.has(p)) this.folders.set(p, Promise.resolve(f.id));
    }

    const files = new Map<string, RemoteEntry>();
    const duplicates: RemoteEntry[] = [];
    const blocked = new Set<string>();
    for (const f of all) {
      if (f.mimeType === FOLDER) continue;
      const parent = dir(f.parents?.[0]);
      if (parent === null) continue;
      const path = parent + f.name.normalize("NFC");
      if (!f.sha256Checksum || !goodName(f.name) || parent.split("/").slice(0, -1).some((s) => !goodName(s))) {
        blocked.add(path);
        continue;
      }
      const entry: RemoteEntry = {
        path, id: f.id, hash: f.sha256Checksum, size: Number(f.size ?? 0), mtime: Date.parse(f.modifiedTime),
      };
      const other = files.get(path);
      if (!other) files.set(path, entry);
      else {
        // Every device must pick the same winner: the newest, then the smallest id.
        const newer = entry.mtime > other.mtime || (entry.mtime === other.mtime && entry.id < other.id);
        files.set(path, newer ? entry : other);
        duplicates.push(newer ? other : entry);
      }
    }
    return { files, duplicates, blocked };
  }

  async isGone(id: string): Promise<boolean> {
    const f = await this.get(id);
    if (f && !f.trashed) {
      // Still there. Follow the real parents: the folder list can lag behind too.
      let parent = f.parents?.[0];
      for (let i = 0; parent && i < 100; i++) {
        if (this.folderIds.has(parent)) return false;
        parent = (await this.get(parent))?.parents?.[0];
      }
    }
    // Make sure that it is the file that went away, not the whole folder.
    const root = await this.get(this.rootId);
    if (!root || root.trashed) throw new FatalError("The Drive folder went missing during the sync.");
    return true;
  }

  async isUnchanged(e: RemoteEntry): Promise<boolean> {
    const f = await this.get(e.id);
    if (f?.headRevisionId) this.heads.set(e.id, f.headRevisionId);
    return !!f && !f.trashed && f.sha256Checksum === e.hash;
  }

  async read(e: RemoteEntry): Promise<ArrayBuffer> {
    const res = await this.call({ url: `${API}/files/${encodeURIComponent(e.id)}?alt=media`, method: "GET", headers: {} });
    if (res.status !== 200) this.fail(res, "Download failed");
    return res.body;
  }

  private folder(path: string): Promise<string> {
    if (path === "") return Promise.resolve(this.rootId);
    let p = this.folders.get(path);
    if (!p) {
      const cut = path.lastIndexOf("/", path.length - 2) + 1;
      p = (async () => {
        const parent = await this.folder(path.slice(0, cut));
        const j = await this.json("POST", `${API}/files?fields=id`,
          { name: path.slice(cut, -1), mimeType: FOLDER, parents: [parent] }, "Could not create a folder on Drive");
        this.folderIds.add(j.id);
        return j.id as string;
      })();
      p.catch(() => this.folders.delete(path));
      this.folders.set(path, p);
    }
    return p;
  }

  async create(path: string, data: ArrayBuffer, mtime: number) {
    const cut = path.lastIndexOf("/") + 1;
    const parent = await this.folder(path.slice(0, cut));
    return this.upload("POST", `${UPLOAD}/files`, { name: path.slice(cut), parents: [parent], modifiedTime: new Date(mtime).toISOString() }, data);
  }

  async update(id: string, data: ArrayBuffer, mtime: number) {
    const before = this.heads.get(id);
    const sent = await this.upload("PATCH", `${UPLOAD}/files/${encodeURIComponent(id)}`, { modifiedTime: new Date(mtime).toISOString() }, data);
    return { ...sent, overwritten: before && sent.revision ? await this.revisionsBetween(id, before, sent.revision) : [] };
  }

  /**
   * Drive has no "update only if unchanged", so another device can upload between our check and
   * our update. Drive keeps that version as a revision: fetch it so it can go to recovery.
   */
  private async revisionsBetween(id: string, before: string, ours: string): Promise<ArrayBuffer[]> {
    const url = `${API}/files/${encodeURIComponent(id)}/revisions`;
    const ids: string[] = [];
    let page = "";
    do {
      const j = await this.json("GET", `${url}?pageSize=1000&fields=nextPageToken,revisions(id)${page && `&pageToken=${encodeURIComponent(page)}`}`, undefined, "Could not check file versions");
      ids.push(...(j.revisions ?? []).map((r: { id: string }) => r.id));
      page = j.nextPageToken ?? "";
    } while (page);
    const from = ids.indexOf(before);
    const to = ids.indexOf(ours);
    const out: ArrayBuffer[] = [];
    if (from < 0 || to < 0) return out;
    for (const rev of ids.slice(from + 1, to)) {
      const res = await this.call({ url: `${url}/${encodeURIComponent(rev)}?alt=media`, method: "GET", headers: {} });
      if (res.status !== 200) this.fail(res, "Could not fetch a file version");
      out.push(res.body);
    }
    return out;
  }

  private async upload(method: string, url: string, meta: object, data: ArrayBuffer) {
    let res: HttpResponse;
    const type = "application/octet-stream";
    if (data.byteLength <= MULTIPART_LIMIT) {
      const boundary = `vds${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
      const enc = new TextEncoder();
      const head = enc.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: ${type}\r\n\r\n`);
      const tail = enc.encode(`\r\n--${boundary}--`);
      const body = new Uint8Array(head.length + data.byteLength + tail.length);
      body.set(head, 0);
      body.set(new Uint8Array(data), head.length);
      body.set(tail, head.length + data.byteLength);
      res = await this.call({
        url: `${url}?uploadType=multipart&fields=id,sha256Checksum,trashed,headRevisionId`, method,
        headers: { "Content-Type": `multipart/related; boundary=${boundary}` }, body: body.buffer,
      });
    } else {
      const start = await this.call({
        url: `${url}?uploadType=resumable&fields=id,sha256Checksum,trashed,headRevisionId`, method,
        headers: { "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": type },
        body: JSON.stringify(meta),
      });
      const where = Object.entries(start.headers).find(([k]) => k.toLowerCase() === "location")?.[1];
      if (start.status !== 200 || !where) this.fail(start, "Upload could not start");
      res = await this.call({ url: where, method: "PUT", headers: { "Content-Type": type }, body: data });
    }
    if (res.status !== 200 && res.status !== 201) this.fail(res, "Upload failed");
    const j = parseJson(res.body);
    if (!j.id) throw new Error("Drive did not confirm the upload");
    if (j.trashed) throw new Error("its Drive folder is in the trash, will retry");
    return { id: j.id as string, hash: (j.sha256Checksum as string) ?? "", revision: (j.headRevisionId as string) ?? "" };
  }

  async trash(id: string): Promise<void> {
    await this.json("PATCH", `${API}/files/${encodeURIComponent(id)}?fields=id`, { trashed: true }, "Could not move a file to the Drive trash");
  }

  async listTrashed(): Promise<Set<string>> {
    const all = [...(await this.query("trashed=false")), ...(await this.query("trashed=true"))];
    const { dir } = this.buildPaths(all);
    const out = new Set<string>();
    for (const f of all) {
      const p = f.trashed && f.sha256Checksum ? dir(f.parents?.[0]) : null;
      if (p !== null) out.add(`${p}${f.name.normalize("NFC")}\n${f.sha256Checksum}`);
    }
    return out;
  }

  /** Trashes folders on Drive that hold nothing. Only on request: another device may be uploading. */
  async tidyEmptyFolders(): Promise<number> {
    let n = 0;
    for (;;) {
      const all = await this.query("trashed=false");
      const { folders, dir } = this.buildPaths(all);
      const parents = new Set(all.map((f) => f.parents?.[0]));
      const empty = [...folders.values()].filter((f) => f.id !== this.rootId && dir(f.id) && !parents.has(f.id));
      let removed = 0;
      for (const f of empty) {
        if ((await this.query(`'${quote(f.id)}' in parents and trashed=false`)).length) continue;
        await this.trash(f.id);
        removed++;
      }
      n += removed;
      if (!removed || n > 5000) return n;
    }
  }
}
