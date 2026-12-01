// On SIGTERM this server hands its port to a new process in the SAME process group (an heir it
// spawns without detaching), then exits. The heir never received the TERM. A stop that tracks
// the group continuously must still stop the heir. The heir's pid goes to $FIXTURE_HEIR_PIDFILE.
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

const heir = process.argv[2] === "heir";
const server = createServer((_req, res) => res.end(heir ? "heir\n" : "leader\n"));
server.listen(Number(process.env.PORT), () => {
  if (heir) writeFileSync(process.env.FIXTURE_HEIR_PIDFILE, String(process.pid));
});
if (heir) setTimeout(() => process.exit(0), 30_000);
else {
  process.on("SIGTERM", () => {
    server.close(() => {
      spawn(process.execPath, [process.argv[1], "heir"], { stdio: "ignore" }).unref();
      const wait = setInterval(() => {
        if (existsSync(process.env.FIXTURE_HEIR_PIDFILE)) {
          clearInterval(wait);
          process.exit(0);
        }
      }, 10);
    });
    server.closeAllConnections();
  });
}
