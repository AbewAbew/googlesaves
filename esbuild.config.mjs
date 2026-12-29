import esbuild from "esbuild";
import { builtinModules } from "node:module";
await esbuild.build({
  entryPoints: ["src/main.ts"], bundle: true, format: "cjs", target: "es2020",
  external: ["obsidian", "electron", ...builtinModules],
  outfile: "main.js", logLevel: "info", minify: false,
});
