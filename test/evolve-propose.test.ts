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

  const fence = (text: string, info = "") => `\`\`\`${info}\n${text}\`\`\`\n`;
  const marked = proposal({ "SKILL.md": BETTER });
  it.each([
    ["inside the markers", proposal({ "SKILL.md": fence(BETTER, "markdown") })],
    ["inside the markers, without a language", proposal({ "SKILL.md": fence(BETTER) })],
    ["around the markers", marked.replace(/^[\s\S]*END FILE>>>\n/, (m) => fence(m, "text"))],
    [
      "around a file whose first line and inner code changed",
      proposal({
        "SKILL.md": BETTER,
        "notes.md": fence(`# New title\n\n${fence("npm test\n", "sh")}`),
      }),
    ],
    [
      "longer than those inside it",
      proposal({
        "SKILL.md": BETTER,
        "notes.md": `\`${fence(`# New title\n\n${fence("npm test\n")}`).trimEnd()}\`\n`,
      }),
    ],
    [
      "with an indented fence inside that is only text",
      proposal({
        "SKILL.md": BETTER,
        "notes.md": fence("# Title\n\nStart the block with:\n\n    ```receipts\n", "markdown"),
      }),
    ],
    [
      "closed by a longer one",
      proposal({ "SKILL.md": `${fence(BETTER, "markdown").trimEnd()}\`\n` }),
    ],
    ["around the whole reply", fence(`${marked}\n`)],
  ])("takes a code fence %s off", (_name, reply) => {
    const r = read(reply);
    expect(r).toMatchObject({ kind: "candidate", notes: "- pick-1:L2 has no date" });
    if (r.kind !== "candidate") return;
    expect(r.skill.files[0]?.text).toBe(BETTER);
    expect(r.skill.files[1]?.text).toMatch(/^# /);
  });

  it("keeps code blocks that belong to the file", () => {
    const text = `${fence("npm test\n")}\nThen:\n\n${fence("git push\n")}`;
    const r = read(proposal({ "notes.md": text }));
    expect(r).toMatchObject({ kind: "candidate" });
    if (r.kind === "candidate") expect(r.skill.files[1]?.text).toBe(text);
  });

  it.each([
    ["closes with a longer one", "# Example\n", `${fence("Ready.\n", "text").trimEnd()}\`\n`],
    [
      "holds a shorter one",
      "```sh\nnpm test\n",
      `\`${fence("npm test\n```\nDone.\n", "markdown").trimEnd()}\`\n`,
    ],
  ])("keeps code blocks of the file's own when the last %s", (_name, inFirst, last) => {
    const text = `${fence(inFirst, "markdown")}\n${NOTES_MD}\n${last}`;
    const r = read(proposal({ "notes.md": text }));
    expect(r).toMatchObject({ kind: "candidate" });
    if (r.kind === "candidate") expect(r.skill.files[1]?.text).toBe(text);
  });

  it("reads a remark between the files and the notes as a note", () => {
    const remark = "notes.md is unchanged.\nThe remaining files are unchanged.\n";
    const r = read(marked.replace("<<<EVOLVE NOTES>>>", `\n${remark}\n$&`));
    expect(r).toMatchObject({ kind: "candidate", notes: `${remark}- pick-1:L2 has no date` });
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
    [
      "text left out in a remark after the file",
      proposal({ "SKILL.md": BETTER }).replace(
        "<<<EVOLVE NOTES",
        "The rest of SKILL.md is unchanged.\n$&",
      ),
      /leaves part of a file out/,
    ],
    [
      "a remark with no notes marker",
      proposal({ "SKILL.md": BETTER }).replace("<<<EVOLVE NOTES>>>", "Changes:"),
      /notes marker/,
    ],
    [
      "a file that ends twice",
      proposal({ "SKILL.md": BETTER }).replace(
        "<<<EVOLVE NOTES",
        "- More.\n<<<EVOLVE END FILE>>>\n$&",
      ),
      /marker/,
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
