// Preloaded into an `istack serve` CLI run (node --require) to inject one fault, chosen by
// ISTACK_TEST_FAULT. Only touches the registry files and the `ps -A` table read.
const fs = require("node:fs");
const cp = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");

const fault = process.env.ISTACK_TEST_FAULT;
const fail = (code, where) => Object.assign(new Error(`${code} (injected at ${where})`), { code });
const rename = fs.renameSync;
const rm = fs.rmSync;
const run = cp.spawnSync;
const isRegistry = (p) => String(p).endsWith("/machine/servers.json");
const isTemp = (p) => /\/machine\/servers\.json\..*\.tmp$/.test(String(p));

fs.renameSync = (from, to) => {
  if ((fault === "rollback-unconfirmed" || fault === "temp-cleanup") && isRegistry(to)) {
    throw fail("EROFS", "registry rename");
  }
  return rename(from, to);
};
fs.rmSync = (path, ...rest) => {
  if (fault === "temp-cleanup" && isTemp(path)) throw fail("EROFS", "temp cleanup");
  return rm(path, ...rest);
};
cp.spawnSync = (cmd, args, opts) => {
  if (fault === "rollback-unconfirmed" && cmd === "ps" && args.includes("-A")) {
    return { status: 1, stdout: "", stderr: "" };
  }
  return run(cmd, args, opts);
};
syncBuiltinESMExports();
