import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  type AgentReply,
  type AgentRunner,
  DEFAULT_AGENT_PRICES_USD,
  type SpawnExec,
  spawnExec,
} from "./agents.js";
import { assertTriggerSkill } from "./skill.js";

export { TRIGGER_SET } from "./skill.js";

/**
 * Trigger evals (research 2026-11-16, roadmap 1.1): does a plain request make the harness load the
 * right istack skill? The runner installs the descriptions under test as a plugin, sends the request to
 * a real `claude -p` in a throwaway git repo, and reads the first selection from the harness's own
 * stream. Its reply is one line, `FIRED: <skill>`, scored by the `fires` criterion.
 */

const PLUGIN = "istack";
const FIVE_MINUTES = 5 * 60 * 1000;

const streamRecord = z.looseObject({
  type: z.string(),
  subtype: z.string().optional(),
  model: z.string().optional(),
  total_cost_usd: z.number().nonnegative().optional(),
  is_error: z.boolean().optional(),
  result: z.string().optional(),
  skills: z.array(z.string()).optional(),
});
const assistantMessage = z.looseObject({
  content: z.array(
    z.discriminatedUnion("type", [
      z.looseObject({ type: z.literal("text"), text: z.string() }),
      z.looseObject({ type: z.literal("thinking"), thinking: z.string() }),
      z.looseObject({ type: z.literal("redacted_thinking"), data: z.string() }),
      z.looseObject({
        type: z.literal("tool_use"),
        name: z.string().min(1),
        input: z.record(z.string(), z.unknown()),
      }),
    ]),
  ),
});

/**
 * The first Skill or plugin SKILL.md Read request (even if refused) in stream-json output, as
 * `FIRED: <skill>`: the bare name for an istack skill, `other:<name>` for any other, `none` when the
 * run finished without one. A run with no result line (cut off, crashed, garbled) is an error.
 */
export function parseTriggerStream(
  r: { code: number; stdout: string; stderr: string },
  pluginDirs: readonly string[] = [],
  expectedSkills: readonly string[] = [],
): AgentReply {
  let fired: string | undefined;
  let cost: number | undefined;
  let model: string | undefined;
  let catalog: Set<string> | undefined;
  let sawAssistant = false;
  let finished = false;
  let lines = 0;
  for (const raw of r.stdout.split("\n")) {
    if (!raw.trim()) continue;
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      // A garbled record may be the decisive one; "nothing fired" would be a guess (attack S4).
      return { kind: "error", message: `unreadable stream line: ${raw.slice(0, 80)}` };
    }
    const record = streamRecord.safeParse(decoded);
    if (!record.success) {
      return { kind: "error", message: "unexpected stream record shape" };
    }
    const o = record.data;
    lines += 1;
    if (finished)
      return { kind: "error", message: "unexpected record after terminal result", costUsd: cost };
    if (o.type === "system" && o.subtype === "init") {
      if (catalog) return { kind: "error", message: "duplicate Claude initialization" };
      catalog = new Set(o.skills);
      model = o.model;
    }
    if (o.type === "assistant") {
      if (!catalog)
        return { kind: "error", message: "assistant record before Claude initialization" };
      sawAssistant = true;
      const message = assistantMessage.safeParse(o.message);
      if (!message.success) return { kind: "error", message: "unexpected assistant content" };
      for (const c of message.data.content) {
        if (c.type === "tool_use" && c.name === "Skill" && fired === undefined) {
          const name = c.input?.skill;
          // One line out, so a name can never smuggle in a second line (attack S6).
          if (
            typeof name !== "string" ||
            !/^[A-Za-z0-9:_-]+$/.test(name) ||
            name === `${PLUGIN}:none`
          ) {
            return { kind: "error", message: `unexpected skill name: ${JSON.stringify(name)}` };
          }
          fired = nameOf(name);
        }
        // Opening a skill's own SKILL.md in the installed plugin is choosing it too.
        if (c.type === "tool_use" && c.name === "Read" && fired === undefined) {
          const path = c.input?.file_path;
          if (typeof path !== "string") {
            return { kind: "error", message: "unexpected skill file path" };
          }
          const dir = pluginDirs.find((d) => path.startsWith(`${d}/skills/`));
          const m = dir
            ? path.slice(dir.length).match(/^\/skills\/([a-z0-9-]+)\/SKILL\.md$/)
            : null;
          if (m) {
            if (m[1] === "none")
              return { kind: "error", message: "none is reserved for no selection" };
            fired = m[1] as string;
          }
        }
      }
    }
    // A run that used up its turns still finished: what fired by then is the answer.
    if (o.type === "result") {
      if (typeof o.total_cost_usd === "number") cost = o.total_cost_usd;
      const success = o.subtype === "success" && o.is_error !== true && r.code === 0;
      const exhausted = o.subtype === "error_max_turns" && (r.code === 0 || r.code === 1);
      if (!success && !exhausted) {
        return {
          kind: "error",
          message: `claude ${String(o.subtype)} (exit ${r.code}): ${String(o.result ?? r.stderr).slice(0, 300)}`,
          ...(cost === undefined ? {} : { costUsd: cost }),
        };
      }
      const registeredSkills = catalog;
      if (!registeredSkills || !sawAssistant) {
        return {
          kind: "error",
          message: "Claude stream is missing initialization or an assistant message",
          costUsd: cost,
        };
      }
      const missing = expectedSkills.filter((name) => !registeredSkills.has(name));
      if (missing.length > 0) {
        return {
          kind: "error",
          message: `Claude did not register: ${missing.join(", ")}`,
          costUsd: cost,
        };
      }
      finished = true;
    }
  }
  const costed = cost === undefined ? {} : { costUsd: cost };
  if (!finished) {
    const why =
      r.code !== 0
        ? `claude exited ${r.code}: ${r.stderr.trim().slice(0, 300)}`
        : lines === 0
          ? "no stream-json output"
          : "the run ended without a result line";
    return { kind: "error", message: why, ...costed };
  }
  return {
    kind: "text",
    text: `FIRED: ${fired ?? "none"}`,
    ...costed,
    ...(model ? { model } : {}),
  };
}

/** Only a name under the plugin's own namespace counts as istack's (attack S5). */
function nameOf(skill: string): string {
  return skill.startsWith(`${PLUGIN}:`) ? skill.slice(PLUGIN.length + 1) : `other:${skill}`;
}

/**
 * Git with none of the caller's configuration: no GIT_* variables, no global or system config, no
 * hooks, no templates. Building the fixture must not run anything from outside it (attack S1).
 */
function isolatedGit(cwd: string): (...args: string[]) => void {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = devNull;
  env.GIT_TERMINAL_PROMPT = "0";
  const base = [
    "-c",
    `core.hooksPath=${devNull}`,
    "-c",
    "user.name=eval",
    "-c",
    "user.email=eval@example.invalid",
    "-c",
    "commit.gpgsign=false",
  ];
  return (...args) => {
    execFileSync("git", [...base, ...args], { cwd, env, stdio: "ignore" });
  };
}

/** Fills `repo` with an istack.yaml on a feature branch one commit ahead of main. */
function fillFixtureRepo(repo: string): void {
  writeFileSync(join(repo, "README.md"), "# tally\n\nA small job runner.\n");
  writeFileSync(
    join(repo, "istack.yaml"),
    "version: 1\nowner: eval-owner\nprofile: team\nchecks:\n  - { name: test, run: npm test }\n",
  );
  const git = isolatedGit(repo);
  git("init", "-q", "--template=", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "initial");
  // A feature branch one commit ahead, so a request about the branch or its PR fits the repo.
  git("checkout", "-qb", "feature/status-json");
  writeFileSync(join(repo, "status.js"), "export const status = () => ({ jobs: 0 });\n");
  git("add", ".");
  git("commit", "-qm", "Add status --json");
}

/** Fills `dir` as a plugin: a manifest plus `skills/<name>/SKILL.md`. */
function fillPluginDir(dir: string, files: readonly { path: string; text: string }[]): string[] {
  if (files.length === 0) throw new Error("no skills available for trigger eval");
  const skills = files.map((file) => `${PLUGIN}:${assertTriggerSkill(file)}`);
  mkdirSync(join(dir, ".claude-plugin"));
  writeFileSync(
    join(dir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: PLUGIN, version: "0.0.0-eval", description: "skills under evaluation" }),
  );
  for (const f of files) {
    const path = join(dir, "skills", f.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, f.text);
  }
  return skills;
}

export function triggerRunner(input: {
  model?: string;
  exec?: SpawnExec;
  price?: number;
}): AgentRunner {
  const exec = input.exec ?? spawnExec;
  return {
    id: "claude -p (trigger)",
    provider: "anthropic",
    model: input.model,
    costUsdPerCall: input.price ?? DEFAULT_AGENT_PRICES_USD.anthropic ?? 0.06,
    async run(request) {
      if (!request.files || request.prompt === undefined) {
        return { kind: "error", message: "trigger runner needs the skill files and the prompt" };
      }
      let plugin: string | undefined;
      let repo: string | undefined;
      try {
        // Guard allocation too: the second mkdir can fail after the first one succeeded.
        plugin = mkdtempSync(join(tmpdir(), "ms-trigger-plugin-"));
        repo = mkdtempSync(join(tmpdir(), "ms-trigger-repo-"));
        const expectedSkills = fillPluginDir(plugin, request.files);
        fillFixtureRepo(repo);
        const args = [
          "-p",
          "--plugin-dir",
          plugin,
          // Every tool is offered, as in a real session. Only Skill is pre-approved;
          // tools that need permission are refused in print mode. Read-only tools may run.
          "--allowedTools",
          "Skill",
          "--strict-mcp-config",
          "--setting-sources",
          "project",
          "--no-session-persistence",
          "--max-turns",
          "4",
          "--output-format",
          "stream-json",
          "--verbose",
          ...(input.model ? ["--model", input.model] : []),
        ];
        const r = await exec("claude", args, {
          input: request.prompt,
          cwd: repo,
          timeoutMs: FIVE_MINUTES,
        });
        // The agent may see the temp path as given or resolved (/var vs /private/var on macOS).
        return parseTriggerStream(r, [plugin, realpathSync(plugin)], expectedSkills);
      } catch (error) {
        return { kind: "error", message: (error as Error).message };
      } finally {
        if (plugin) rmSync(plugin, { recursive: true, force: true });
        if (repo) rmSync(repo, { recursive: true, force: true });
      }
    },
  };
}
