import { describe, expect, it } from "vitest";
import { checkReceipts } from "../src/receipts/check.js";
import { shownImages } from "../src/receipts/pictures.js";

const HEAD = "3f2a9c1e5b7d4f6a8c0e2b4d6f8a0c2e4b6d8f0a";
const ASSETS = "https://github.com/user-attachments/assets";

function visual(overrides: Record<string, unknown> = {}) {
  return {
    id: "C1",
    kind: "visual",
    statement: "Save button uses the primary colour",
    surface: "/settings",
    before: { sha256: "b".repeat(64) },
    after: { sha256: "a".repeat(64) },
    ...overrides,
  };
}

function check(above: string, claims: unknown[] = [visual()]) {
  const receipts = {
    version: 1,
    head: HEAD,
    door: { kind: "two-way", blastRadius: "the settings page" },
    claims,
  };
  return checkReceipts({
    body: `${above}\n\n\`\`\`receipts\n${JSON.stringify(receipts, null, 2)}\n\`\`\`\n`,
    headSha: HEAD,
    changedFiles: ["src/Save.tsx"],
    visibleChange: { include: ["**/*.tsx"], exclude: [] },
  });
}

const PAIR = `| Before | After |\n|---|---|\n| ![C1 before: Save](${ASSETS}/b1) | ![C1 after: Save](${ASSETS}/a1) |`;

describe("receipts: the pictures have to be on the PR", () => {
  it("passes when both pictures show, named by claim and side", () => {
    expect(check(PAIR)).toMatchObject({ conclusion: "pass" });
    expect(check(PAIR.replaceAll("\n", "\r\n"))).toMatchObject({ conclusion: "pass" });
  });

  it("passes when the claim's own URLs are shown, in Markdown or as <img>", () => {
    const claim = visual({
      before: { sha256: "b".repeat(64), url: `${ASSETS}/b1` },
      after: { sha256: "a".repeat(64), url: `${ASSETS}/a1` },
    });
    const body = `![old](${ASSETS}/b1)\n<img width="400" src="${ASSETS}/a1" alt="new">`;
    expect(check(body, [claim])).toMatchObject({ conclusion: "pass" });
  });

  it.each([
    ["nothing shown", "The pictures are on my Mac."],
    ["a link to a download", `[pictures](https://github.com/acme/app/actions/runs/1)`],
    [
      "a link to the picture, not the picture",
      `[C1 before](${ASSETS}/b1) [C1 after](${ASSETS}/a1)`,
    ],
    ["never uploaded", PAIR.replaceAll(`${ASSETS}/`, "./")],
    ["served from the author's machine", PAIR.replaceAll(ASSETS, "http://localhost:4173")],
    ["served from an IPv6 local address", PAIR.replaceAll(ASSETS, "http://[::1]:4173")],
    ["served from a .localhost name", PAIR.replaceAll(ASSETS, "http://app.localhost:4173")],
    ["folded away", `<details><summary>Pictures</summary>\n\n${PAIR}\n\n</details>`],
    [
      "folded open tag with attributes",
      `<details class="x">\n<details>\n</details>\n${PAIR}\n</details>`,
    ],
    [
      "folded, with 'open' only in a tooltip",
      `<details title="Click to open pictures"><summary>x</summary>\n\n${PAIR}\n\n</details>`,
    ],
    [
      "in a closed fold's second summary",
      `<details><summary>x</summary><summary><img alt="C1 before" src="${ASSETS}/b1"><img alt="C1 after" src="${ASSETS}/a1"></summary></details>`,
    ],
    ["inside a code block", `~~~md\n${PAIR}\n~~~`],
    ["inside a comment", `<!--\n${PAIR}\n-->`],
    ["indented as code", PAIR.replaceAll(/^/gm, "    ")],
    [
      "Markdown inside an HTML table",
      `<table><tr><td>\n${PAIR.split("\n")[2]}\n</td></tr></table>`,
    ],
    ["Markdown inside <pre>", `<pre>\n${PAIR}\n</pre>`],
    ["escaped images", PAIR.replaceAll("![", "\\![")],
    ["inline code", `\`![C1 before](${ASSETS}/b1) ![C1 after](${ASSETS}/a1)\``],
  ])("fails with %s", (_name, body) => {
    const result = check(body);
    expect(result.conclusion).toBe("fail");
    expect(result.reasons.join("\n")).toMatch(/C1.*before and after pictures.*not shown/);
  });

  it("names only the side that is missing, and never lets another claim's picture count", () => {
    const half = check(`![C1 before](${ASSETS}/b1)\n![C10 after](${ASSETS}/a1)`);
    expect(half.reasons.join("\n")).toMatch(/C1.*after picture is not shown/);
  });

  it("never lets a longer claim name cover a shorter one", () => {
    const claims = [visual({ id: "save_after_reload" }), visual({ id: "save" })];
    const pair = (name: string, after: string) =>
      `![${name} before: x](${ASSETS}/${name.length}b) ![${name} after: x](${after})`;
    const body = `${pair("save after reload", `${ASSETS}/r`)} ${pair("save", "./local.png")}`;
    expect(check(body, claims).reasons.join("\n")).toMatch(/claim save: the after picture is not/);
  });

  it("never lets one pair stand in for two claims", () => {
    const claims = [visual({ id: "save[mobile]" }), visual({ id: "save mobile" })];
    const result = check(PAIR.replaceAll("C1", "save mobile"), claims);
    expect(result.reasons.join("\n")).toMatch(/name of their own/);
  });

  it("passes once a right pair is added below a wrong one", () => {
    const wrong = PAIR.replaceAll("/a1", "/b1");
    expect(check(`${wrong}\n\n${PAIR}`)).toMatchObject({ conclusion: "pass" });
  });

  it("fails when one uploaded picture stands in for both sides", () => {
    const same = check(`![C1 before](${ASSETS}/x)\n![C1 after](${ASSETS}/x)`);
    expect(same.conclusion).toBe("fail");
    expect(same.reasons.join("\n")).toMatch(/C1.*same picture/);
  });

  it("needs only the after picture for a brand-new screen", () => {
    const claim = visual({ before: "absent" });
    expect(check(`![C1 after](${ASSETS}/a1)`, [claim])).toMatchObject({ conclusion: "pass" });
    expect(check("", [claim])).toMatchObject({ conclusion: "fail" });
  });

  it.each([
    ["after an inline mention of a comment marker", `Fix parsing of \`<!--\`.\n\n${PAIR}`],
    ["after an inline mention of a fold", `Fix \`<details>\` in bodies.\n\n${PAIR}`],
    ["in a fold that starts open", `<details open><summary>x</summary>\n\n${PAIR}\n\n</details>`],
    [
      "on a closed fold's summary line",
      `<details><summary><img alt="C1 before" src="${ASSETS}/b1"><img alt="C1 after" src="${ASSETS}/a1"></summary>\n\nlogs\n\n</details>`,
    ],
    [
      "reference-style",
      `![C1 before][b] ![C1 after][a]\n\n[b]: ${ASSETS}/b1\n[a]: ${ASSETS}/a1 "after"`,
    ],
    [
      "in an HTML table",
      `<table><tr><td><img alt="C1 before" src="${ASSETS}/b1"></td><td><img alt='C1 after' src='${ASSETS}/a1'></td></tr></table>`,
    ],
  ])("passes with the pair %s", (_name, body) => {
    expect(check(body)).toMatchObject({ conclusion: "pass" });
  });

  it("matches a receipt URL the parser re-encodes", () => {
    const url = "https://github.com/a/b/blob/abc1234/é.png?raw=true&x=1";
    const claim = visual({ before: "absent", after: { sha256: "a".repeat(64), url } });
    expect(check(`![new](${url})`, [claim])).toMatchObject({ conclusion: "pass" });
  });

  it.each([
    ["backticks", `x${"`".repeat(65_000)}`],
    ["open images", "![".repeat(32_000)],
    ["open tags", "<img ".repeat(13_000)],
    ["one endless tag", `<div>\n<a${"x".repeat(65_000)}`],
    ["open folds", "<details>".repeat(7_000)],
  ])("stays fast on a body full of %s", (_name, body) => {
    const start = performance.now();
    shownImages(body);
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it("reads a picture after a closed fold or a short fence", () => {
    const body = `<details>\nx\n</details>\n\n\`\`\`text\ncode\n\`\`\`\n\n${PAIR}`;
    expect(shownImages(body).map((i) => i.src)).toEqual([`${ASSETS}/b1`, `${ASSETS}/a1`]);
  });
});
