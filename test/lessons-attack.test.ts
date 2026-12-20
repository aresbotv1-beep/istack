import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
  return `  - {id: L${id}, status: ${status}, cue: c, lesson: l, evidence: e, added: 2028-01-01, expires: 2028-03-01, confirmed: []${accepted}${extra}}\n`;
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

  it("refuses cleanly while a live process holds the lock, and leaves the file alone", () => {
    const cwd = dir();
    const path = file(cwd, "held.yml", [row(1, "pending")]);
    const before = readFileSync(path, "utf8");
    writeFileSync(`${path}.lock`, `${process.pid}\n`);
    const r = runWith(
      [
        "add",
        "--file",
        "held.yml",
        "--today",
        "2028-02-01",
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
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/another istack lessons command is changing held\.yml/);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(existsSync(`${path}.lock`)).toBe(true);
  });

  it("takes over a lock left by a process that has exited", () => {
    const cwd = dir();
    const path = file(cwd, "stale.yml", [row(1, "pending")]);
    writeFileSync(`${path}.lock`, "2147483646\n");
    const r = runWith(
      [
        "add",
        "--file",
        "stale.yml",
        "--today",
        "2028-02-01",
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
    expect(r.code, r.err).toBe(0);
    expect(lessonsOf(path).map((l) => l.id)).toEqual(["L1", "L2"]);
    expect(existsSync(`${path}.lock`)).toBe(false);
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
      ["sort", "L1", "accepted", "--file", "first.yml", "--today", "2028-02-01"],
      cwd,
    );
    expect(first.code).toBe(0);
    expect(lessonsOf(path)[0]).toMatchObject({ accepted: "2028-02-01", expires: "2028-04-01" });
    const late = await run(
      ["sort", "L2", "accepted", "--file", "first.yml", "--today", "2028-03-02"],
      cwd,
    );
    expect(late.code).toBe(1);
    expect(late.err).toMatch(/L2 expired on 2028-03-01/);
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
      ["add", "--cue", "c", "--lesson", "l", "--evidence", "e", "--today", "2028-02-01"],
      cwd,
    );
    expect(r.code).toBe(1);
    expect(r.err).toMatch(
      /docs\/factory\/lessons\.yaml is a symlink; .* will not write through it/,
    );
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe(before);
    expect((await run(["check", "--today", "2028-02-01"], cwd)).code).toBe(0);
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
