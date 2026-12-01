// Runs the istack CLI (TypeScript source, under vite-node) as its own process, like bin/istack.ts.
// The arguments come from ISTACK_TEST_ARGV (JSON), because vite-node drops every "--".
import { runCli } from "../../../src/cli.js";

const args = JSON.parse(process.env.ISTACK_TEST_ARGV ?? "[]") as string[];
process.exitCode = await runCli(args, {
  cwd: process.cwd(),
  out: console.log,
  err: console.error,
});
