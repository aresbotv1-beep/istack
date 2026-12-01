// A launcher that forks a detached server (its own session, so outside the launcher's process
// group) and exits a little after the server answers on $PORT. The server's pid goes to
// $FIXTURE_HEIR_PIDFILE. `istack serve` cannot prove it owns that server and must not stop it.
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

if (process.argv[2] === "heir") {
  const server = createServer((_req, res) => res.end("heir\n"));
  server.listen(Number(process.env.PORT), () => {
    writeFileSync(process.env.FIXTURE_HEIR_PIDFILE, String(process.pid));
  });
  setTimeout(() => process.exit(0), 30_000);
} else {
  const heir = spawn(process.execPath, [process.argv[1], "heir"], {
    detached: true,
    stdio: "ignore",
  });
  heir.unref();
  const started = Date.now();
  const timer = setInterval(() => {
    if (existsSync(process.env.FIXTURE_HEIR_PIDFILE) || Date.now() - started > 10_000) {
      clearInterval(timer);
      setTimeout(() => process.exit(0), 1_500);
    }
  }, 20);
}
