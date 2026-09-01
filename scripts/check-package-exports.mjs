import { access, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const PACKAGES = "packages";

function targetsOf(node, into) {
  if (typeof node === "string") {
    if (node.startsWith("./")) into.push(node);
    return into;
  }
  if (node !== null && typeof node === "object") {
    for (const value of Object.values(node)) targetsOf(value, into);
  }
  return into;
}

const entries = await readdir(PACKAGES, { withFileTypes: true });
const missing = [];
let checked = 0;

for (const entry of entries) {
  if (!entry.isDirectory()) continue;
  const dir = join(PACKAGES, entry.name);
  const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  const targets = new Set([
    ...targetsOf(manifest.exports ?? {}, []),
    ...targetsOf(manifest.bin ?? {}, []),
    ...targetsOf(manifest.main ?? {}, []),
    ...targetsOf(manifest.types ?? {}, []),
  ]);
  for (const target of targets) {
    checked += 1;
    const file = join(dir, target);
    try {
      await access(file);
    } catch {
      missing.push(`${manifest.name}: ${target}`);
    }
  }
}

if (missing.length > 0) {
  for (const line of missing) console.error(`missing target  ${line}`);
  console.error(`${missing.length} of ${checked} declared targets do not exist`);
  process.exit(1);
}

console.log(`checked ${checked} declared targets across ${entries.length} packages`);
