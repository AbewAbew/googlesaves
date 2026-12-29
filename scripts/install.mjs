// Copy the built plugin into a vault: OBSIDIAN_VAULT=/path/to/vault npm run install-vault
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const vault = process.env.OBSIDIAN_VAULT || process.argv[2];
if (!vault || !existsSync(join(vault, ".obsidian"))) {
  console.error("Set OBSIDIAN_VAULT to a folder that contains .obsidian");
  process.exit(1);
}
const target = join(vault, ".obsidian", "plugins", "vault-drive-sync");
mkdirSync(target, { recursive: true });
for (const f of ["main.js", "manifest.json", "styles.css"]) copyFileSync(f, join(target, f));
console.log(`Installed to ${target}`);
