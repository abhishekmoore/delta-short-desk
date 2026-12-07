import { copyFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const from = join(root, "node_modules/@electric-sql/pglite/dist");
const destinations = [
  join(root, ".vercel/output/functions/__server.func/_libs"),
  join(root, ".output/server/_libs"),
];
const present = destinations.filter((dir) => existsSync(dir));

if (present.length === 0) {
  console.log("[pglite] server bundle directory missing, skip");
  process.exit(0);
}

for (const to of present) {
  for (const name of ["pglite.data", "pglite.wasm", "initdb.wasm"]) {
    copyFileSync(join(from, name), join(to, name));
  }
  console.log(`[pglite] copied data and wasm to ${to}`);
}
