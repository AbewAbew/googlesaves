import { test } from "node:test";
import assert from "node:assert/strict";
import { actionKey, FatalError } from "../src/engine.ts";
import { Drive } from "../src/drive.ts";
import { Device, setup } from "./fake.ts";

const eq: (a: unknown, b: unknown, m?: string) => void = assert.deepEqual;
async function joined() {
  const s = await setup();
  s.pc.put("a.md", "a1"); s.pc.put("dir/b.md", "b1"); s.pc.put("dir/sub/ü — c.md", "c1");
  await s.pc.sync("match-device");
  await s.phone.sync("match-drive");
  eq(s.phone.tree(), s.pc.tree());
  return s;
}

test("a messy phone follows a clean PC, and nothing comes back", async () => {
  const { pc, phone, fake, root } = await setup();
  for (let i = 0; i < 20; i++) phone.put(`Old/junk${i}.md`, `junk ${i}`);
  phone.put("keep.md", "old text"); phone.put("only on phone.md", "precious");
  pc.put("keep.md", "new text"); pc.put("New/x.md", "x");
  await pc.sync("match-device");
  await phone.sync("match-drive");
  eq(phone.tree(), pc.tree());
  assert.equal(phone.recovery.length, 22); // everything it removed or replaced
  assert(phone.recovery.some((r) => r.data === "precious"));
  for (let i = 0; i < 3; i++) { await pc.sync(); await phone.sync(); }
  eq(pc.tree(), { "keep.md": "new text", "New/x.md": "x" });
  eq(fake.tree(root), pc.tree());
});

test("edits, deletions and renames travel both ways", async () => {
  const { pc, phone, fake, root } = await joined();
  pc.del("a.md"); phone.put("dir/b.md", "b2");
  pc.put("moved/c.md", "c1"); pc.del("dir/sub/ü — c.md");
  await pc.sync(); await phone.sync(); await pc.sync();
  eq(pc.tree(), { "dir/b.md": "b2", "moved/c.md": "c1" });
  eq(phone.tree(), pc.tree());
  eq(fake.tree(root), pc.tree());
});

test("a device that stores its own timestamps does not bring deletions back", async () => {
  const s = await setup();
  s.phone.ignoresMtime = true;
  s.pc.put("a.md", "a1");
  await s.pc.sync("match-device"); await s.phone.sync("match-drive");
  s.pc.del("a.md");
  await s.pc.sync(); await s.phone.sync(); await s.pc.sync();
  eq(s.pc.tree(), {}); eq(s.phone.tree(), {});
});

test("an edit beats a deletion, in both directions", async () => {
  const { pc, phone } = await joined();
  pc.del("a.md"); phone.put("a.md", "edited on phone");
  phone.del("dir/b.md"); pc.put("dir/b.md", "edited on pc");
  await pc.sync(); await phone.sync(); await pc.sync(); await phone.sync();
  assert.equal(pc.tree()["a.md"], "edited on phone");
  assert.equal(phone.tree()["dir/b.md"], "edited on pc");
  eq(pc.tree(), phone.tree());
});

test("both edited: the newest stays, the older goes to recovery", async () => {
  const { pc, phone } = await joined();
  pc.put("a.md", "older"); phone.put("a.md", "newer");
  await pc.sync(); await phone.sync(); await pc.sync();
  assert.equal(pc.tree()["a.md"], "newer"); assert.equal(phone.tree()["a.md"], "newer");
  eq(phone.recovery, [{ path: "a.md", data: "older" }]);
  phone.put("a.md", "older 2"); pc.put("a.md", "newer 2");
  await pc.sync(); await phone.sync();
  assert.equal(phone.tree()["a.md"], "newer 2");
  assert(phone.recovery.some((r) => r.data === "older 2"));
});

test("a restored or recreated file with the same content stays", async () => {
  const { pc, phone } = await joined();
  pc.del("a.md"); await pc.sync(); await phone.sync();
  phone.put("a.md", "a1"); await phone.sync(); await pc.sync(); await phone.sync();
  assert.equal(pc.tree()["a.md"], "a1"); assert.equal(phone.tree()["a.md"], "a1");
});

test("merge does not resurrect files that were deleted elsewhere", async () => {
  const { pc, phone } = await joined();
  pc.del("a.md"); await pc.sync();
  phone.put("mine.md", "mine");
  await phone.sync("merge"); await pc.sync();
  assert(!("a.md" in phone.tree()) && !("a.md" in pc.tree()));
  assert.equal(pc.tree()["mine.md"], "mine");
});

test("many deletions are held until approved, other changes still sync", async () => {
  const { pc, phone, fake, root } = await joined();
  for (let i = 0; i < 30; i++) pc.put(`n${i}.md`, `n${i}`);
  await pc.sync(); await phone.sync();
  phone.opt.maxDeletes = 10;
  for (let i = 0; i < 12; i++) phone.del(`n${i}.md`);
  phone.put("a.md", "a2");
  const r = await phone.sync();
  assert.equal(r.held.length, 12);
  assert.equal(Object.keys(fake.tree(root)).length, 33);
  assert.equal(fake.tree(root)["a.md"], "a2");
  const r2 = await phone.sync("normal", new Set(r.held.map(actionKey)));
  assert.equal(r2.held.length, 0);
  assert.equal(Object.keys(fake.tree(root)).length, 21);
  pc.opt.maxDeletes = 10; // already approved once: the other device follows, with recovery copies
  assert.equal((await pc.sync()).held.length, 0);
  assert.equal(pc.recovery.length, 12);
  eq(pc.tree(), phone.tree());
});

test("moving a big folder is not treated as mass deletion", async () => {
  const { pc, phone } = await joined();
  for (let i = 0; i < 30; i++) pc.put(`f/${i}.md`, `n${i}`);
  await pc.sync(); await phone.sync();
  pc.opt.maxDeletes = phone.opt.maxDeletes = 5;
  for (let i = 0; i < 30; i++) { pc.del(`f/${i}.md`); pc.put(`g/${i}.md`, `n${i}`); }
  assert.equal((await pc.sync()).held.length, 0);
  assert.equal((await phone.sync()).held.length, 0);
  eq(phone.tree(), pc.tree());
});

test("a vault that fails to load deletes nothing", async () => {
  const { pc, phone, fake, root } = await joined();
  for (let i = 0; i < 6; i++) pc.put(`n${i}.md`, `n${i}`);
  await pc.sync(); await phone.sync();
  phone.opt.maxDeletes = 25;
  phone.files.clear();
  const r = await phone.sync();
  assert.equal(r.held.length, 9);
  assert.equal(Object.keys(fake.tree(root)).length, 9);
});

test("missing Drive folder, partial list and outages change nothing", async () => {
  const { pc, fake, root } = await joined();
  const before = pc.tree();
  fake.files.get(root)!.explicitlyTrashed = true;
  await assert.rejects(pc.sync(), FatalError);
  fake.files.get(root)!.explicitlyTrashed = false;
  fake.incomplete = true; await assert.rejects(pc.sync(), FatalError); fake.incomplete = false;
  fake.failNext = 100; await assert.rejects(pc.sync(), FatalError); fake.failNext = 0;
  eq(pc.tree(), before);
  fake.failNext = 2; await pc.sync(); // short hiccup is retried
});

test("listing lag never deletes or duplicates", async () => {
  const { pc, fake, root } = await joined();
  for (const f of fake.files.values()) if (f.id !== root) fake.lag.add(f.id);
  const before = pc.tree();
  await pc.sync(); eq(pc.tree(), before);
  pc.put("a.md", "a2"); await pc.sync();
  fake.lag.clear(); await pc.sync();
  assert.equal(pc.tree()["a.md"], "a2"); eq(fake.tree(root), pc.tree());
  assert.equal([...fake.files.values()].filter((f) => f.name === "a.md").length, 1);
});

test("same new file on both devices at once: one survives, the other is recoverable", async () => {
  const { pc, phone, fake, root } = await joined();
  pc.put("n.md", "from pc"); phone.put("n.md", "from phone");
  const [p1, p2] = [await pc.plan(), await phone.plan()];
  const { runPlan } = await import("../src/engine.ts");
  await runPlan(pc, pc.drive, pc.base, p1, pc.opt); await runPlan(phone, phone.drive, phone.base, p2, phone.opt);
  await pc.sync(); await phone.sync(); await pc.sync();
  assert.equal(pc.tree()["n.md"], "from phone"); assert.equal(phone.tree()["n.md"], "from phone");
  assert([...pc.recovery, ...phone.recovery].some((r) => r.data === "from pc"));
  assert.equal([...fake.files.values()].filter((f) => f.name === "n.md" && !fake.trashed(f)).length, 1);
  eq(fake.tree(root), pc.tree());
});

test("typing during a sync is never overwritten", async () => {
  const { pc, phone, fake } = await joined();
  pc.put("a.md", "from pc"); await pc.sync();
  fake.before = (r) => { if (r.url.includes("alt=media")) { fake.before = undefined; phone.put("a.md", "typing now"); } };
  const r = await phone.sync();
  assert.equal(r.problems.length, 1);
  assert.equal(phone.tree()["a.md"], "typing now");
  await phone.sync(); await pc.sync();
  assert.equal(pc.tree()["a.md"], "typing now");
  assert(phone.recovery.some((x) => x.data === "from pc"));
});

test("unreadable files are left alone", async () => {
  const { pc, phone } = await joined();
  pc.put("a.md", "a2"); await pc.sync();
  phone.files.get("a.md")!.mtime++; phone.unreadable.add("a.md");
  const r = await phone.sync(); assert.equal(r.done.length, 0);
  assert.equal(phone.tree()["a.md"], "a1");
});

test("NFD names on one device match NFC names on the other", async () => {
  const { pc, phone } = await setup();
  pc.put("città.md".normalize("NFC"), "t"); phone.put("città.md".normalize("NFD"), "t");
  await pc.sync("match-device"); const r = await phone.sync("match-drive");
  assert.equal(r.done.length, 0);
  pc.put("città.md".normalize("NFC"), "t2"); await pc.sync(); await phone.sync();
  eq(phone.tree(), { ["città.md".normalize("NFD")]: "t2" });
});

test("large files use a resumable upload; empty files work", async () => {
  const { pc, phone } = await joined();
  pc.put("big.bin", "x".repeat(5 * 1024 * 1024)); pc.put("empty.md", "");
  eq((await pc.sync()).problems, []); eq((await phone.sync()).problems, []);
  eq(phone.tree(), pc.tree());
});

test("tidy removes only empty Drive folders", async () => {
  const { pc, fake, root } = await joined();
  pc.del("dir/sub/ü — c.md"); await pc.sync();
  assert.equal(await pc.drive.tidyEmptyFolders(), 1);
  eq(fake.tree(root), pc.tree());
});

test("an existing Drive folder is reused", async () => {
  const { fake, root } = await setup();
  const d = new Drive(fake.http, { clientId: "c", clientSecret: "s", refreshToken: "r" });
  eq(await d.findOrCreateRoot("Vault"), { id: root, created: false });
});
