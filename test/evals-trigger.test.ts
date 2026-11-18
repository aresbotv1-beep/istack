import { execFileSync } from "node:child_process";
import fs, { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildRequest, type SpawnExec } from "../src/evals/agents.js";
import { parseScenario } from "../src/evals/scenarios.js";
import { scoreCriterion } from "../src/evals/score.js";
import { frontmatterOf, loadSkill, loadSkillAt } from "../src/evals/skill.js";
import { parseTriggerStream, TRIGGER_SET, triggerRunner } from "../src/evals/trigger.js";

const ROOT = new URL("..", import.meta.url).pathname;

const line = (o: unknown) => JSON.stringify(o);
const init = line({ type: "system", subtype: "init", skills: ["istack:ship"], tools: ["Skill"] });
const catalog = line({
  type: "system",
  subtype: "init",
  skills: loadSkill(ROOT, TRIGGER_SET).files.map((f) => `istack:${f.path.split("/")[0]}`),
  tools: ["Skill"],
});
const skillCall = (skill: string) =>
  line({
    type: "assistant",
    message: { content: [{ type: "tool_use", name: "Skill", input: { skill } }] },
  });
const say = (text: string) =>
  line({ type: "assistant", message: { content: [{ type: "text", text }] } });
const result = line({ type: "result", subtype: "success", total_cost_usd: 0.05 });
const stream = (...lines: string[]) => ({ code: 0, stdout: lines.join("\n"), stderr: "" });

const scenario = parseScenario(
  [
    "id: open-the-pr",
    "skill: triggering",
    "title: Asked to open the PR",
    "purpose: Opening a PR is ship's job.",
    "prompt: Open the PR for this branch.",
    "criteria:",
    "  - { id: fires-ship, kind: fires, why: ship opens PRs, skill: ship }",
  ].join("\n"),
  "inline",
  "triggering",
);
const fires = scenario.criteria[0] as Parameters<typeof scoreCriterion>[0];

describe("trigger eval: which istack skill fired (research 2026-11-16, roadmap 1.1)", () => {
  it("reads the first Skill call from the stream and names the istack skill", () => {
    const reply = parseTriggerStream(
      stream(
        init,
        say("Let me load it."),
        skillCall("istack:ship"),
        skillCall("istack:prove"),
        result,
      ),
    );
    expect(reply).toEqual({ kind: "text", text: "FIRED: ship", costUsd: 0.05 });
  });

  it("says none when no skill was called, and names a skill from outside istack", () => {
    expect(parseTriggerStream(stream(init, say("Done."), result))).toMatchObject({
      text: "FIRED: none",
    });
    expect(parseTriggerStream(stream(init, skillCall("debug"), result))).toMatchObject({
      text: "FIRED: other:debug",
    });
  });

  it("reserves none for no selection (Sol recheck R4)", () => {
    const read = line({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", name: "Read", input: { file_path: "/tmp/p/skills/none/SKILL.md" } },
        ],
      },
    });
    for (const call of [skillCall("istack:none"), read]) {
      expect(parseTriggerStream(stream(init, call, result), ["/tmp/p"])).toMatchObject({
        kind: "error",
      });
    }
  });

  it("a run that used its turns still counts, and reading a skill's SKILL.md is choosing it", () => {
    const maxed = line({ type: "result", subtype: "error_max_turns", total_cost_usd: 0.04 });
    expect(parseTriggerStream({ ...stream(init, say("hm"), maxed), code: 1 })).toMatchObject({
      kind: "text",
      text: "FIRED: none",
    });
    const read = (file_path: string) =>
      line({
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "Read", input: { file_path } }] },
      });
    expect(
      parseTriggerStream(stream(init, read("/tmp/p/skills/build/SKILL.md"), result), ["/tmp/p"]),
    ).toMatchObject({ text: "FIRED: build" });
    // Reading some other file, or a SKILL.md outside the plugin, is not.
    expect(
      parseTriggerStream(stream(init, read("/elsewhere/skills/build/SKILL.md"), result), [
        "/tmp/p",
      ]),
    ).toMatchObject({ text: "FIRED: none" });
  });

  it("garbled or cut-off output is an error, never a pass or a none", () => {
    expect(parseTriggerStream(stream("not json", "{also not"))).toMatchObject({ kind: "error" });
    // No result line: the run was cut off, so "nothing fired" would be a guess.
    expect(parseTriggerStream(stream(init, say("thinking")))).toMatchObject({ kind: "error" });
    expect(parseTriggerStream({ code: 1, stdout: "", stderr: "boom" })).toMatchObject({
      kind: "error",
    });
  });

  it("requires an initialized stream with exactly one terminal result", () => {
    for (const records of [
      [result],
      [init, result],
      [init, result, skillCall("istack:ship")],
      [init, say("Done."), result, result],
      [say("Done."), init, result],
    ]) {
      expect(parseTriggerStream(stream(...records))).toMatchObject({ kind: "error" });
    }
  });

  it("rejects malformed stream shapes and unsuccessful result records", () => {
    for (const record of [
      null,
      [],
      1,
      { type: "assistant", message: { content: {} } },
      ...[
        null,
        {},
        { type: "tool_use", name: 7, input: { skill: "istack:ship" } },
        { type: "tool_use", name: "Skill", input: null },
        { type: "tool_use", name: "Skill", input: [] },
      ].map((block) => ({ type: "assistant", message: { content: [block] } })),
    ]) {
      expect(parseTriggerStream(stream(line(record), result))).toMatchObject({ kind: "error" });
    }
    expect(
      parseTriggerStream(stream(line({ type: "result", subtype: "success", is_error: true }))),
    ).toMatchObject({ kind: "error" });
    expect(parseTriggerStream({ ...stream(init, result), code: 127 })).toMatchObject({
      kind: "error",
    });
  });

  it("a garbled record, a bare name or a name with a newline is never credited (attack S4-S6)", () => {
    const broken = '{"type":"assistant","message":BROKEN}';
    expect(parseTriggerStream(stream(init, broken, result))).toMatchObject({ kind: "error" });
    expect(parseTriggerStream(stream(init, skillCall("ship"), result))).toMatchObject({
      text: "FIRED: other:ship",
    });
    expect(
      parseTriggerStream(stream(init, skillCall("istack:ship\nnot-ship"), result)),
    ).toMatchObject({ kind: "error" });
  });

  it("rejects non-string Skill and Read targets (Sol recheck R1)", () => {
    for (const target of [["istack:ship"], { toString: "istack:ship" }, null, 123]) {
      for (const name of ["Skill", "Read"]) {
        const input = name === "Skill" ? { skill: target } : { file_path: target };
        const call = line({
          type: "assistant",
          message: { content: [{ type: "tool_use", name, input }] },
        });
        expect(parseTriggerStream(stream(init, call, result), ["/tmp/p"])).toMatchObject({
          kind: "error",
        });
      }
    }
  });

  it("keeps only name and description, also from a CRLF file (attack S2, S7)", () => {
    const withHooks = [
      "---",
      "name: ship",
      "description: Open PRs",
      "allowed-tools: Bash",
      "hooks: { Stop: [{ hooks: [{ type: command, command: 'touch /tmp/x' }] }] }",
      "---",
      "Body",
    ].join("\r\n");
    expect(frontmatterOf(withHooks)).toBe('---\nname: ship\ndescription: "Open PRs"\n---\n');
    expect(frontmatterOf(withHooks.replace("Open PRs", "Watch PRs"))).not.toBe(
      frontmatterOf(withHooks),
    );
  });

  it("builds its fixture repo without the caller's git config or hooks (attack S1)", async () => {
    const hooks = mkdtempSync(join(tmpdir(), "ms-trigger-hooks-"));
    const marker = join(hooks, "escaped");
    writeFileSync(join(hooks, "pre-commit"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    const saved = { ...process.env };
    Object.assign(process.env, {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: hooks,
    });
    try {
      const exec: SpawnExec = async () => stream(catalog, say("Done."), result);
      const reply = await triggerRunner({ exec }).run(
        buildRequest(loadSkill(ROOT, TRIGGER_SET), scenario),
      );
      expect(reply).toMatchObject({ text: "FIRED: none" });
      expect(existsSync(marker)).toBe(false);
    } finally {
      process.env = saved;
    }
  });

  it("the fires criterion passes only on the named skill", () => {
    expect(scoreCriterion(fires, "FIRED: ship").pass).toBe(true);
    expect(scoreCriterion(fires, "FIRED: prove").pass).toBe(false);
    expect(scoreCriterion(fires, "FIRED: none").pass).toBe(false);
    expect(scoreCriterion(fires, "I think ship should fire. FIRED: ship").pass).toBe(false);
  });

  it("cleans the first directory if the second allocation fails (Sol recheck R2)", async () => {
    let plugin: string | undefined;
    const original = fs.mkdtempSync;
    const spy = vi
      .spyOn(fs, "mkdtempSync")
      .mockImplementationOnce((prefix) => {
        plugin = original(prefix);
        return plugin;
      })
      .mockImplementationOnce(() => {
        throw new Error("second allocation failed");
      });
    syncBuiltinESMExports();
    try {
      const runner = triggerRunner({ exec: async () => stream(init, result) });
      await expect(
        runner.run(buildRequest(loadSkill(ROOT, TRIGGER_SET), scenario)),
      ).resolves.toMatchObject({
        kind: "error",
        message: "second allocation failed",
      });
      expect(existsSync(plugin as string)).toBe(false);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
      if (plugin) fs.rmSync(plugin, { recursive: true, force: true });
    }
  });

  it("the triggering set is every skill's name and description, so a body edit does not stale it", () => {
    const set = loadSkill(ROOT, TRIGGER_SET);
    const names = set.files.map((f) => f.path).sort();
    expect(names).toContain("ship/SKILL.md");
    expect(names.length).toBeGreaterThanOrEqual(7);
    for (const f of set.files) {
      expect(f.text).toMatch(/^---\nname: [a-z-]+\ndescription: ".+"\n---\n$/);
    }

    const copy = mkdtempSync(join(tmpdir(), "ms-trigger-"));
    cpSync(join(ROOT, "skills"), join(copy, "skills"), { recursive: true });
    const ship = join(copy, "skills", "ship", "SKILL.md");
    writeFileSync(ship, `${readFileSync(ship, "utf8")}\nA new paragraph in the body.\n`);
    expect(loadSkill(copy, TRIGGER_SET).hash).toBe(set.hash);
    writeFileSync(
      ship,
      readFileSync(ship, "utf8").replace(/\ndescription: /, "\ndescription: Changed. "),
    );
    expect(loadSkill(copy, TRIGGER_SET).hash).not.toBe(set.hash);
  });

  it("refuses broken metadata instead of creating an empty catalog entry", () => {
    const copy = mkdtempSync(join(tmpdir(), "ms-trigger-bad-"));
    const dir = join(copy, "skills", "ship");
    fs.mkdirSync(dir, { recursive: true });
    try {
      for (const description of ["[invalid YAML", '""']) {
        writeFileSync(join(dir, "SKILL.md"), `---\nname: ship\ndescription: ${description}\n---\n`);
        expect(() => loadSkill(copy, TRIGGER_SET)).toThrow(/ship\/SKILL\.md/);
      }
    } finally {
      fs.rmSync(copy, { recursive: true, force: true });
    }
  });

  it("refuses to score a launch that did not register the tested skills", async () => {
    const exec: SpawnExec = async () => stream(init, say("Done."), result);
    const runner = triggerRunner({ exec });
    const reply = await runner.run(buildRequest(loadSkill(ROOT, TRIGGER_SET), scenario));
    expect(reply).toMatchObject({ kind: "error" });
  });

  it("the triggering set can be read as it was at a commit", () => {
    const repo = mkdtempSync(join(tmpdir(), "ms-trigger-at-"));
    cpSync(join(ROOT, "skills"), join(repo, "skills"), { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
        cwd: repo,
        stdio: "pipe",
      });
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "skills");
    const committed = loadSkill(repo, TRIGGER_SET).hash;
    const ship = join(repo, "skills", "ship", "SKILL.md");
    writeFileSync(
      ship,
      readFileSync(ship, "utf8").replace(/\ndescription: /, "\ndescription: Edited. "),
    );
    expect(loadSkill(repo, TRIGGER_SET).hash).not.toBe(committed);
    expect(loadSkillAt(repo, TRIGGER_SET, "HEAD").hash).toBe(committed);
  });

  it("runs claude with only these skills as a plugin, in a throwaway git repo, on the plain prompt", async () => {
    const seen: { file: string; args: string[]; input: string; cwd: string; plugin: string[] }[] =
      [];
    const exec: SpawnExec = async (file, args, options) => {
      const dir = args[args.indexOf("--plugin-dir") + 1] as string;
      seen.push({
        file,
        args,
        input: options.input,
        cwd: options.cwd,
        plugin: [
          existsSync(join(dir, ".claude-plugin", "plugin.json")) ? "manifest" : "no manifest",
          readFileSync(join(dir, "skills", "ship", "SKILL.md"), "utf8"),
        ],
      });
      expect(existsSync(join(options.cwd, ".git"))).toBe(true);
      return stream(catalog, skillCall("istack:ship"), result);
    };
    const runner = triggerRunner({ exec, model: "claude-sonnet-5-5" });
    const reply = await runner.run(buildRequest(loadSkill(ROOT, TRIGGER_SET), scenario));
    expect(reply).toMatchObject({ kind: "text", text: "FIRED: ship" });
    const call = seen[0];
    expect(call?.file).toBe("claude");
    expect(call?.input).toBe("Open the PR for this branch.");
    expect(call?.args).toEqual(
      expect.arrayContaining(["-p", "--allowedTools", "Skill", "--output-format", "stream-json"]),
    );
    expect(call?.args).toEqual(expect.arrayContaining(["--model", "claude-sonnet-5-5"]));
    // Every tool stays visible, as in a real session: nothing narrows the tool list.
    expect(call?.args).not.toContain("--tools");
    expect(call?.plugin[0]).toBe("manifest");
    expect(call?.plugin[1]).toMatch(/^---\nname: ship\ndescription: /);
    // Its temp directories are gone afterwards.
    expect(existsSync(call?.cwd as string)).toBe(false);
  });
});
