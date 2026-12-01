import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ownSid, sessionLookupProblem, setSessionTools } from "../../src/machine/sessions.js";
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
