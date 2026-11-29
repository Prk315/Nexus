/**
 * Data for the Overblik front (2026-11-29): the current BLOCK leads — where
 * each course is in its term, how solid each built week is, and what is due.
 *
 * Pure helpers + two fetches; React-free. Week numbering follows the course
 * folders (Week1 = the week of term start), skipping the Christmas break.
 *
 * Deadlines come from PathFinder's `pf_deadlines`, which is owner-scoped
 * (`auth.uid()`): they are read with the SIGNED-IN client. Without a session
 * the read returns nothing — rendered as "no deadlines shown", never as
 * "nothing due" (absent is not zero). The RLS is deliberately not loosened.
 */
import { supabase } from "../../supabase";

/** The current block. Change these three dates when a new block starts. */
export const BLOCK = {
  label: "Blok 2",
  termStart: "2026-11-16",                       // Monday of course week 1
  breakMondays: ["2026-12-21", "2026-12-28"],     // no teaching
  examMonday: "2027-01-25",                       // exam week
};

const DAY = 86_400_000;

export function todayCph(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Copenhagen" }).format(new Date());
}

function addDays(ymd: string, n: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + n * DAY).toISOString().slice(0, 10);
}

export function daysBetween(a: string, b: string): number {
  const [y1, m1, d1] = a.split("-").map(Number);
  const [y2, m2, d2] = b.split("-").map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / DAY);
}

export interface TermWeek {
  monday: string;
  kind: "week" | "break" | "exam";
  /** Course week number (1-based) for teaching weeks, null otherwise. */
  n: number | null;
  current: boolean;
  past: boolean;
}

export function termWeeks(today: string = todayCph()): TermWeek[] {
  const out: TermWeek[] = [];
  let n = 0;
  for (let mon = BLOCK.termStart; mon <= BLOCK.examMonday; mon = addDays(mon, 7)) {
    const kind = mon === BLOCK.examMonday ? "exam" : BLOCK.breakMondays.includes(mon) ? "break" : "week";
    if (kind === "week") n += 1;
    const sunday = addDays(mon, 6);
    out.push({ monday: mon, kind, n: kind === "week" ? n : null,
               current: today >= mon && today <= sunday, past: sunday < today });
  }
  return out;
}

/** The week a date falls in (index into termWeeks), or -1 outside the block. */
export function weekIndexOf(weeks: TermWeek[], ymd: string): number {
  return weeks.findIndex((w) => ymd >= w.monday && ymd <= addDays(w.monday, 6));
}

export type CourseLabel = "AADS" | "HQP" | "VR";

export interface Deadline {
  id: number;
  title: string;
  due: string;
  done: boolean;
  course: CourseLabel | null;
  inDays: number;
  exam: boolean;
}

const COURSE_RE: [CourseLabel, RegExp][] = [["AADS", /^AADS\b/i], ["HQP", /^HQP\b/i], ["VR", /^VR\b/i]];

/** null = the read failed; [] = no session or nothing in the block. */
export async function fetchDeadlines(): Promise<Deadline[] | null> {
  try {
    const today = todayCph();
    const r = await supabase.from("pf_deadlines").select("id,title,due_date,done")
      .gte("due_date", BLOCK.termStart).lte("due_date", addDays(BLOCK.examMonday, 6))
      .order("due_date", { ascending: true });
    if (r.error) throw r.error;
    return (r.data ?? []).map((d) => {
      const title = String(d.title ?? "");
      const due = String(d.due_date).slice(0, 10);
      return {
        id: d.id as number, title, due, done: !!d.done,
        course: COURSE_RE.find(([, re]) => re.test(title))?.[0] ?? null,
        inDays: daysBetween(today, due),
        exam: /eksamen|exam/i.test(title),
      };
    });
  } catch (e) {
    console.error("[learn] deadlines fetch failed", e);
    return null;
  }
}

/** Short Danish date, e.g. "4. dec". */
export function shortDate(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", timeZone: "UTC" })
    .format(new Date(Date.UTC(y, m - 1, d))).replace(".", "");
}

export function inDaysLabel(n: number): string {
  if (n === 0) return "i dag";
  if (n === 1) return "i morgen";
  if (n < 0) return `${-n} d. siden`;
  return `om ${n} dage`;
}
