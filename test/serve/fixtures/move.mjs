// GET /move makes this server hand its port to a DETACHED heir (its own session, outside the
// started group). The heir's pid goes to $FIXTURE_HEIR_PIDFILE. The leader stays alive.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";

const heir = process.argv[2] === "heir";
const server = createServer((req, res) => {
  if (!heir && req.url === "/move") {
    res.setHeader("connection", "close");
    res.end("moving\n", () => {
      server.close(() => {
        spawn(process.execPath, [process.argv[1], "heir"], {
          detached: true,
          stdio: "ignore",
        }).unref();
      });
      server.closeAllConnections();
    });
  } else res.end(heir ? "heir\n" : "leader\n");
});
server.listen(Number(process.env.PORT), () => {
  if (heir) writeFileSync(process.env.FIXTURE_HEIR_PIDFILE, String(process.pid));
});
setTimeout(() => process.exit(0), 30_000);
