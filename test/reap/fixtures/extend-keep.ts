// Runs `serve extend --keep` as its own process (under vite-node), so it contends for the
// registry's OS lock like a real second istack would. Writes <MARK>.start right before the
// extend and <MARK>.done (with the time it returned) right after.
import { writeFileSync } from "node:fs";
import { extendServer } from "../../../src/serve/service.js";

const home = process.env.EXT_HOME as string;
const mark = process.env.EXT_MARK as string;
writeFileSync(`${mark}.start`, String(Date.now()));
let ok = false;
try {
  ok = extendServer({ home, name: process.env.EXT_NAME as string, keep: true }).ok;
} catch {
  ok = false;
}
writeFileSync(`${mark}.done`, JSON.stringify({ ok, at: Date.now() }));
