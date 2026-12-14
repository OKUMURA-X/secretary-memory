import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const source = join(root, "dist", "src");
const skill = join(root, "skills", "secretary-memory");
const runtime = join(skill, "runtime", "src");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

rmSync(join(skill, "runtime"), { force: true, recursive: true });
mkdirSync(runtime, { recursive: true });
for (const name of readdirSync(source).filter((name) => name.endsWith(".js")).sort()) {
  copyFileSync(join(source, name), join(runtime, name));
}
writeFileSync(join(skill, "package.json"), `${JSON.stringify({
  name: "secretary-memory-skill-runtime",
  private: true,
  type: "module",
  version: manifest.version,
  engines: manifest.engines,
}, null, 2)}\n`);
