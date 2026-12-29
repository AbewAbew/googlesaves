import { Modal, Notice, Platform, PluginSettingTab, Setting, type App } from "obsidian";
import qrcode from "qrcode-generator";
import type { Action, Mode, Plan } from "./engine.ts";
import { signIn } from "./auth.ts";
import { listRecovery, restore } from "./local.ts";
import type VaultDriveSync from "./main.ts";

const n = (c: number, word: string) => `${c} ${word}${c === 1 ? "" : "s"}`;

function fileList(el: HTMLElement, title: string, paths: string[], open = false) {
  if (!paths.length) return;
  const d = el.createEl("details", { cls: "vds-list" });
  d.open = open;
  d.createEl("summary", { text: `${title} (${paths.length})` });
  const ul = d.createEl("ul");
  for (const p of paths.slice(0, 500)) ul.createEl("li", { text: p });
  if (paths.length > 500) ul.createEl("li", { text: `… and ${paths.length - 500} more` });
}

const MODES: { mode: Mode; name: string; desc: string }[] = [
  { mode: "match-device", name: "Use this device's files", desc: "Drive becomes a copy of this device. Choose this on the device you already cleaned up." },
  { mode: "match-drive", name: "Use the files on Drive", desc: "This device becomes a copy of Drive. Files that are only here are removed, with a recovery copy. Choose this on your phone." },
  { mode: "merge", name: "Keep everything from both", desc: "Nothing is removed, except files that were recently deleted on Drive. Old files that are only here will spread to your other devices." },
];

/** First sync on a device: choose a direction, look at the exact result, then confirm. */
export class JoinModal extends Modal {
  private plugin: VaultDriveSync;
  constructor(app: App, plugin: VaultDriveSync) { super(app); this.plugin = plugin; }

  onOpen() {
    this.setTitle("First sync on this device");
    this.contentEl.empty();
    this.contentEl.createEl("p", { text: "Which files should win? You will see a preview before anything changes." });
    for (const m of MODES) {
      new Setting(this.contentEl).setName(m.name).setDesc(m.desc)
        .addButton((b) => b.setButtonText("Preview").onClick(() => this.preview(m.mode, m.name)));
    }
  }

  private async preview(mode: Mode, name: string) {
    this.contentEl.empty();
    this.contentEl.createEl("p", { text: "Comparing files…" });
    let plan: Plan;
    try { plan = await this.plugin.planJoin(mode); } catch (e) {
      this.contentEl.empty();
      this.contentEl.createEl("p", { text: e instanceof Error ? e.message : String(e), cls: "vds-warn" });
      new Setting(this.contentEl).addButton((b) => b.setButtonText("Back").onClick(() => this.onOpen()));
      return;
    }
    this.setTitle(name);
    const c = this.contentEl;
    c.empty();
    const paths = (f: (a: Action) => boolean) => plan.actions.filter(f).map((a) => a.path).sort();
    c.createEl("p", { text: `This device has ${n(plan.localCount, "file")}. Drive has ${n(plan.remoteCount, "file")}. ${n(Object.keys(plan.equal).length, "file")} already match.` });
    fileList(c, "Remove from this device (recovery copy kept)", paths((a) => a.kind === "deleteLocal"), true);
    fileList(c, "Replace on this device (recovery copy kept)", paths((a) => a.kind === "pull" && !!a.local), true);
    fileList(c, "Move to the Drive trash", paths((a) => a.kind === "deleteRemote"), true);
    fileList(c, "Replace on Drive (recovery copy kept here)", paths((a) => a.kind === "push" && !!a.remote), true);
    fileList(c, "Download to this device", paths((a) => a.kind === "pull" && !a.local));
    fileList(c, "Upload to Drive", paths((a) => a.kind === "push" && !a.remote));
    fileList(c, "Skipped", plan.skipped.map((s) => `${s.path}: ${s.reason}`));
    if (mode === "match-drive") c.createEl("p", { text: "Empty folders on this device are removed too.", cls: "setting-item-description" });
    const wipes = (mode === "match-drive" && !plan.remoteCount) || (mode === "match-device" && !plan.localCount);
    if (wipes) c.createEl("p", { text: "The side you chose has no files, so this would remove everything. Choose another option.", cls: "vds-warn" });
    const row = new Setting(c).addButton((b) => b.setButtonText("Back").onClick(() => this.onOpen()));
    if (!wipes) row.addButton((b) => b.setButtonText("Start").setCta().onClick(() => {
      this.close();
      void this.plugin.runJoin(plan);
    }));
  }
}

export class HeldModal extends Modal {
  private plugin: VaultDriveSync;
  private held: Action[];
  constructor(app: App, plugin: VaultDriveSync, held: Action[]) { super(app); this.plugin = plugin; this.held = held; }
  onOpen() {
    this.setTitle("Did you mean to delete these?");
    const c = this.contentEl;
    c.createEl("p", { text: "This is a large deletion, so it is waiting for you. Everything else has synced." });
    fileList(c, "Deleted here. Move to the Drive trash?", this.held.filter((a) => a.kind === "deleteRemote").map((a) => a.path), true);
    fileList(c, "Deleted on another device. Remove here?", this.held.filter((a) => a.kind === "deleteLocal").map((a) => a.path), true);
    new Setting(c)
      .addButton((b) => b.setButtonText("No, bring them back").onClick(() => { this.close(); void this.plugin.rejectHeld(this.held); }))
      .addButton((b) => b.setButtonText("Yes, delete them").setWarning().onClick(() => { this.close(); void this.plugin.approveHeld(this.held); }));
  }
}

export class RecoveryModal extends Modal {
  onOpen() { void this.render(); }
  private async render() {
    this.setTitle("Recover files");
    const items = await listRecovery(this.app);
    const c = this.contentEl;
    c.empty();
    c.createEl("p", { text: "Copies of files that a sync removed or replaced on this device." });
    const list = c.createDiv();
    const show = (q: string) => {
      list.empty();
      const hits = items.filter((i) => i.path.toLowerCase().includes(q.toLowerCase()));
      if (!hits.length) list.createEl("p", { text: "Nothing here." });
      for (const r of hits.slice(0, 200)) {
        new Setting(list).setName(r.path).setDesc(r.when.toLocaleString()).addButton((b) => b.setButtonText("Restore").onClick(async () => {
          try {
            new Notice(`Restored as ${await restore(this.app, r)}`);
            b.setDisabled(true).setButtonText("Restored");
          } catch (e) { new Notice(`Could not restore: ${e}`); }
        }));
      }
      if (hits.length > 200) list.createEl("p", { text: "Showing the first 200. Search to narrow it down." });
    };
    const search = createEl("input", { type: "search", placeholder: "Search", cls: "vds-search" });
    search.oninput = () => show(search.value);
    c.insertBefore(search, list);
    show("");
  }
}

export class LogModal extends Modal {
  private lines: string[];
  constructor(app: App, lines: string[]) { super(app); this.lines = lines; }
  onOpen() {
    this.setTitle("Sync activity");
    this.contentEl.createEl("pre", { cls: "vds-log", text: this.lines.length ? [...this.lines].reverse().join("\n") : "No activity yet." });
  }
}

class QrModal extends Modal {
  private link: string;
  constructor(app: App, link: string) { super(app); this.link = link; }
  onOpen() {
    this.setTitle("Connect your phone");
    const c = this.contentEl;
    c.createEl("p", { text: "With this plugin turned on in Obsidian on your phone, scan this with the camera and open it in Obsidian." });
    const qr = qrcode(0, "L");
    qr.addData(this.link);
    qr.make();
    c.createEl("img", { cls: "vds-qr", attr: { src: qr.createDataURL(6, 24), alt: "Setup code" } });
    c.createEl("p", { text: "Treat this like a password. It gives access to the files this plugin stores on your Drive, and to nothing else there.", cls: "vds-warn" });
    new Setting(c).addButton((b) => b.setButtonText("Copy the link instead").onClick(async () => {
      await navigator.clipboard.writeText(this.link);
      new Notice("Copied");
    }));
  }
}

export class ConfirmModal extends Modal {
  private heading: string; private text: string; private yes: string; private then: () => void;
  constructor(app: App, heading: string, text: string, yes: string, then: () => void) {
    super(app); this.heading = heading; this.text = text; this.yes = yes; this.then = then;
  }
  onOpen() {
    this.setTitle(this.heading);
    this.contentEl.createEl("p", { text: this.text });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) => b.setButtonText(this.yes).setCta().onClick(() => { this.close(); this.then(); }));
  }
}

export class SettingsTab extends PluginSettingTab {
  private plugin: VaultDriveSync;
  constructor(app: App, plugin: VaultDriveSync) { super(app, plugin); this.plugin = plugin; }

  display() {
    const { containerEl: c, plugin: p } = this;
    const s = p.settings;
    c.empty();
    const save = () => p.saveSettings();
    const act = (f: () => Promise<unknown>) => async () => {
      try { await f(); } catch (e) { new Notice(e instanceof Error ? e.message : String(e), 12000); }
      this.display();
    };

    if (p.remotelySaveOn()) {
      new Setting(c).setClass("vds-warn").setName("Remotely Save is still on")
        .setDesc("It would keep bringing deleted files back, so syncing here is paused until it is off. Turn it off on every device.")
        .addButton((b) => b.setButtonText("Turn it off here").setCta().onClick(act(() => p.disableRemotelySave())));
    }

    if (!s.refreshToken || !s.rootId) {
      new Setting(c).setName("Connect to Google Drive").setHeading();
      if (Platform.isDesktopApp) {
        c.createEl("p", { text: "Create a free Google \"Desktop app\" client (steps are in the README), then paste its two values here." });
        new Setting(c).setName("Client ID").addText((t) => t.setPlaceholder("….apps.googleusercontent.com").setValue(s.clientId).onChange((v) => { s.clientId = v.trim(); void save(); }));
        new Setting(c).setName("Client secret").addText((t) => { t.inputEl.type = "password"; t.setValue(s.clientSecret).onChange((v) => { s.clientSecret = v.trim(); void save(); }); });
        new Setting(c).setName("Drive folder name").setDesc("Created in My Drive if it does not exist. You can move or rename it later.")
          .addText((t) => t.setValue(s.rootName).onChange((v) => { s.rootName = v.trim(); void save(); }));
        new Setting(c).setName("Sign in").setDesc("Opens your browser.").addButton((b) => b.setButtonText("Sign in with Google").setCta().onClick(async () => {
          b.setDisabled(true).setButtonText("Waiting for the browser…");
          await act(async () => {
            if (!s.clientId || !s.clientSecret || !s.rootName) throw new Error("Fill in the three fields first.");
            await p.connect(await signIn(s.clientId, s.clientSecret));
          })();
        }));
      } else c.createEl("p", { text: "On your computer, open this plugin's settings and choose \"Show code\". Scan it with this phone's camera, or paste the link below." });
      let link = "";
      new Setting(c).setName("Setup link from another device").addText((t) => t.setPlaceholder("obsidian://vault-drive-sync?…").onChange((v) => { link = v.trim(); }))
        .addButton((b) => b.setButtonText("Connect").onClick(act(async () => p.useSetupLink(link))));
    } else {
      new Setting(c).setName(`Connected to the Drive folder "${s.rootName}"`).setDesc(p.statusText())
        .addButton((b) => b.setButtonText(p.joined ? "Sync now" : "Start first sync").setCta().onClick(() => void p.sync(true)));
      new Setting(c).setName("Connect another device").setDesc("Your phone does not need its own Google sign-in.")
        .addButton((b) => b.setButtonText("Show code").onClick(() => new QrModal(this.app, p.setupLink()).open()));
    }

    new Setting(c).setName("Syncing").setHeading();
    new Setting(c).setName("Sync automatically").setDesc("On start, after you edit, when you return to the app, and on a timer.")
      .addToggle((t) => t.setValue(s.auto).onChange((v) => { s.auto = v; void save(); }));
    new Setting(c).setName("Check Drive every").addDropdown((d) => d.addOptions({ "1": "1 minute", "3": "3 minutes", "5": "5 minutes", "15": "15 minutes", "60": "1 hour" })
      .setValue(String(s.minutes)).onChange((v) => { s.minutes = Number(v); void save(); }));
    new Setting(c).setName("Ask before deleting more than").setDesc("Files in one sync. Moved and renamed files do not count.")
      .addText((t) => { t.inputEl.type = "number"; t.setValue(String(s.maxDeletes)).onChange((v) => { const x = parseInt(v, 10); if (x >= 0) { s.maxDeletes = x; void save(); } }); });
    new Setting(c).setName("Ignore").setDesc("One file or folder per line, for example Private/ or notes/draft.md. Use the same list on every device. Hidden files and .obsidian are never synced.")
      .addTextArea((t) => t.setValue(s.ignore.join("\n")).onChange((v) => { s.ignore = v.split("\n").map((x) => x.trim()).filter(Boolean); void save(); }));
    new Setting(c).setName("Skip files larger than (MB)").setDesc("0 means no limit.")
      .addText((t) => { t.inputEl.type = "number"; t.setValue(String(s.maxSizeMB)).onChange((v) => { const x = parseFloat(v); if (x >= 0) { s.maxSizeMB = x; void save(); } }); });

    new Setting(c).setName("Safety").setHeading();
    new Setting(c).setName("Recover files").setDesc("Files that a sync removed or replaced on this device.")
      .addButton((b) => b.setButtonText("Open").onClick(() => new RecoveryModal(this.app).open()));
    new Setting(c).setName("Keep recovery copies for (days)").setDesc("0 keeps them forever.")
      .addText((t) => { t.inputEl.type = "number"; t.setValue(String(s.recoveryDays)).onChange((v) => { const x = parseInt(v, 10); if (x >= 0) { s.recoveryDays = x; void save(); } }); });
    new Setting(c).setName("Sync activity").addButton((b) => b.setButtonText("Open").onClick(() => new LogModal(this.app, p.log).open()));

    if (s.refreshToken) {
      new Setting(c).setName("Tidy up Drive").setDesc("Trashes empty folders left in the Drive folder. Do this while other devices are idle.")
        .addButton((b) => b.setButtonText("Tidy").onClick(act(async () => { new Notice(`Removed ${n(await p.tidy(), "empty folder")}`); })));
      new Setting(c).setName("Redo the first sync").setDesc("Choose again which side wins on this device.")
        .addButton((b) => b.setButtonText("Start").onClick(() => void p.rejoin()));
      new Setting(c).setName("Disconnect this device").setDesc("Your files stay here and on Drive.")
        .addButton((b) => b.setButtonText("Disconnect").setWarning().onClick(act(() => p.disconnect())));
    }
  }
}
