import { debounce, Notice, Platform, Plugin, type TAbstractFile } from "obsidian";
import { http } from "./auth.ts";
import { Drive } from "./drive.ts";
import { actionKey, makePlan, runPlan, type Action, type Base, type Mode, type Options, type Plan, type Result } from "./engine.ts";
import { cleanRecovery, VaultFs } from "./local.ts";
import { ConfirmModal, HeldModal, JoinModal, LogModal, RecoveryModal, SettingsTab } from "./ui.ts";

const DEFAULTS = {
  clientId: "", clientSecret: "", refreshToken: "", rootId: "", rootName: "Obsidian Vault",
  auto: true, minutes: 3, maxDeletes: 20, maxSizeMB: 100, recoveryDays: 30, ignore: [] as string[],
};
interface State { version: 1; device: string; rootId: string; joined: boolean; base: Base; log: string[] }
const VERBS = { push: "uploaded", pull: "downloaded", deleteLocal: "removed here", deleteRemote: "trashed on Drive" };

export default class VaultDriveSync extends Plugin {
  settings = { ...DEFAULTS };
  private state!: State;
  private running = false;
  private again = false;
  private fs: VaultFs | null = null;
  private held: Action[] = [];
  private heldShown = "";
  private lastSync = 0;
  private lastError = "";
  private progress = "";
  private bar: HTMLElement | null = null;
  private soon = debounce(() => void this.sync(false), 8000, true);

  get joined() { return this.state.joined; }
  get log() { return this.state.log; }

  async onload() {
    this.settings = { ...DEFAULTS, ...(await this.loadData()) };
    await this.loadState();
    this.addSettingTab(new SettingsTab(this.app, this));
    this.addRibbonIcon("refresh-cw", "Sync with Google Drive", () => void this.sync(true));
    if (!Platform.isMobile) {
      this.bar = this.addStatusBarItem();
      this.bar.addClass("mod-clickable");
      this.bar.onclick = () => (this.held.length ? new HeldModal(this.app, this, this.held).open() : void this.sync(true));
    }
    this.addCommand({ id: "sync", name: "Sync now", callback: () => void this.sync(true) });
    this.addCommand({ id: "recover", name: "Recover files", callback: () => new RecoveryModal(this.app).open() });
    this.addCommand({ id: "activity", name: "Show sync activity", callback: () => new LogModal(this.app, this.log).open() });
    this.addCommand({
      id: "review", name: "Review waiting deletions",
      checkCallback: (check) => { if (!this.held.length) return false; if (!check) new HeldModal(this.app, this, this.held).open(); return true; },
    });
    this.registerObsidianProtocolHandler("vault-drive-sync", (p) => this.askToConnect(p.d ?? ""));

    this.app.workspace.onLayoutReady(() => {
      const changed = (f: TAbstractFile, old?: string) => {
        if (this.fs?.touching.has(f.path) || (old && this.fs?.touching.has(old))) return;
        if (this.settings.auto) this.soon();
      };
      this.registerEvent(this.app.vault.on("create", (f) => changed(f)));
      this.registerEvent(this.app.vault.on("modify", (f) => changed(f)));
      this.registerEvent(this.app.vault.on("delete", (f) => changed(f)));
      this.registerEvent(this.app.vault.on("rename", (f, old) => changed(f, old)));
      this.registerDomEvent(document, "visibilitychange", () => {
        if (document.visibilityState === "visible" && Date.now() - this.lastSync > 15_000) void this.sync(false);
      });
      this.registerInterval(window.setInterval(() => {
        if (document.visibilityState === "visible" && Date.now() - this.lastSync >= this.settings.minutes * 60_000 - 5000) void this.sync(false);
      }, 30_000));
      void cleanRecovery(this.app, this.settings.recoveryDays).catch(console.error);
      window.setTimeout(() => void this.sync(false), 3000);
    });
    this.show();
  }

  onunload() { this.soon.cancel(); }

  // ---- storage ----

  saveSettings() { return this.saveData(this.settings); }

  private file(name: string) { return `${this.manifest.dir}/${name}`; }

  /**
   * The state says what this device last had in common with Drive. If it is lost, belongs to another
   * device, or belongs to another Drive folder, it must not be used: the first sync is asked for again.
   */
  private async loadState() {
    let device: string | null = this.app.loadLocalStorage("vault-drive-sync-device");
    if (!device) {
      device = crypto.randomUUID();
      this.app.saveLocalStorage("vault-drive-sync-device", device);
    }
    this.state = { version: 1, device, rootId: this.settings.rootId, joined: false, base: {}, log: [] };
    for (const f of ["state.json", "state.backup.json"]) {
      try {
        const s = JSON.parse(await this.app.vault.adapter.read(this.file(f))) as State;
        if (s.version === 1 && s.device === device && s.rootId === this.settings.rootId && s.base) { this.state = s; return; }
      } catch { /* missing or damaged: try the other copy */ }
    }
  }

  private async saveState() {
    const text = JSON.stringify(this.state);
    await this.app.vault.adapter.write(this.file("state.backup.json"), text);
    await this.app.vault.adapter.write(this.file("state.json"), text);
  }

  private async resetState() {
    this.state = { ...this.state, rootId: this.settings.rootId, joined: false, base: {} };
    this.held = [];
    await this.saveState();
  }

  // ---- connection ----

  private drive() {
    const s = this.settings;
    return new Drive(http, { clientId: s.clientId, clientSecret: s.clientSecret, refreshToken: s.refreshToken }, s.rootId);
  }

  private idle() { if (this.running) throw new Error("A sync is running. Try again when it is done."); }

  async connect(refreshToken: string) {
    this.idle();
    const s = this.settings;
    const { clientId, clientSecret } = s;
    const root = await new Drive(http, { clientId, clientSecret, refreshToken }).findOrCreateRoot(s.rootName);
    Object.assign(s, { refreshToken, rootId: root.id });
    await this.saveSettings();
    if (this.state.rootId !== root.id) await this.resetState();
    new Notice(root.created ? `Created "${s.rootName}" on Google Drive.` : `Found the existing "${s.rootName}" folder on Google Drive.`);
    void this.sync(true);
  }

  setupLink() {
    const { clientId, clientSecret, refreshToken, rootId, rootName } = this.settings;
    const bytes = new TextEncoder().encode(JSON.stringify([1, clientId, clientSecret, refreshToken, rootId, rootName]));
    const d = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return `obsidian://vault-drive-sync?d=${d}`;
  }

  useSetupLink(link: string) {
    const d = link.match(/[?&]d=([\w-]+)/)?.[1];
    if (!d) throw new Error("That is not a setup link.");
    this.askToConnect(d);
  }

  private askToConnect(d: string) {
    let v: unknown[];
    try {
      const raw = atob(d.replace(/-/g, "+").replace(/_/g, "/"));
      v = JSON.parse(new TextDecoder().decode(Uint8Array.from(raw, (ch) => ch.charCodeAt(0))));
      if (v[0] !== 1 || v.length !== 6 || v.slice(1).some((x) => typeof x !== "string" || !x)) throw 0;
    } catch { new Notice("This setup link is damaged. Copy it again."); return; }
    const [, clientId, clientSecret, refreshToken, rootId, rootName] = v as [number, string, string, string, string, string];
    // Anyone can send a link, and accepting one decides where the notes go.
    new ConfirmModal(this.app, "Connect this vault?",
      `"${this.app.vault.getName()}" will sync with the Drive folder "${rootName}". Continue only if this code came from your own device.`,
      "Connect", async () => {
        try {
          this.idle();
          Object.assign(this.settings, { clientId, clientSecret, refreshToken, rootId, rootName });
          await this.saveSettings();
          if (this.state.rootId !== rootId) await this.resetState();
          void this.sync(true);
        } catch (e) { new Notice(e instanceof Error ? e.message : String(e)); }
      }).open();
  }

  async disconnect() {
    this.idle();
    Object.assign(this.settings, { refreshToken: "", rootId: "" });
    await this.saveSettings();
    await this.resetState();
    this.show();
  }

  async rejoin() {
    if (this.running) { new Notice("A sync is running. Try again when it is done."); return; }
    await this.resetState();
    await this.sync(true);
  }

  // Not part of the public API, so every step is optional.
  remotelySaveOn(): boolean { return !!(this.app as any).plugins?.enabledPlugins?.has?.("remotely-save"); }
  async disableRemotelySave() { await (this.app as any).plugins?.disablePluginAndSave?.("remotely-save"); }

  async tidy() { this.idle(); return this.drive().tidyEmptyFolders(); }

  // ---- syncing ----

  private options(): Options {
    const s = this.settings;
    const rules = [...s.ignore, "_debug_remotely_save/"].map((r) => r.normalize("NFC").replace(/^\/+|\/+$/g, "")).filter(Boolean);
    return {
      ignore: (p) => p.split("/").some((x) => x.startsWith(".")) || rules.some((r) => p === r || p.startsWith(`${r}/`)),
      maxSize: s.maxSizeMB * 1024 * 1024, maxDeletes: s.maxDeletes, concurrency: Platform.isMobile ? 4 : 6,
    };
  }

  statusText() {
    if (this.running) return this.progress || "Syncing…";
    if (this.remotelySaveOn()) return "Paused: Remotely Save is on";
    if (!this.settings.refreshToken) return "Not connected";
    if (this.lastError) return this.lastError;
    if (!this.state.joined) return "Waiting for the first sync";
    if (this.held.length) return `${this.held.length} deletions waiting for you`;
    return this.lastSync ? `Synced ${new Date(this.lastSync).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "Ready";
  }
  private show() { this.bar?.setText(`Drive: ${this.statusText()}`); }

  private note(line: string) {
    this.state.log.push(`${new Date().toLocaleString()}  ${line}`);
    this.state.log = this.state.log.slice(-1000);
  }

  planJoin(mode: Mode): Promise<Plan> {
    this.idle();
    return makePlan(new VaultFs(this.app), this.drive(), {}, mode, this.options());
  }

  async runJoin(plan: Plan) {
    const r = await this.run(true, async (fs, drive) => {
      this.state.base = {};
      return this.execute(fs, drive, plan);
    });
    if (!r) return;
    // A leftover would look like a new file and spread, so finish the clean-up first.
    const left = r.problems.filter((p) => p.kind === "deleteLocal" || p.kind === "deleteRemote");
    if (left.length) {
      new Notice(`The first sync is not finished: ${left.length} files could not be removed. Run it again.`, 0);
      return;
    }
    this.state.joined = true;
    await this.saveState();
    this.show();
    new Notice("First sync done. This device is now in step with Drive.", 8000);
  }

  async sync(manual: boolean, approved?: Set<string>): Promise<void> {
    const s = this.settings;
    if (!manual && !s.auto) return;
    if (this.remotelySaveOn()) {
      this.show();
      if (manual) new Notice("Turn off Remotely Save first. It would keep bringing deleted files back.", 8000);
      return;
    }
    if (!s.refreshToken || !s.rootId) { if (manual) new Notice("Connect to Google Drive in the plugin settings first."); return; }
    if (this.running) { this.again = true; if (manual) new Notice(this.statusText()); return; }
    if (!this.state.joined) { if (manual) new JoinModal(this.app, this).open(); else this.show(); return; }

    const r = await this.run(manual, async (fs, drive) => {
      const plan = await makePlan(fs, drive, this.state.base, "normal", this.options());
      return this.execute(fs, drive, plan, approved);
    });
    if (!r) return;
    this.held = r.held;
    this.show();
    const key = r.held.map(actionKey).sort().join("\n");
    if (r.held.length && (manual || key !== this.heldShown)) {
      const notice = new Notice(`${r.held.length} deletions are waiting for your OK. Tap to review.`, 0);
      notice.messageEl.onclick = () => new HeldModal(this.app, this, this.held).open();
    } else if (manual) {
      new Notice(r.problems.length ? `${r.done.length} changes synced, ${r.problems.length} will be retried. See the sync activity.`
        : r.done.length ? `${r.done.length} changes synced.` : "Everything is in sync.");
    }
    this.heldShown = key;
  }

  private async execute(fs: VaultFs, drive: Drive, plan: Plan, approved?: Set<string>): Promise<Result> {
    const r = await runPlan(fs, drive, this.state.base, plan, this.options(), {
      approved,
      save: () => this.saveState(),
      progress: (done, total) => { this.progress = `Syncing ${done} of ${total}`; this.show(); },
    });
    await fs.pruneEmptyFolders(plan.mode === "match-drive").catch((e) => console.error("Vault Drive Sync: folder clean-up", e));
    for (const d of r.done) this.note(`${VERBS[d.kind]}: ${d.path}${d.conflict ? " (other version kept in recovery)" : ""}`);
    for (const p of r.problems) this.note(`not synced: ${p.path}: ${p.message}`);
    if (r.done.length || r.problems.length) await this.saveState();
    return r;
  }

  /** One sync at a time. Returns null if it failed as a whole. */
  private async run(manual: boolean, job: (fs: VaultFs, drive: Drive) => Promise<Result>): Promise<Result | null> {
    if (this.running) return null;
    this.running = true;
    this.progress = "";
    this.show();
    const fs = (this.fs = new VaultFs(this.app));
    try {
      const r = await job(fs, this.drive());
      this.lastError = "";
      return r;
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      if (manual || (text !== this.lastError && !/No connection/.test(text))) new Notice(`Drive sync: ${text}`, 10000);
      this.lastError = text;
      this.note(`sync stopped: ${text}`);
      return null;
    } finally {
      this.lastSync = Date.now();
      this.running = false;
      this.show();
      // Obsidian reports file changes a moment later. Keep recognising our own until then.
      window.setTimeout(() => { if (this.fs === fs) this.fs = null; }, 3000);
      if (this.again) { this.again = false; this.soon(); }
    }
  }

  approveHeld(held: Action[]) { return this.sync(true, new Set(held.map(actionKey))); }

  /** Forgetting the last common version turns "deleted" into "new on the other side". */
  async rejectHeld(held: Action[]) {
    if (this.running) { new Notice("A sync is running. Try again when it is done."); return; }
    for (const a of held) delete this.state.base[a.path];
    this.held = [];
    await this.saveState();
    await this.sync(true);
  }
}
