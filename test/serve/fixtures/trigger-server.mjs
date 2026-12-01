// A listener driven by files, for the commit-race tests. FIXTURE_ACTION:
// - "bind-on-trigger": wait for $FIXTURE_TRIGGER, then listen on 127.0.0.1:$PORT and write
//   $FIXTURE_READY (its pid).
// - "close-on-trigger": listen on $PORT now, write $FIXTURE_READY, then close the listener when
//   $FIXTURE_TRIGGER appears and write "$FIXTURE_TRIGGER.done" (it keeps running, not listening).
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

const { PORT, FIXTURE_ACTION, FIXTURE_TRIGGER, FIXTURE_READY } = process.env;
setTimeout(() => process.exit(0), 30_000);
const triggered = () =>
  new Promise((resolve) => {
    const t = setInterval(() => {
      if (existsSync(FIXTURE_TRIGGER)) {
        clearInterval(t);
        resolve();
      }
    }, 5);
  });
if (FIXTURE_ACTION === "bind-on-trigger") await triggered();
const server = createServer((_q, r) => r.end("trigger\n"));
server.listen(Number(PORT), "127.0.0.1", async () => {
  if (FIXTURE_READY) writeFileSync(FIXTURE_READY, String(process.pid));
  if (FIXTURE_ACTION === "close-on-trigger") {
    await triggered();
    server.close(() => writeFileSync(`${FIXTURE_TRIGGER}.done`, "closed"));
    server.closeAllConnections();
  }
});
