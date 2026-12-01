// A tiny demo server for `istack serve` tests. It answers 200 on $PORT and starts one
// grandchild that outlives it unless its whole process group is stopped. The grandchild's pid is
// written to $FIXTURE_CHILD_PIDFILE so a test can check it is gone. With FIXTURE_CHILD_IGNORES_TERM=1
// the grandchild ignores SIGTERM, so only a KILL stops it. FIXTURE_LEADER_IGNORES_TERM=1 makes this
// server itself ignore SIGTERM. FIXTURE_BIND picks the address to listen on (default: all);
// FIXTURE_IPV6_ONLY=1 makes a "::" bind IPv6-only.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";

const ignoreTerm = process.env.FIXTURE_CHILD_IGNORES_TERM === "1";
const childCode = ignoreTerm
  ? "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"
  : "setInterval(() => {}, 1000);";
const child = spawn(process.execPath, ["-e", childCode], { stdio: "ignore" });
if (process.env.FIXTURE_CHILD_PIDFILE) {
  writeFileSync(process.env.FIXTURE_CHILD_PIDFILE, String(child.pid));
}

const server = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("fixture ok\n");
});
if (process.env.FIXTURE_LEADER_IGNORES_TERM === "1") process.on("SIGTERM", () => {});
const listenAt = {
  port: Number(process.env.PORT),
  host: process.env.FIXTURE_BIND || undefined,
  ipv6Only: process.env.FIXTURE_IPV6_ONLY === "1",
};
server.listen(listenAt, () => {
  console.log(`fixture listening on ${process.env.PORT}, grandchild ${child.pid}`);
});
