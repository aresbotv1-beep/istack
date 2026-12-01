import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  linuxMemberStart,
  ownSid,
  psRecent,
  sessionLookupProblem,
  setSessionTools,
} from "../../src/machine/sessions.js";
import { isSlotOf } from "../../src/machine/slots.js";
import { scratchHome } from "./helpers.js";

afterEach(() => setSessionTools(null));

const mac = process.platform === "darwin";

describe("R6-1 the system perl passes its own getsid self-check", () => {
  it.skipIf(!mac)(
    "works with /usr/bin/perl alone, so python3 cannot mask a perl regression",
    () => {
      setSessionTools([["/usr/bin/perl"]]);
      const sid = ownSid();
      expect(sessionLookupProblem()).toBeUndefined();
      expect(sid).toBeGreaterThan(0);
    },
  );
});

describe("R6-2 a slot reached through a symlinked machine directory is not this home's", () => {
  it("refuses another home's slot when <home>/machine is a symlink to it", () => {
    const a = scratchHome();
    const c = scratchHome();
    mkdirSync(join(a, "machine", "slots"), { recursive: true });
    const slotA = join(a, "machine", "slots", "slot-0.lock");
    writeFileSync(slotA, "");
    symlinkSync(join(a, "machine"), join(c, "machine"));
    expect(isSlotOf(join(c, "machine", "slots", "slot-0.lock"), c)).toBe(false);
    expect(isSlotOf(slotA, a)).toBe(true);
  });
});

describe("R8-1 a finished, unreaped process does not hold a slot", () => {
  // /proc/<pid>/stat for pid 4242 in session 4242, started 5000 ticks after boot, in `state`.
  const stat = (state: string) =>
    `4242 (my job) ${state} 1 4242 4242 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 5000 1000 10\n`;

  it("counts a running Linux member but not a zombie (Z) or a dead one (X)", () => {
    expect(linuxMemberStart(stat("S"), 4242)).toBe(5000);
    expect(linuxMemberStart(stat("R"), 4242)).toBe(5000);
    expect(linuxMemberStart(stat("Z"), 4242)).toBeUndefined();
    expect(linuxMemberStart(stat("X"), 4242)).toBeUndefined();
    expect(linuxMemberStart(stat("S"), 4243)).toBeUndefined();
  });

  it("leaves macOS zombies out of the ps candidates", () => {
    const out = [
      "  101 Ss   Tue Dec  1 12:08:05 2026",
      "  102 Z    Tue Dec  1 12:08:05 2026",
      "  103 Zs   Tue Dec  1 12:08:05 2026",
      "  104 R+   Tue Dec  1 12:08:05 2026",
      "",
    ].join("\n");
    expect(psRecent(out, 0)).toEqual([101, 104]);
  });
});
