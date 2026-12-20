import { cpSync, existsSync, mkdirSync, copyFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pub = resolve(root, "public");
mkdirSync(resolve(pub, "pdfjs"), { recursive: true });

const pdfRoot = resolve(root, "node_modules/pdfjs-dist");
for (const dir of ["cmaps", "standard_fonts", "wasm"]) {
  const src = resolve(pdfRoot, dir);
  if (existsSync(src)) cpSync(src, resolve(pub, "pdfjs", dir), { recursive: true });
}
const cfg = resolve(root, "default-config.json");
if (existsSync(cfg)) copyFileSync(cfg, resolve(pub, "default-config.json"));
console.log("assets copied");
