import { z } from "zod";

export const LESSONS_PATH = "docs/factory/lessons.yaml";
export const STATUSES = ["pending", "accepted", "rejected", "backlog"] as const;
export type LessonStatus = (typeof STATUSES)[number];
export const SORT_STATUSES = ["accepted", "rejected", "backlog"] as const;
export type SortStatus = (typeof SORT_STATUSES)[number];

/** A waiting lesson expires this many days after it was added. */
export const PENDING_DAYS = 30;
/** An accepted lesson expires this many days after it was accepted or last confirmed. */
export const ACCEPTED_DAYS = 60;
/** More accepted lessons than this fails `istack lessons check`. */
export const MAX_ACCEPTED = 20;

/** True for a real calendar day written YYYY-MM-DD ("2027-02-30" is false). */
export function isDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

/** Days since 1970-01-01 (UTC) for a YYYY-MM-DD day: compare these, never formatted strings. */
export function dayNumber(day: string): number {
  return Date.parse(`${day}T00:00:00Z`) / 86_400_000;
}

/** Whole calendar days, in UTC, so no time zone or daylight-saving change can move the result. */
export function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

const ID = /^L[1-9]\d*$/;
/** The number in an id ("L12" is 12). */
export const idNumber = (id: string): number => Number(id.slice(1));

const day = z.string().refine(isDay, "a real day written YYYY-MM-DD");
// Evidence is checked by rule, not by schema, so a missing line is reported as such by name.
const evidence = z.string().optional();

// Shape only. The rules that read across fields or lessons (a rejected lesson's reason, a
// duplicate id) live in lessons.ts so they run even when another field is malformed.
export const lessonSchema = z.strictObject({
  id: z
    .string()
    .regex(ID, "ids are L1, L2, L3, …")
    .refine((id) => !ID.test(id) || idNumber(id) <= Number.MAX_SAFE_INTEGER, {
      message: `ids stop at L${Number.MAX_SAFE_INTEGER}`,
    }),
  status: z.enum(STATUSES, { error: `status is one of ${STATUSES.join(", ")}` }),
  cue: z.string().trim().min(1, "say when the lesson applies"),
  lesson: z.string().trim().min(1, "say what to do"),
  evidence,
  added: day,
  /** The day the lesson was first accepted. Set once; later acceptances never renew expiry. */
  accepted: day.optional(),
  expires: day,
  confirmed: z.array(z.strictObject({ on: day, evidence })).default([]),
  reason: z.string().optional(),
});

export const lessonsFileSchema = z.strictObject({ lessons: z.array(lessonSchema).default([]) });

export type Lesson = z.infer<typeof lessonSchema>;
