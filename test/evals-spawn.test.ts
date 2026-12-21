import { expect, it } from "vitest";
import { spawnExec } from "../src/evals/agents.js";

it("keeps a character whose bytes arrive in two parts", async () => {
  const child = `for (const stream of [process.stdout, process.stderr]) {
    stream.write(Buffer.from([0x6e, 0x61, 0xc3]));
    setTimeout(() => stream.write(Buffer.from([0xaf, 0x76, 0x65])), 100);
  }`;
  const r = await spawnExec(process.execPath, ["-e", child], {
    input: "",
    cwd: process.cwd(),
    timeoutMs: 10_000,
  });
  expect(r).toEqual({ code: 0, stdout: "naïve", stderr: "naïve" });
});
