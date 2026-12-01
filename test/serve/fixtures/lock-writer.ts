// A real registry writer for the lock tests: `vite-node lock-writer.ts <registry> <name> <holdMs>`.
// Inside the lock it touches <registry>.inside-<name>, holds the lock for holdMs, then adds a
// server named <name>.
import { writeFileSync } from "node:fs";
import { withRegistry } from "../../../src/serve/registry.js";

const [registry, name, holdMs] = process.argv.slice(2) as [string, string, string];
const sleeper = new Int32Array(new SharedArrayBuffer(4));
withRegistry(registry, (r) => {
  writeFileSync(`${registry}.inside-${name}`, "");
  Atomics.wait(sleeper, 0, 0, Number(holdMs));
  r.servers.push({ name } as never);
});
