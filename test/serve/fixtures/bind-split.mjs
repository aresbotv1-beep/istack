// Listens on $PORT at $FIXTURE_BIND (a non-loopback address), then starts a DETACHED helper (its
// own session, outside the started group) that listens on the same port at 127.0.0.1. The
// helper's pid goes to $FIXTURE_HEIR_PIDFILE. Two binds, two owners: a start must refuse.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";

if (process.argv[2] === "helper") {
  createServer((_q, r) => r.end("helper\n")).listen(Number(process.env.PORT), "127.0.0.1", () =>
    writeFileSync(process.env.FIXTURE_HEIR_PIDFILE, String(process.pid)),
  );
  setTimeout(() => process.exit(0), 30_000);
} else {
  createServer((_q, r) => r.end("leader\n")).listen(
    Number(process.env.PORT),
    process.env.FIXTURE_BIND,
    () => {
      spawn(process.execPath, [process.argv[1], "helper"], {
        detached: true,
        stdio: "ignore",
      }).unref();
    },
  );
  setTimeout(() => process.exit(0), 30_000);
}
