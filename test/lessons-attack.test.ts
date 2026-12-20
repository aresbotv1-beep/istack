import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { runCli } from "../src/cli.js";
import { type LessonsDeps, runLessonsCli } from "../src/lessons/cli.js";

// Findings F1–F10 from the HL-4 attack review. Each test reproduces one finding.

const CLI = fileURLToPath(new URL("../dist/bin/istack.js", import.meta.url));
const STACK = /\n\s+at /;

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { cwd: "", out: (l: string) => out.push(l), err: (l: string) => err.push(l) },
  };
}

async function run(args: string[], cwd: string) {
  const o = io();
  const code = await runCli(["lessons", ...args], { ...o.io, cwd, env: {} });
  return { code, out: o.out.join("\n"), err: o.err.join("\n") };
}

function runWith(args: string[], cwd: string, deps: LessonsDeps) {
  const o = io();
  const code = runLessonsCli(args, { ...o.io, cwd }, deps);
  return { code, out: o.out.join("\n"), err: o.err.join("\n") };
}

const dir = () => mkdtempSync(join(tmpdir(), "istack-lessons-attack-"));

function row(id: string | number, status: string, extra = ""): string {
  const accepted = status === "accepted" ? ", accepted: 2028-01-01" : "";
  // Pending lessons expire 30 days after they were added; accepted ones 60 after acceptance.
  const expires = status === "pending" ? "2028-01-31" : "2028-03-01";
  return `  - {id: L${id}, status: ${status}, cue: c, lesson: l, evidence: e, added: 2028-01-01, expires: ${expires}, confirmed: []${accepted}${extra}}\n`;
}

function file(cwd: string, name: string, rows: string[]): string {
  const path = join(cwd, name);
  writeFileSync(path, `lessons:\n${rows.join("")}`);
  return path;
}

const lessonsOf = (path: string) =>
  parse(readFileSync(path, "utf8")).lessons as Array<Record<string, unknown>>;

function cli(
  cwd: string,
  args: string[],
): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "lessons", ...args], { cwd });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

describe("F1: concurrent writes never lose a lesson", () => {
  it("six adds at once give six distinct ids, or a clean refusal", async () => {
    if (!existsSync(CLI)) throw new Error(`${CLI} is missing: run npm run build before npm test`);
    const cwd = dir();
    const rows = Array.from({ length: 100 }, (_, i) => row(i + 1, "backlog"));
    const path = file(cwd, "race.yml", rows);
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        cli(cwd, [
          "add",
          "--file",
          "race.yml",
          "--today",
          "2028-02-01",
          "--cue",
          `c${i}`,
          "--lesson",
          "l",
          "--evidence",
          "e",
        ]),
      ),
    );
    const added = results.filter((r) => r.code === 0);
    for (const r of results) if (r.code !== 0) expect(r.err).toMatch(/another istack lessons/);
    const pending = lessonsOf(path).filter((l) => l.status === "pending");
    expect(pending).toHaveLength(added.length);
    expect(new Set(pending.map((l) => l.id)).size).toBe(added.length);
    expect(added.length).toBe(6);
    expect(existsSync(`${path}.lock`)).toBe(false);
  }, 20_000);

  // N1: a lock is never taken over, whatever it holds. Writes are rare, so a leftover lock costs a
  // person one delete; an automatic takeover let two writers both commit (one lesson lost).
  it("waits on any existing lock, then refuses and leaves both the lock and the file alone", () => {
    const kinds: Record<string, (lock: string) => void> = {
      "live pid": (lock) => writeFileSync(lock, `${process.pid}\n`),
      "dead pid": (lock) => writeFileSync(lock, "2147483646\n"),
      garbage: (lock) => writeFileSync(lock, "not a pid"),
      empty: (lock) => writeFileSync(lock, ""),
      directory: (lock) => mkdirSync(lock),
      "dangling symlink": (lock) => symlinkSync("/nonexistent/istack-lock", lock),
    };
    for (const [kind, make] of Object.entries(kinds)) {
      const cwd = dir();
      const path = file(cwd, "held.yml", [row(1, "pending")]);
      const before = readFileSync(path, "utf8");
      make(`${path}.lock`);
      const r = runWith(
        [
          "add",
          "--file",
          "held.yml",
          "--today",
          "2028-01-10",
          "--cue",
          "c",
          "--lesson",
          "l",
          "--evidence",
          "e",
        ],
        cwd,
        { lockWaitMs: 50 },
      );
      expect(r.code, kind).toBe(1);
      expect(r.err, kind).toMatch(
        /another istack lessons command may be running; if none is, delete held\.yml\.lock and retry/,
      );
      expect(readFileSync(path, "utf8"), kind).toBe(before);
      expect(lstatSync(`${path}.lock`), kind).toBeTruthy();
    }
  });
});

describe("F2: anchors and aliases are refused", () => {
  it("refuses a sort that would change two lessons through an alias", async () => {
    const cwd = dir();
    const rows = Array.from({ length: 19 }, (_, i) => row(i + 1, "accepted"));
    rows.push(
      "  - &p {id: L20, status: pending, cue: c, lesson: l, evidence: e, added: 2028-01-01, expires: 2028-03-01, confirmed: []}\n",
      "  - *p\n",
    );
    const path = file(cwd, "alias.yml", rows);
    const before = readFileSync(path, "utf8");
    const sorted = await run(
      ["sort", "L20", "accepted", "--file", "alias.yml", "--today", "2028-02-01"],
      cwd,
    );
    expect(sorted.code).toBe(1);
    expect(sorted.err).toMatch(/anchors and aliases .* are not allowed/);
    expect(readFileSync(path, "utf8")).toBe(before);
    const checked = await run(["check", "--file", "alias.yml", "--today", "2028-02-01"], cwd);
    expect(checked.code).toBe(1);
    expect(checked.err).toMatch(/anchors and aliases/);
  });
});

describe("F3: only confirm renews an accepted lesson", () => {
  it("refuses to accept again a lesson that has expired", async () => {
    const cwd = dir();
    const path = file(cwd, "renew.yml", [row(1, "accepted")]);
    expect(
      (await run(["sort", "L1", "backlog", "--file", "renew.yml", "--today", "2028-03-02"], cwd))
        .code,
    ).toBe(0);
    const again = await run(
      ["sort", "L1", "accepted", "--file", "renew.yml", "--today", "2028-03-02"],
      cwd,
    );
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/L1 expired on 2028-03-01/);
    expect(lessonsOf(path)[0]).toMatchObject({ status: "backlog", expires: "2028-03-01" });
  });

  it("keeps the old expiry when a once-accepted lesson is accepted again", async () => {
    const cwd = dir();
    const path = file(cwd, "back.yml", [row(1, "accepted")]);
    await run(["sort", "L1", "backlog", "--file", "back.yml", "--today", "2028-02-01"], cwd);
    const again = await run(
      ["sort", "L1", "accepted", "--file", "back.yml", "--today", "2028-02-01"],
      cwd,
    );
    expect(again.code).toBe(0);
    expect(lessonsOf(path)[0]).toMatchObject({
      status: "accepted",
      expires: "2028-03-01",
      accepted: "2028-01-01",
    });
  });

  it("records the first acceptance and refuses to accept an expired pending lesson", async () => {
    const cwd = dir();
    const path = file(cwd, "first.yml", [row(1, "pending"), row(2, "pending")]);
    const first = await run(
      ["sort", "L1", "accepted", "--file", "first.yml", "--today", "2028-01-20"],
      cwd,
    );
    expect(first.code).toBe(0);
    expect(lessonsOf(path)[0]).toMatchObject({ accepted: "2028-01-20", expires: "2028-03-20" });
    const late = await run(
      ["sort", "L2", "accepted", "--file", "first.yml", "--today", "2028-02-01"],
      cwd,
    );
    expect(late.code).toBe(1);
    expect(late.err).toMatch(/L2 expired on 2028-01-31/);
  });

  it("fails check on an accepted lesson with no acceptance date", async () => {
    const cwd = dir();
    writeFileSync(
      join(cwd, "bare.yml"),
      "lessons:\n  - {id: L1, status: accepted, cue: c, lesson: l, evidence: e, added: 2028-01-01, expires: 2028-03-01}\n",
    );
    const r = await run(["check", "--file", "bare.yml", "--today", "2028-02-01"], cwd);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(
      /L1 \(lessons\.0\) accepted: an accepted lesson needs the day it was first accepted/,
    );
  });
});

describe("F4: the default day is the UTC date", () => {
  const tz = process.env.TZ;
  afterEach(() => {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  });

  it("uses the UTC day even where the local day is still the day before", () => {
    process.env.TZ = "America/New_York";
    const cwd = dir();
    const r = runWith(
      ["add", "--file", "tz.yml", "--cue", "c", "--lesson", "l", "--evidence", "e"],
      cwd,
      {
        now: () => new Date("2028-03-01T04:30:00Z"),
      },
    );
    expect(r.code, r.err).toBe(0);
    expect(lessonsOf(join(cwd, "tz.yml"))[0]).toMatchObject({
      added: "2028-03-01",
      expires: "2028-03-31",
    });
  });
});

describe("F5: never write through a symlink", () => {
  it("refuses to write, keeps the link, and still reads through it for check", async () => {
    const cwd = dir();
    const target = file(cwd, "target.yml", [row(1, "pending")]);
    const before = readFileSync(target, "utf8");
    mkdirSync(join(cwd, "docs/factory"), { recursive: true });
    const link = join(cwd, "docs/factory/lessons.yaml");
    symlinkSync(target, link);
    const r = await run(
      ["add", "--cue", "c", "--lesson", "l", "--evidence", "e", "--today", "2028-01-10"],
      cwd,
    );
    expect(r.code).toBe(1);
    expect(r.err).toMatch(
      /docs\/factory\/lessons\.yaml is a symlink; .* will not write through it/,
    );
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe(before);
    expect((await run(["check", "--today", "2028-01-10"], cwd)).code).toBe(0);
  });
});

describe("F6: plain errors, never a stack", () => {
  it("reports a directory given as the file", async () => {
    const cwd = dir();
    mkdirSync(join(cwd, "dir.yml"));
    const r = await run(["check", "--file", "dir.yml", "--today", "2028-02-01"], cwd);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/could not read dir\.yml/);
    expect(r.err).not.toMatch(STACK);
  });

  it("reports an alias to a missing anchor", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "alias.yml"), "lessons: *missing\n");
    const r = await run(["check", "--file", "alias.yml", "--today", "2028-02-01"], cwd);
    expect(r.code).toBe(1);
    expect(r.err).not.toMatch(STACK);
  });

  it("treats object-prototype names as unknown verbs", async () => {
    for (const verb of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      const r = await run([verb], dir());
      expect(r.code, verb).toBe(2);
      expect(r.err, verb).toMatch(/^usage: istack lessons/);
    }
  });
});

describe("F7: invalid UTF-8 is refused, not rewritten", () => {
  it("fails check and refuses add, leaving the bytes alone", async () => {
    const cwd = dir();
    const path = join(cwd, "bytes.yml");
    const bytes = Buffer.concat([
      Buffer.from(
        'lessons:\n  - {id: L1, status: pending, cue: c, lesson: l, added: 2028-01-01, expires: 2028-03-01, evidence: "',
      ),
      Buffer.from([0xff]),
      Buffer.from('"}\n'),
    ]);
    writeFileSync(path, bytes);
    const checked = await run(["check", "--file", "bytes.yml", "--today", "2028-02-01"], cwd);
    expect(checked.code).toBe(1);
    expect(checked.err).toMatch(/bytes\.yml is not valid UTF-8/);
    const added = await run(
      [
        "add",
        "--file",
        "bytes.yml",
        "--cue",
        "c",
        "--lesson",
        "l",
        "--evidence",
        "e",
        "--today",
        "2028-02-01",
      ],
      cwd,
    );
    expect(added.code).toBe(1);
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });
});

describe("F8: a failed write leaves no temp file or lock", () => {
  it("removes the temp file and the lock when the rename fails", () => {
    const cwd = dir();
    const path = file(cwd, "keep.yml", [row(1, "pending")]);
    const before = readFileSync(path, "utf8");
    const r = runWith(
      [
        "add",
        "--file",
        "keep.yml",
        "--cue",
        "c",
        "--lesson",
        "l",
        "--evidence",
        "e",
        "--today",
        "2028-02-01",
      ],
      cwd,
      {
        rename: () => {
          throw new Error("EPERM: operation not permitted");
        },
      },
    );
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/could not write keep\.yml: EPERM/);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(readdirSync(cwd)).toEqual(["keep.yml"]);
  });
});

describe("F9: ids and dates stay in range", () => {
  it("refuses an id past the largest safe integer", async () => {
    const cwd = dir();
    file(cwd, "big.yml", [row("9007199254740992", "pending")]);
    const r = await run(["check", "--file", "big.yml", "--today", "2028-02-01"], cwd);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/L9007199254740992 \(lessons\.0\) id: ids stop at L9007199254740991/);
  });

  it("refuses to add after the last safe id", async () => {
    const cwd = dir();
    const path = file(cwd, "last.yml", [row("9007199254740991", "backlog")]);
    const before = readFileSync(path, "utf8");
    const r = await run(
      [
        "add",
        "--file",
        "last.yml",
        "--cue",
        "c",
        "--lesson",
        "l",
        "--evidence",
        "e",
        "--today",
        "2028-02-01",
      ],
      cwd,
    );
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/no ids left/);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("refuses a day whose expiry would leave four-digit years", async () => {
    const cwd = dir();
    const r = await run(
      [
        "add",
        "--file",
        "late.yml",
        "--cue",
        "c",
        "--lesson",
        "l",
        "--evidence",
        "e",
        "--today",
        "9999-12-31",
      ],
      cwd,
    );
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/expiry would fall after 9999-12-31/);
    expect(existsSync(join(cwd, "late.yml"))).toBe(false);
  });
});

describe("F10: the first confirmation keeps a comment on the empty list", () => {
  it("keeps '# keep me' in a CRLF file", async () => {
    const cwd = dir();
    const path = join(cwd, "crlf.yml");
    writeFileSync(
      path,
      [
        "lessons:",
        "  - id: L1",
        "    status: accepted",
        "    cue: c",
        "    lesson: l",
        "    evidence: e",
        "    added: 2028-01-01",
        "    accepted: 2028-01-01",
        "    expires: 2028-03-01",
        "    confirmed: [] # keep me",
        "",
      ].join("\r\n"),
    );
    const r = await run(
      ["confirm", "L1", "--evidence", "again", "--file", "crlf.yml", "--today", "2028-02-01"],
      cwd,
    );
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(path, "utf8")).toMatch(/# keep me/);
    expect(lessonsOf(path)[0]?.confirmed).toEqual([{ on: "2028-02-01", evidence: "again" }]);
  });
});

// Re-check findings N2, N4 and N5.

function lesson(fields: Record<string, unknown>): string {
  const base = {
    id: "L1",
    status: "accepted",
    cue: "c",
    lesson: "l",
    evidence: "e",
    added: "2028-01-01",
    accepted: "2028-01-01",
    expires: "2028-03-01",
    confirmed: [],
  };
  return JSON.stringify({ lessons: [{ ...base, ...fields }] });
}

async function checkOne(fields: Record<string, unknown>, today = "2028-02-01") {
  const cwd = dir();
  writeFileSync(join(cwd, "one.yml"), lesson(fields));
  return run(["check", "--file", "one.yml", "--today", today], cwd);
}

describe("N2: check refuses impossible dates", () => {
  it("refuses an acceptance after today or before the lesson was added", async () => {
    const late = await checkOne({ accepted: "2028-04-01", expires: "2028-03-01" });
    expect(late.code).toBe(1);
    expect(late.err).toMatch(/L1: accepted on 2028-04-01, after today \(2028-02-01\)/);
    const early = await checkOne({ added: "2028-01-15", accepted: "2028-01-10" });
    expect(early.code).toBe(1);
    expect(early.err).toMatch(/L1: accepted on 2028-01-10, before it was added on 2028-01-15/);
  });

  it("refuses an accepted expiry more than 60 days after acceptance or the last confirmation", async () => {
    const far = await checkOne({ expires: "9999-12-31" });
    expect(far.code).toBe(1);
    expect(far.err).toMatch(
      /L1: expires 9999-12-31, more than 60 days after 2028-01-01 \(its acceptance or last confirmation\)/,
    );
    const confirmed = [{ on: "2028-01-20", evidence: "again" }];
    expect((await checkOne({ confirmed, expires: "2028-03-20" })).code).toBe(0);
    expect((await checkOne({ confirmed, expires: "2028-03-21" })).code).toBe(1);
  });

  it("refuses a confirmation before acceptance or after today", async () => {
    const r = await checkOne({
      confirmed: [
        { on: "2027-12-31", evidence: "too early" },
        { on: "2028-03-01", evidence: "too late" },
      ],
    });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(
      /L1: confirmation 1 \(2027-12-31\) is before it was accepted on 2028-01-01/,
    );
    expect(r.err).toMatch(/L1: confirmation 2 \(2028-03-01\) is after today \(2028-02-01\)/);
  });

  it("refuses a pending expiry more than 30 days after it was added, and an added day after today", async () => {
    const pending = { status: "pending", accepted: undefined };
    expect((await checkOne({ ...pending, expires: "2028-01-31" }, "2028-01-10")).code).toBe(0);
    const far = await checkOne({ ...pending, expires: "2028-02-01" }, "2028-01-10");
    expect(far.code).toBe(1);
    expect(far.err).toMatch(
      /L1: expires 2028-02-01, more than 30 days after it was added on 2028-01-01/,
    );
    const future = await checkOne({ ...pending, added: "2028-03-01", expires: "2028-03-31" });
    expect(future.code).toBe(1);
    expect(future.err).toMatch(/L1: added on 2028-03-01, after today \(2028-02-01\)/);
  });
});

describe("N4: leftover temp files are removed under the lock", () => {
  it("removes <file>.<pid>.tmp and <file>.<pid>.<hex>.tmp siblings, and nothing else", async () => {
    const cwd = dir();
    file(cwd, "keep.yml", [row(1, "pending")]);
    for (const name of [
      "keep.yml.123.tmp",
      "keep.yml.456.0a1b2c3d.tmp",
      "keep.yml.notes.tmp",
      "other.yml.1.tmp",
    ])
      writeFileSync(join(cwd, name), "left over");
    const r = await run(
      [
        "add",
        "--file",
        "keep.yml",
        "--cue",
        "c",
        "--lesson",
        "l",
        "--evidence",
        "e",
        "--today",
        "2028-01-10",
      ],
      cwd,
    );
    expect(r.code, r.err).toBe(0);
    expect(readdirSync(cwd).sort()).toEqual(["keep.yml", "keep.yml.notes.tmp", "other.yml.1.tmp"]);
  });
});

describe("N5: a write keeps the file's permissions", () => {
  it("keeps a 0600 file at 0600", async () => {
    const cwd = dir();
    const path = file(cwd, "private.yml", [row(1, "pending")]);
    chmodSync(path, 0o600);
    const r = await run(
      [
        "add",
        "--file",
        "private.yml",
        "--cue",
        "c",
        "--lesson",
        "l",
        "--evidence",
        "e",
        "--today",
        "2028-01-10",
      ],
      cwd,
    );
    expect(r.code, r.err).toBe(0);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});
