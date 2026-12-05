#!/usr/bin/env node
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const outDir = join(root, "plugin-dist");

rmSync(outDir, { recursive: true, force: true });
mkdirSync(join(outDir, "dist"), { recursive: true });
mkdirSync(join(outDir, "assets"), { recursive: true });

for (const file of ["plugin.json", "mcp_config.json", "README.md"]) {
  cpSync(join(root, file), join(outDir, file));
}

cpSync(join(root, "assets", "logo.png"), join(outDir, "assets", "logo.png"));
cpSync(join(root, "dist", "index.js"), join(outDir, "dist", "index.js"));
cpSync(join(root, "dist", "mcp-app.html"), join(outDir, "dist", "mcp-app.html"));

console.log(`Packaged self-contained Antigravity plugin at ${outDir}`);
