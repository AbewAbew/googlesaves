import { test } from "node:test";
import assert from "node:assert/strict";
import { Device, setup } from "./fake.ts";

const eq: (a: unknown, b: unknown, m?: string) => void = assert.deepEqual;

export function randomUse(first: number, last: number) {
  test(`random use on three devices: they agree, and no unsynced edit is lost (seeds ${first}-${last})`, async () => {
    for (let seed = first; seed <= last; seed++) {
      let x = seed * 7919;
      const rnd = (n: number) => { x = (x * 1103515245 + 12345) & 0x7fffffff; return (x >> 8) % n; };
      const { fake, root, pc, phone } = await setup();
      const devs = [pc, phone, new Device(fake, root)];
      devs[1]!.ignoresMtime = true;
      const paths = ["a.md", "b.md", "d/a.md", "d/e/f.md", "g/h.md"];
      const written = new Set<string>(); // content no sync has carried yet, and that no user removed
      let n = 0;
      const edit = (d: Device) => {
        const p = paths[rnd(paths.length)]!;
        const old = d.files.get(p)?.data;
        if (rnd(3) === 0) d.del(p); else { const c = `s${seed}-${n++}`; d.put(p, c); written.add(c); }
        if (old) written.delete(old); // this user saw it and changed or removed it
      };
      for (const d of devs) await d.sync("merge");
      for (let i = 0; i < 40; i++) {
        const d = devs[rnd(3)]!;
        if (rnd(2)) edit(d);
        else {
          // Other devices edit and sync in the middle of this one's sync.
          let calls = 0; const at = rnd(12); const other = devs[rnd(3)]!; const both = rnd(2);
          fake.before = async () => { if (calls++ === at) { fake.before = undefined; edit(other); if (both && other !== d) await other.sync(); } };
          await d.sync(); fake.before = undefined;
        }
      }
      for (let i = 0; i < 4; i++) for (const d of devs) await d.sync();
      eq(devs[0]!.tree(), devs[1]!.tree(), `seed ${seed}`); eq(devs[0]!.tree(), devs[2]!.tree(), `seed ${seed}`);
      eq(fake.tree(root), devs[0]!.tree(), `seed ${seed}`);
      const kept = new Set([...Object.values(devs[0]!.tree()), ...devs.flatMap((d) => d.recovery.map((r) => r.data))]);
      for (const c of written) assert(kept.has(c), `seed ${seed}: lost ${c}`);
    }
  });
}
