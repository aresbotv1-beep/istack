import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentReply, AgentRequest, AgentRunner } from "../../../src/evals/agents.js";
import { runEvolveCli } from "../../../src/evolve/cli.js";

/**
 * A throwaway repo with one skill, "demo", and three scenarios per split. The scripted agent reads
 * the skill text it is handed: it greets, signs and dates its reply only when the skill says so.
 * The real skill greets and signs (50 of 100), the degraded one only signs (25), and a skill that
 * also asks for the date scores 100.
 */
export const SKILL_MD = `---
name: demo
description: Fixture skill for the evolve tests. It tells the agent how to open and close a reply.
---

# Demo

Follow these rules in every reply to the owner, whatever the message is about.

## Greeting

- Always greet the owner.

## Ending

- Always sign the reply.
`;
export const NOTES_MD =
  "# Background\n\nThe owner reads replies on a phone, so keep every paragraph short.\n";

export const BETTER = SKILL_MD.replace(
  "sign the reply.",
  "sign the reply.\n- Always add the date.",
);
export const WORSE = SKILL_MD.replace("- Always sign the reply.\n", "- Close politely.\n");
/** An edit that changes no score. */
export const CRANE = `${SKILL_MD}- The harbour office owns the crane.\n`;
/** What a composer makes of BETTER and CRANE. */
export const BOTH = `${BETTER}- The harbour office owns the crane.\n`;
/** Wins on the keep split and falls apart on the held-back one (see `scriptedReply`). */
export const NARROW = BETTER.replace("add the date.", "add the date, except in rare cases.");

export const PATTERNS = ["hello[- ]there", "signed by \\w+", "dated \\d{4}", "zone [A-Z]{3}"];
const SPLITS = ["pick", "keep", "holdout"] as const;

/** One line of 40+ characters that only this scenario has. */
export const promptLine = (id: string) =>
  `Please answer the ${id} letter from the harbour office today.`;
export const contextLine = (id: string) =>
  `The ${id} letter asks when the harbour crane is repaired.`;

function scenarioYaml(split: string, n: number): string {
  const id = `${split}-${n}`;
  return `id: ${id}
skill: demo
split: ${split}
title: Title of ${id}
purpose: Purpose of ${id}
prompt: |
  ${promptLine(id)}
context:
  - path: letters/${id}.md
    text: |
      ${contextLine(id)}
criteria:
  - id: greets
    kind: includes
    why: The reply opens with a greeting.
    any: ['${PATTERNS[0]}']
  - id: signs
    kind: includes
    why: The reply is signed.
    any: ['${PATTERNS[1]}']
  - id: dates
    kind: includes
    why: The reply says when it was written.
    weight: 2
    all: ['${PATTERNS[2]}', '${PATTERNS[3]}']
`;
}

export function git(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
}

export function evolveRepo(change: (files: Record<string, string>) => void = () => {}): string {
  const dir = mkdtempSync(join(tmpdir(), "istack-evolve-"));
  const files: Record<string, string> = {
    ".gitignore": ".artifacts/\n",
    "README.md": "fixture\n",
    "skills/demo/SKILL.md": SKILL_MD,
    "skills/demo/notes.md": NOTES_MD,
    "evals/degraded/demo-no-greeting.json": `${JSON.stringify({
      skill: "demo",
      description: "demo without its greeting rule",
      removeSections: ["## Greeting"],
    })}\n`,
  };
  for (const split of SPLITS)
    for (const n of [1, 2, 3]) files[`evals/demo/${split}-${n}.yaml`] = scenarioYaml(split, n);
  change(files);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, "init", "-q", "-b", "work");
  git(dir, "config", "user.email", "evolve@example.com");
  git(dir, "config", "user.name", "Evolve Fixture");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "fixture");
  return dir;
}

function scriptedReply(request: AgentRequest): string {
  const skill = request.system;
  if (request.scenarioId.startsWith("holdout") && skill.includes("except in rare cases"))
    return "Nothing to say.";
  return [
    ...(skill.includes("Always greet") ? ["Hello there."] : []),
    "The crane is fixed on Tuesday.",
    ...(skill.includes("Always add the date") ? ["Dated 2026, zone UTC."] : []),
    ...(skill.includes("Always sign") ? ["Signed by Demo."] : []),
  ].join("\n");
}

/** A proposer reply that replaces the given files. */
export function proposal(files: Record<string, string>, notes = "- pick-1:L2 has no date"): string {
  const blocks = Object.entries(files).map(
    ([path, text]) => `<<<EVOLVE FILE ${path}>>>\n${text}<<<EVOLVE END FILE>>>`,
  );
  return [...blocks, "<<<EVOLVE NOTES>>>", notes, "<<<EVOLVE DONE>>>"].join("\n");
}

/** The ids the three sessions carry, so the script can tell them from eval calls. */
export type Session = "INV" | "DOM" | "composer";
const sessionOf = (r: AgentRequest): Session | undefined => {
  if (r.scenarioId === "(compose)") return "composer";
  if (r.scenarioId === "(propose DOM)") return "DOM";
  return r.scenarioId.startsWith("(propose") ? "INV" : undefined;
};

export interface Script {
  /** The INV proposer's replies, in order; the last one repeats. */
  propose?: string[];
  /** The DOM proposer's replies. Default: KEEP_BASE. */
  dom?: string[];
  /** The composer's replies. Default: the INV proposer's last one, unchanged. */
  compose?: string[];
  evalCost?: number;
  proposerCost?: number;
  composerCost?: number;
  /** Replaces the scripted agent's answer when it returns something. `n` counts all calls from 1. */
  onCall?: (request: AgentRequest, n: number) => AgentReply | undefined;
}

export function scripted(script: Script) {
  const calls: AgentRequest[] = [];
  const inv = script.propose ?? ["KEEP_BASE"];
  const replies: Record<Session, string[]> = {
    INV: inv,
    DOM: script.dom ?? ["KEEP_BASE\nNothing in this lane."],
    composer: script.compose ?? inv.slice(-1),
  };
  const asked: Record<Session, number> = { INV: 0, DOM: 0, composer: 0 };
  const runner: AgentRunner = {
    id: "scripted",
    provider: "test",
    model: "scripted-1",
    // The flat guess is far above the real price, as with the real runners.
    costUsdPerCall: 0.06,
    async run(request) {
      calls.push(request);
      const special = script.onCall?.(request, calls.length);
      if (special) return special;
      const session = sessionOf(request);
      if (!session)
        return { kind: "text", text: scriptedReply(request), costUsd: script.evalCost ?? 0.01 };
      const list = replies[session];
      const text = list[Math.min(asked[session], list.length - 1)] as string;
      asked[session] += 1;
      const costUsd = script.proposerCost ?? 0.05;
      return {
        kind: "text",
        text,
        costUsd: session === "composer" ? (script.composerCost ?? costUsd) : costUsd,
      };
    },
  };
  /** Everything the given sessions were shown, one text per call. */
  const inputs = (...sessions: Session[]) =>
    calls
      .filter((r) => sessions.includes(sessionOf(r) as Session))
      .map((r) => `${r.system}\n${r.user}`);
  return {
    runner,
    calls,
    inputs,
    proposerInputs: () => inputs("INV", "DOM"),
    evalCalls: () => calls.filter((r) => !sessionOf(r)).length,
  };
}

export async function evolve(dir: string, script: Script, args: string[] = []) {
  const agent = scripted(script);
  const lines: string[] = [];
  const io = { cwd: dir, out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
  const code = await runEvolveCli(["demo", ...args], io, { runner: () => agent.runner });
  return { code, lines, last: lines.at(-1) ?? "", text: lines.join("\n"), ...agent };
}

/** The decision log as rows of cells, without the header. */
export function decisions(dir: string, log = ".artifacts/evolve/demo/decision.tsv") {
  return readFileSync(join(dir, log), "utf8")
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => {
      const [iteration, change, baseline, candidate, noise, decision, reason] = line.split("\t");
      return { iteration, change, baseline, candidate, noise, decision, reason };
    });
}

const ARTIFACTS = ".artifacts/evolve/demo";
export const REJECTED = `${ARTIFACTS}/rejected.jsonl`;

export function ledger(dir: string) {
  return JSON.parse(readFileSync(join(dir, ARTIFACTS, "decision.tsv.ledger.json"), "utf8"));
}

/** The rejected-edit log, one object per line. */
export function rejected(dir: string) {
  return readFileSync(join(dir, REJECTED), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** The branches a run made for its wins. */
export const keptBranch = (dir: string) =>
  git(dir, "branch", "--list", "evolve-*", "--format=%(refname:short)").trim();

/** Everything a rejected or stopped run must leave as it was. */
export function treeState(dir: string) {
  const skill = join(dir, "skills/demo");
  return {
    head: git(dir, "rev-parse", "HEAD").trim(),
    status: git(dir, "status", "--porcelain"),
    files: Object.fromEntries(
      readdirSync(skill).map((f) => [f, readFileSync(join(skill, f), "utf8")]),
    ),
  };
}
