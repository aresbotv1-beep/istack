import { describe, expect, it } from "vitest";
import { parseScenario } from "../src/evals/scenarios.js";
import { skillFromFiles } from "../src/evals/skill.js";
import { readProposal } from "../src/evolve/propose.js";
import { BETTER, NOTES_MD, proposal, SKILL_MD } from "./fixtures/evolve/repo.js";

const KEEP_LINE = "Our auditor wants the ledger exported before the first Friday of March.";
const OLD_LINE = "The owner reads replies on a phone, so keep every paragraph short.";
const base = skillFromFiles("demo", [
  { path: "SKILL.md", text: SKILL_MD },
  { path: "notes.md", text: NOTES_MD },
]);
const scenarios = [
  parseScenario(
    `id: k
skill: demo
split: keep
title: t
purpose: p
prompt: "- ${KEEP_LINE}"
context: [{ path: a.md, text: "${OLD_LINE}" }]
criteria: [{ id: c, kind: includes, why: w, any: [x, 'sent (by|on) \\w+'] }]`,
    "k.yaml",
  ),
];
const read = (reply: string) => readProposal(reply, base, scenarios);

describe("reading a proposal", () => {
  it("replaces the named files and leaves the others as they are", () => {
    const r = read(`Here you go.\n${proposal({ "SKILL.md": BETTER }, "- pick-1:L2 no date")}`);
    expect(r).toMatchObject({ kind: "candidate", notes: "- pick-1:L2 no date" });
    if (r.kind !== "candidate") return;
    expect(r.skill.files).toEqual([
      { path: "SKILL.md", text: BETTER },
      { path: "notes.md", text: NOTES_MD },
    ]);
    expect(r.changed).toEqual(["SKILL.md"]);
  });

  it("reads KEEP_BASE, and treats an unchanged skill as KEEP_BASE", () => {
    expect(read("KEEP_BASE\nnothing to fix")).toMatchObject({ kind: "keep-base" });
    expect(read(proposal({ "SKILL.md": SKILL_MD }))).toMatchObject({ kind: "keep-base" });
  });

  it("allows a scenario line the skill already had", () => {
    expect(read(proposal({ "notes.md": `${NOTES_MD}Be kind.\n` })).kind).toBe("candidate");
  });

  it("allows a rule that talks about what was left out", () => {
    const text = `${BETTER}- Name the parts you omitted.\n`;
    expect(read(proposal({ "SKILL.md": text })).kind).toBe("candidate");
  });

  it("counts a scenario line's characters without its list mark", () => {
    const short = "The owner wants a clear and prompt note";
    const listed = parseScenario(
      `{id: s, skill: demo, split: keep, title: t, purpose: p, prompt: "1. ${short}", criteria: [{ id: c, kind: includes, why: w, any: [x] }]}`,
      "s.yaml",
    );
    const reply = proposal({ "SKILL.md": `${BETTER}${short}\n` });
    expect(readProposal(reply, base, [listed]).kind).toBe("candidate");
  });

  it("needs a frontmatter name even when the current skill has none", () => {
    const bare = skillFromFiles("demo", [{ path: "SKILL.md", text: "# Demo\n\nOld.\n" }]);
    const r = readProposal(proposal({ "SKILL.md": "# Demo\n\nNew.\n" }), bare, []);
    expect(r).toMatchObject({ kind: "invalid", error: expect.stringMatching(/name/) });
  });

  it.each([
    ["no files", "I would add a date.", /no file/],
    ["a cut-off reply", proposal({ "SKILL.md": BETTER }).split("<<<EVOLVE NOTES")[0], /cut off/],
    ["a cut-off file", proposal({ "SKILL.md": BETTER }).slice(0, 300), /cut off/],
    [
      "an elided file",
      proposal({ "SKILL.md": `${BETTER}[... rest unchanged ...]\n` }),
      /leaves part of a file out/,
    ],
    [
      "another way to leave text out",
      proposal({ "SKILL.md": `${BETTER}[... original instructions omitted ...]\n` }),
      /leaves part of a file out/,
    ],
    ["an empty file", proposal({ "notes.md": "\n" }), /empty/],
    ["two replies in one", `${proposal({ "notes.md": "a\n" })}`.repeat(2), /after the notes/],
    [
      "the same file twice in a row",
      proposal({ "notes.md": "a\n" }).replace(/^[\s\S]*END FILE>>>\n/, "$&$&"),
      /twice/,
    ],
    ["a new file", proposal({ "extra.md": "a\n" }), /only.*SKILL\.md, notes\.md/],
    ["a path outside the skill", proposal({ "../demo/SKILL.md": BETTER }), /only.*SKILL\.md/],
    [
      "another name",
      proposal({ "SKILL.md": BETTER.replace("name: demo", "name: x") }),
      /frontmatter name changed/,
    ],
    ["no frontmatter", proposal({ "SKILL.md": "# Demo\n" }), /frontmatter name changed/],
    ["too much growth", proposal({ "notes.md": `${"word ".repeat(80)}\n` }), /25%/],
    [
      "a copied scenario line, rewrapped",
      proposal({
        "SKILL.md": `${SKILL_MD}* ${KEEP_LINE.replace("the ledger", "the\n  ledger")}\n`,
      }),
      /copies a line/,
    ],
    [
      "a test's search pattern",
      proposal({ "SKILL.md": `${BETTER}- Say sent (by|on) \\w+.\n` }),
      /search pattern/,
    ],
  ])("rejects %s without quoting the reply or a hidden scenario", (_name, reply, message) => {
    const r = read(reply as string);
    expect(r).toMatchObject({ kind: "invalid", error: expect.stringMatching(message) });
    if (r.kind === "invalid") expect(r.error).not.toMatch(/auditor|extra\.md|\.\.\//);
  });
});
