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
    ["folded away", `<details><summary>Pictures</summary>\n\n${PAIR}\n\n</details>`],
    [
      "folded open tag with attributes",
      `<details class="x">\n<details>\n</details>\n${PAIR}\n</details>`,
    ],
    ["inside a code block", `~~~md\n${PAIR}\n~~~`],
    ["inside a comment", `<!--\n${PAIR}\n-->`],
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

  it("reads a picture after a closed fold or a short fence", () => {
    const body = `<details>\nx\n</details>\n\n\`\`\`text\ncode\n\`\`\`\n\n${PAIR}`;
    expect(shownImages(body).map((i) => i.src)).toEqual([`${ASSETS}/b1`, `${ASSETS}/a1`]);
  });
});
