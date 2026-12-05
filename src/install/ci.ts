import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { ISTACK_CI_CHECKS, PR_STEP_TEMPLATE, RECEIPT_BODY_STEP_TEMPLATE } from "../ci-checks.js";

const PR_ACTIVITY = ["opened", "edited", "synchronize", "reopened"];

/** Check the local setup only. The watcher verifies that GitHub ran the jobs. */
export function missingPrChecks(root: string): string[] {
  const github = join(root, ".github");
  const workflows = join(github, "workflows");
  const found = new Set<string>();
  if (!lstatSync(github, { throwIfNoEntry: false })?.isDirectory()) return [...ISTACK_CI_CHECKS];
  if (!lstatSync(workflows, { throwIfNoEntry: false })?.isDirectory()) return [...ISTACK_CI_CHECKS];
  for (const entry of readdirSync(workflows, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.ya?ml$/.test(entry.name)) continue;
    const workflow = parseDocument(readFileSync(join(workflows, entry.name), "utf8"));
    if (workflow.errors.length > 0) continue;
    const types = workflow.getIn(["on", "pull_request", "types"], true);
    if (
      !isSeq(types) ||
      !PR_ACTIVITY.every((event) =>
        types.items.some((item) => isScalar(item) && item.value === event),
      )
    ) {
      continue;
    }
    const jobs = workflow.get("jobs");
    if (!isMap(jobs)) continue;
    for (const job of jobs.items) {
      if (!isMap(job.value)) continue;
      const name = job.value.get("name");
      const firstStep = job.value.getIn(["steps", 0], true);
      if (
        typeof name === "string" &&
        isMap(firstStep) &&
        firstStep.get("name") === PR_STEP_TEMPLATE &&
        (name !== "istack/receipts" ||
          job.value.getIn(["steps", 2, "name"]) === RECEIPT_BODY_STEP_TEMPLATE)
      ) {
        found.add(name);
      }
    }
  }
  return ISTACK_CI_CHECKS.filter((name) => !found.has(name));
}
