import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { runCli } from "../src/cli.js";

// Every test pins the clock with --today, so no result depends on when or where it runs.

async function run(args: string[], cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(["lessons", ...args], {
    cwd,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    env: {},
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function repo(lessonsYaml?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "istack-lessons-"));
  if (lessonsYaml !== undefined) {
    mkdirSync(join(dir, "docs/factory"), { recursive: true });
    writeFileSync(join(dir, "docs/factory/lessons.yaml"), lessonsYaml);
  }
  return dir;
}

const fileOf = (dir: string) => join(dir, "docs/factory/lessons.yaml");
const readLessons = (dir: string) =>
  parse(readFileSync(fileOf(dir), "utf8")).lessons as Array<Record<string, unknown>>;

interface Fixture {
  id: string;
  status: string;
  cue?: string;
  lesson?: string;
  evidence?: string;
  added?: string;
  accepted?: string;
  expires: string;
  confirmed?: Array<{ on: string; evidence?: string }>;
  reason?: string;
}

function lessonsFile(lessons: Fixture[]): string {
  const items = lessons.map((l) => ({
    id: l.id,
    status: l.status,
    cue: l.cue ?? `cue for ${l.id}`,
    lesson: l.lesson ?? `lesson for ${l.id}`,
    ...(l.evidence === undefined ? { evidence: `run log line for ${l.id}` } : {}),
    ...(l.evidence !== undefined && l.evidence !== "<none>" ? { evidence: l.evidence } : {}),
    added: l.added ?? "2026-12-01",
    // An accepted lesson records the day it was first accepted.
    ...(l.accepted || l.status === "accepted"
      ? { accepted: l.accepted ?? l.added ?? "2026-12-01" }
      : {}),
    expires: l.expires,
    confirmed: l.confirmed ?? [],
    ...(l.reason ? { reason: l.reason } : {}),
  }));
  return `${JSON.stringify({ lessons: items }, null, 2)}\n`;
}

const VALID = lessonsFile([
  { id: "L1", status: "accepted", expires: "2027-01-30" },
  { id: "L2", status: "pending", expires: "2026-12-31" },
  { id: "L3", status: "rejected", expires: "2026-12-31", reason: "only happened once" },
  { id: "L4", status: "backlog", expires: "2026-12-31" },
]);

describe("istack lessons check", () => {
  it("passes a repo that has no lessons file, with a plain message", async () => {
    const { code, out } = await run(["check", "--today", "2026-12-20"], repo());
    expect(code).toBe(0);
    expect(out).toMatch(/no lessons file at .*docs\/factory\/lessons\.yaml/);
  });

  it("passes a valid file and counts the lessons by status", async () => {
    const { code, out } = await run(["check", "--today", "2026-12-20"], repo(VALID));
    expect(code).toBe(0);
    expect(out).toMatch(/istack lessons check: pass/);
    expect(out).toMatch(/4 lessons: 1 accepted, 1 pending, 1 rejected, 1 backlog/);
  });

  it("passes an empty file and a bare lessons key, and add writes into either", async () => {
    for (const text of ["", "# nothing yet\nlessons:\n"]) {
      const dir = repo(text);
      const { code, out } = await run(["check", "--today", "2026-12-20"], dir);
      expect(code, JSON.stringify(text)).toBe(0);
      expect(out).toMatch(/0 lessons/);
      const added = await run(
        ["add", "--cue", "c", "--lesson", "l", "--evidence", "e", "--today", "2026-12-20"],
        dir,
      );
      expect(added.code, JSON.stringify(text)).toBe(0);
      expect(readLessons(dir).map((l) => l.id)).toEqual(["L1"]);
    }
  });

  it("fails on an expired pending lesson, naming it and the date", async () => {
    const dir = repo(lessonsFile([{ id: "L1", status: "pending", expires: "2026-12-19" }]));
    const { code, err } = await run(["check", "--today", "2026-12-20"], dir);
    expect(code).toBe(1);
    expect(err).toMatch(/istack lessons check: fail/);
    expect(err).toMatch(/L1: pending lesson expired on 2026-12-19/);
  });

  it("fails on an expired accepted lesson", async () => {
    const dir = repo(lessonsFile([{ id: "L7", status: "accepted", expires: "2026-11-01" }]));
    const { code, err } = await run(["check", "--today", "2026-12-20"], dir);
    expect(code).toBe(1);
    expect(err).toMatch(/L7: accepted lesson expired on 2026-11-01/);
    // Any run meets this one in CI, so it has to say whose move it is.
    expect(err).toMatch(
      /the owner rejects it; if it still holds, it is then added again with fresh evidence/,
    );
  });

  it("treats the expiry date itself as still live and the day after as expired", async () => {
    const dir = repo(lessonsFile([{ id: "L1", status: "accepted", expires: "2026-12-31" }]));
    expect((await run(["check", "--today", "2026-12-31"], dir)).code).toBe(0);
    expect((await run(["check", "--today", "2027-01-01"], dir)).code).toBe(1);
  });

  it("never expires rejected or backlog lessons", async () => {
    const dir = repo(
      lessonsFile([
        { id: "L1", status: "rejected", expires: "2026-01-01", reason: "noise" },
        { id: "L2", status: "backlog", expires: "2026-01-01" },
      ]),
    );
    expect((await run(["check", "--today", "2026-12-20"], dir)).code).toBe(0);
  });

  it("fails on a lesson with no evidence line", async () => {
    const dir = repo(
      lessonsFile([{ id: "L2", status: "pending", expires: "2027-01-10", evidence: "<none>" }]),
    );
    const { code, err } = await run(["check", "--today", "2026-12-20"], dir);
    expect(code).toBe(1);
    expect(err).toMatch(/L2: no evidence line/);
  });

  it("fails on a blank evidence line and on a confirmation with no evidence", async () => {
    const dir = repo(
      lessonsFile([
        { id: "L1", status: "pending", expires: "2027-01-10", evidence: "   " },
        {
          id: "L2",
          status: "accepted",
          expires: "2027-01-10",
          confirmed: [{ on: "2026-12-10" }],
        },
      ]),
    );
    const { code, err } = await run(["check", "--today", "2026-12-20"], dir);
    expect(code).toBe(1);
    expect(err).toMatch(/L1: no evidence line/);
    expect(err).toMatch(/L2: confirmation 1 \(2026-12-10\) has no evidence line/);
  });

  it("allows 20 accepted lessons and fails on 21", async () => {
    const accepted = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `L${i + 1}`,
        status: "accepted",
        expires: "2027-01-30",
      }));
    expect(
      (await run(["check", "--today", "2026-12-20"], repo(lessonsFile(accepted(20))))).code,
    ).toBe(0);
    const { code, err } = await run(
      ["check", "--today", "2026-12-20"],
      repo(lessonsFile(accepted(21))),
    );
    expect(code).toBe(1);
    expect(err).toMatch(/21 accepted lessons; the cap is 20/);
  });

  it("fails on a schema error and names the lesson and the field", async () => {
    const dir = repo(lessonsFile([{ id: "L3", status: "maybe", expires: "2027-01-01" }]));
    const { code, err } = await run(["check", "--today", "2026-12-20"], dir);
    expect(code).toBe(1);
    expect(err).toMatch(/L3 \(lessons\.0\) status: /);
    expect(err).toMatch(/pending, accepted, rejected, backlog/);
  });

  it("fails on a rejected lesson with no reason", async () => {
    const dir = repo(lessonsFile([{ id: "L1", status: "rejected", expires: "2027-01-01" }]));
    const { code, err } = await run(["check", "--today", "2026-12-20"], dir);
    expect(code).toBe(1);
    expect(err).toMatch(/L1 \(lessons\.0\) reason: a rejected lesson needs a reason/);
  });

  it("fails on a bad id, a duplicate id and a date that is not a real day", async () => {
    const dir = repo(
      lessonsFile([
        { id: "lesson-1", status: "pending", expires: "2027-01-01" },
        { id: "L2", status: "pending", expires: "2027-02-30" },
        { id: "L2", status: "pending", expires: "2027-01-01" },
      ]),
    );
    const { code, err } = await run(["check", "--today", "2026-12-20"], dir);
    expect(code).toBe(1);
    expect(err).toMatch(/lesson-1 \(lessons\.0\) id: ids are L1, L2, L3/);
    expect(err).toMatch(/L2 \(lessons\.1\) expires: .*YYYY-MM-DD/);
    expect(err).toMatch(/L2 \(lessons\.2\) id: L2 is used more than once/);
  });

  it("fails on a YAML syntax error with a line number", async () => {
    const { code, err } = await run(
      ["check", "--today", "2026-12-20"],
      repo("lessons:\n  - id: [unclosed\n"),
    );
    expect(code).toBe(1);
    expect(err).toMatch(/YAML syntax error at line \d+/);
  });

  it("reads --file instead of the default path", async () => {
    const dir = repo();
    writeFileSync(
      join(dir, "other.yaml"),
      lessonsFile([{ id: "L1", status: "pending", expires: "2026-01-01" }]),
    );
    const { code, err } = await run(
      ["check", "--file", "other.yaml", "--today", "2026-12-20"],
      dir,
    );
    expect(code).toBe(1);
    expect(err).toMatch(/L1: pending lesson expired/);
  });

  it("refuses a --today that is not a real day", async () => {
    const { code, err } = await run(["check", "--today", "2026-13-01"], repo());
    expect(code).toBe(2);
    expect(err).toMatch(/--today is a date like 2026-12-20/);
  });
});

describe("istack lessons add", () => {
  it("creates the file with a pending lesson that expires 30 days after it was added", async () => {
    const dir = repo();
    const { code, out } = await run(
      [
        "add",
        "--cue",
        "a test passed on stubs",
        "--lesson",
        "run the real thing once",
        "--evidence",
        "run.log:41 suite green, server never started",
        "--today",
        "2026-12-20",
      ],
      dir,
    );
    expect(code).toBe(0);
    expect(out).toMatch(/added L1 \(pending, expires 2027-01-19\)/);
    expect(readLessons(dir)).toEqual([
      {
        id: "L1",
        status: "pending",
        cue: "a test passed on stubs",
        lesson: "run the real thing once",
        evidence: "run.log:41 suite green, server never started",
        added: "2026-12-20",
        expires: "2027-01-19",
        confirmed: [],
      },
    ]);
    expect((await run(["check", "--today", "2026-12-20"], dir)).code).toBe(0);
  });

  it("numbers the next lesson after the highest id and keeps the file's comments", async () => {
    const dir = repo(`# our lessons\n${VALID}`);
    const { code, out } = await run(
      ["add", "--cue", "c", "--lesson", "l", "--evidence", "e", "--today", "2028-02-15"],
      dir,
    );
    expect(code).toBe(0);
    // 2028 is a leap year: 15 Feb + 30 days is 16 March.
    expect(out).toMatch(/added L5 \(pending, expires 2028-03-16\)/);
    expect(readLessons(dir).map((l) => l.id)).toEqual(["L1", "L2", "L3", "L4", "L5"]);
    expect(readFileSync(fileOf(dir), "utf8")).toMatch(/^# our lessons/);
  });

  it("needs --cue, --lesson and --evidence, and writes nothing without them", async () => {
    const dir = repo();
    const { code, err } = await run(
      ["add", "--cue", "c", "--lesson", "l", "--today", "2026-12-20"],
      dir,
    );
    expect(code).toBe(2);
    expect(err).toMatch(/add needs --cue, --lesson and --evidence/);
    expect(existsSync(fileOf(dir))).toBe(false);
  });

  it("refuses to write over a malformed file", async () => {
    const bad = "lessons:\n  - id: [unclosed\n";
    const dir = repo(bad);
    const { code, err } = await run(
      ["add", "--cue", "c", "--lesson", "l", "--evidence", "e", "--today", "2026-12-20"],
      dir,
    );
    expect(code).toBe(1);
    expect(err).toMatch(/fix .*lessons\.yaml first/);
    expect(readFileSync(fileOf(dir), "utf8")).toBe(bad);
  });
});

describe("istack lessons sort", () => {
  const waiting = () =>
    repo(
      lessonsFile([{ id: "L1", status: "pending", added: "2026-12-10", expires: "2027-01-09" }]),
    );

  it("accepts a lesson and moves its expiry to 60 days out", async () => {
    const dir = waiting();
    const { code, out } = await run(["sort", "L1", "accepted", "--today", "2026-12-20"], dir);
    expect(code).toBe(0);
    expect(out).toMatch(/L1 is now accepted \(expires 2027-02-18\)/);
    expect(readLessons(dir)[0]).toMatchObject({ status: "accepted", expires: "2027-02-18" });
  });

  it("needs a reason to reject, and stores it", async () => {
    const dir = waiting();
    const before = readFileSync(fileOf(dir), "utf8");
    const missing = await run(["sort", "L1", "rejected", "--today", "2026-12-20"], dir);
    expect(missing.code).toBe(2);
    expect(missing.err).toMatch(/rejecting a lesson needs --reason/);
    expect(readFileSync(fileOf(dir), "utf8")).toBe(before);

    const { code, out } = await run(
      ["sort", "L1", "rejected", "--reason", "one-off flake", "--today", "2026-12-20"],
      dir,
    );
    expect(code).toBe(0);
    expect(out).toMatch(/L1 is now rejected/);
    expect(readLessons(dir)[0]).toMatchObject({ status: "rejected", reason: "one-off flake" });
    expect((await run(["check", "--today", "2026-12-20"], dir)).code).toBe(0);
  });

  it("puts a lesson on the backlog without touching its expiry", async () => {
    const dir = waiting();
    expect((await run(["sort", "L1", "backlog", "--today", "2026-12-20"], dir)).code).toBe(0);
    expect(readLessons(dir)[0]).toMatchObject({ status: "backlog", expires: "2027-01-09" });
  });

  it("refuses an unknown id, a lesson already in that status, and an unknown status", async () => {
    const dir = waiting();
    const unknown = await run(["sort", "L9", "accepted", "--today", "2026-12-20"], dir);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toMatch(/no lesson L9/);
    await run(["sort", "L1", "accepted", "--today", "2026-12-20"], dir);
    const again = await run(["sort", "L1", "accepted", "--today", "2026-12-25"], dir);
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/L1 is already accepted/);
    expect(readLessons(dir)[0]).toMatchObject({ expires: "2027-02-18" });
    const bad = await run(["sort", "L1", "pending", "--today", "2026-12-20"], dir);
    expect(bad.code).toBe(2);
    expect(bad.err).toMatch(/sort <id> accepted\|rejected\|backlog/);
  });

  it("refuses a 21st accepted lesson", async () => {
    const lessons: Fixture[] = Array.from({ length: 20 }, (_, i) => ({
      id: `L${i + 1}`,
      status: "accepted",
      expires: "2027-02-01",
    }));
    lessons.push({ id: "L21", status: "pending", expires: "2027-01-10" });
    const dir = repo(lessonsFile(lessons));
    const { code, err } = await run(["sort", "L21", "accepted", "--today", "2026-12-20"], dir);
    expect(code).toBe(1);
    expect(err).toMatch(/already 20 accepted lessons/);
    expect(readLessons(dir)[20]).toMatchObject({ status: "pending" });
  });
});

describe("istack lessons confirm", () => {
  it("refuses an expired lesson: renewing it would accept it again without the owner", async () => {
    const dir = repo(lessonsFile([{ id: "L1", status: "accepted", expires: "2026-12-19" }]));
    const args = ["confirm", "L1", "--evidence", "run.log:12 again", "--today"];
    const late = await run([...args, "2026-12-20"], dir);
    expect(late.code).toBe(1);
    expect(late.err).toMatch(/L1 expired on 2026-12-19/);
    expect(readLessons(dir)[0]?.expires).toBe("2026-12-19");
    // Its last day still counts.
    expect((await run([...args, "2026-12-19"], dir)).code).toBe(0);
  });

  it("appends the confirmation to an accepted lesson and moves expiry to 60 days out", async () => {
    const dir = repo(lessonsFile([{ id: "L1", status: "accepted", expires: "2027-01-05" }]));
    const { code, out } = await run(
      ["confirm", "L1", "--evidence", "run.log:12 caught it again", "--today", "2026-12-20"],
      dir,
    );
    expect(code).toBe(0);
    expect(out).toMatch(/confirmed L1 \(1 confirmation, expires 2027-02-18\)/);
    expect(readLessons(dir)[0]).toMatchObject({
      expires: "2027-02-18",
      confirmed: [{ on: "2026-12-20", evidence: "run.log:12 caught it again" }],
    });
  });

  it("refuses a lesson that is not accepted", async () => {
    const dir = repo(lessonsFile([{ id: "L1", status: "pending", expires: "2027-01-05" }]));
    const { code, err } = await run(
      ["confirm", "L1", "--evidence", "e", "--today", "2026-12-20"],
      dir,
    );
    expect(code).toBe(1);
    expect(err).toMatch(/L1 is pending; only accepted lessons are confirmed/);
  });

  it("needs --evidence", async () => {
    const dir = repo(lessonsFile([{ id: "L1", status: "accepted", expires: "2027-01-05" }]));
    const { code, err } = await run(["confirm", "L1", "--today", "2026-12-20"], dir);
    expect(code).toBe(2);
    expect(err).toMatch(/confirm needs <id> and --evidence/);
  });

  it("a lesson confirmed yesterday is never reported expired today", async () => {
    // Expiring tomorrow before the confirmation; the confirmation must carry it 60 days out.
    const dir = repo(lessonsFile([{ id: "L1", status: "accepted", expires: "2026-12-20" }]));
    await run(["confirm", "L1", "--evidence", "e", "--today", "2026-12-19"], dir);
    const { code } = await run(["check", "--today", "2026-12-20"], dir);
    expect(code).toBe(0);
    expect((await run(["check", "--today", "2027-02-17"], dir)).code).toBe(0);
    expect((await run(["check", "--today", "2027-02-18"], dir)).code).toBe(1);
  });
});

describe("istack lessons list", () => {
  it("prints one line per lesson", async () => {
    const { code, out } = await run(["list"], repo(VALID));
    expect(code).toBe(0);
    expect(out.split("\n")).toHaveLength(4);
    expect(out).toMatch(/^L1 accepted expires 2027-01-30 — cue for L1 → lesson for L1$/m);
  });

  it("filters by --status, prints --json, and prints just the number with --count", async () => {
    const dir = repo(VALID);
    const pending = await run(["list", "--status", "pending"], dir);
    expect(pending.out).toMatch(/^L2 pending/);
    expect(pending.out.split("\n")).toHaveLength(1);
    const json = await run(["list", "--json", "--status", "accepted"], dir);
    expect(JSON.parse(json.out).map((l: { id: string }) => l.id)).toEqual(["L1"]);
    const count = await run(["list", "--status", "pending", "--count"], dir);
    expect(count.out).toBe("1");
  });

  it("is empty, not an error, with no file", async () => {
    const dir = repo();
    expect((await run(["list", "--count"], dir)).out).toBe("0");
    expect((await run(["list", "--json"], dir)).out).toBe("[]");
    const plain = await run(["list"], dir);
    expect(plain.code).toBe(0);
    expect(plain.out).toMatch(/no lessons yet/);
  });

  it("refuses an unknown status", async () => {
    const { code, err } = await run(["list", "--status", "maybe"], repo(VALID));
    expect(code).toBe(2);
    expect(err).toMatch(/--status is one of pending, accepted, rejected, backlog/);
  });
});
