/**
 * Data for the Overblik top (2026-11-29, designed on a canvas first):
 * the whole learning graph, the card / memory statistics, and the per-week
 * rows of the block timeline. React-free.
 *
 * Absent is never zero: a concept with no memory row and no evidence is
 * "unknown"; a failed fetch is `null`, never an empty graph or "0 due".
 */
import { supabasePublic } from "../../supabase";
import { nodeUserId } from "../../nodeUser";
import { filterStillDue, fetchLearnState } from "../api";
import type { LrMemoryState } from "../types";
import type { PerfState } from "../pensum/pensumData";
import { BLOCK, todayCph, type TermWeek } from "./frontData";

// ── the whole graph ──────────────────────────────────────────────────────────

export interface MapNode {
  id: string;
  course: number;
  title: string;
  importance: number;
  state: PerfState;
  due: boolean;
  heat: number;
}

export interface MapCourse { cId: number; label: string; n: number; pensum: boolean; }

export interface LearningGraph {
  nodes: MapNode[];
  links: { source: string; target: string }[];
  courses: MapCourse[];
}

/** Short names for the constellation labels; anything new falls back to lr_course.title. */
const SHORT: Record<number, string> = {
  1: "Sandsynlighed", 2: "Lineær algebra", 3: "DBMS", 4: "PGM", 5: "Prob. robotics", 6: "Kalkulus",
  7: "Machine learning", 8: "Modern C", 9: "Deep learning", 10: "Computer vision", 11: "AD (CLRS)",
  12: "VR", 13: "HQP-bogen", 14: "Med. fysiologi", 15: "Game engine arch.",
  16: "AADS · pensum", 17: "HQP · pensum", 18: "HPPS · pensum",
};
export const PENSUM_IDS = new Set([16, 17, 18]);

/** PostgREST caps a response at 1000 rows: page through. */
async function all<T>(table: string, cols: string, filter?: (q: any) => any): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    let q = supabasePublic.from(table).select(cols).range(from, from + 999);
    if (filter) q = filter(q);
    const { data, error } = await q;
    if (error) throw error;
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < 1000) return out;
  }
}

/** A review card's state: α+β ≥ 3 is the floor for a judgement (same as the
 *  Stats board and the pensum graph); below it the concept stays unknown. */
export function memoryState(m: Pick<LrMemoryState, "value_alpha" | "value_beta"> | undefined): PerfState {
  if (!m) return "unknown";
  const a = Number(m.value_alpha), b = Number(m.value_beta);
  if (a + b < 3) return "unknown";
  const s = a / (a + b);
  return s >= 0.75 ? "good" : s >= 0.4 ? "mixed" : "lacking";
}

export interface CardStats {
  due: number;                       // still due now (verdict minus what was answered since)
  dueByCourse: [string, number][];
  heatAvg: number;
  heatHist: number[];                // 10 bins, cold → hot
  warm: number;
  cold: number;
  withMemory: number;
  masteredPct: number | null;        // share of judged concepts that sit
  stabilityMedian: number | null;
  reviewed7d: number;
}

export interface OverblikData { graph: LearningGraph; cards: CardStats | null; }

export async function fetchOverblik(): Promise<OverblikData> {
  const uid = await nodeUserId();
  const [courses, topics, concepts, prereqs, mems, verdict] = await Promise.all([
    all<{ c_id: number; title: string }>("lr_course", "c_id,title"),
    all<{ t_id: number; c_id: number }>("lr_topic", "t_id,c_id"),
    all<{ concept_id: string; t_id: number; title: string; importance: number | null }>(
      "lr_concept", "concept_id,t_id,title,importance"),
    all<{ prereq_id: string; concept_id: string }>("lr_concept_prereq", "prereq_id,concept_id"),
    all<LrMemoryState>("lr_memory_state",
      "concept_id,value_alpha,value_beta,heat,stability_days,last_reviewed", (q) => q.eq("user_id", uid)),
    fetchLearnState().catch(() => null),
  ]);

  const courseOfTopic = new Map(topics.map((t) => [t.t_id, t.c_id]));
  const mem = new Map(mems.map((m) => [m.concept_id, m]));
  const dueList = verdict?.due_concepts ? filterStillDue(verdict.due_concepts, Object.fromEntries(mem)) : null;
  const dueSet = new Set((dueList ?? []).map((d) => d.concept_id));

  const nodes: MapNode[] = [];
  for (const c of concepts) {
    const course = courseOfTopic.get(c.t_id);
    if (course == null) continue;
    const m = mem.get(c.concept_id);
    nodes.push({
      id: c.concept_id, course, title: c.title, importance: Number(c.importance ?? 0),
      state: memoryState(m), due: dueSet.has(c.concept_id), heat: Number(m?.heat ?? 0),
    });
  }
  const known = new Set(nodes.map((n) => n.id));
  const links = prereqs
    .filter((p) => known.has(p.prereq_id) && known.has(p.concept_id))
    .map((p) => ({ source: p.prereq_id, target: p.concept_id }));

  const count = new Map<number, number>();
  for (const n of nodes) count.set(n.course, (count.get(n.course) ?? 0) + 1);
  const mapCourses: MapCourse[] = courses
    .filter((c) => (count.get(c.c_id) ?? 0) > 0)
    .map((c) => ({ cId: c.c_id, label: SHORT[c.c_id] ?? c.title, n: count.get(c.c_id)!, pensum: PENSUM_IDS.has(c.c_id) }));

  // ── card statistics ──
  let cards: CardStats | null = null;
  if (mems.length) {
    const label = new Map(mapCourses.map((c) => [c.cId, c.label]));
    const courseOf = new Map(nodes.map((n) => [n.id, n.course]));
    const byCourse = new Map<string, number>();
    for (const id of dueSet) {
      const l = label.get(courseOf.get(id) ?? -1) ?? "Andet";
      byCourse.set(l, (byCourse.get(l) ?? 0) + 1);
    }
    const heats = mems.map((m) => Number(m.heat ?? 0));
    const hist = Array<number>(10).fill(0);
    for (const h of heats) hist[Math.min(9, Math.max(0, Math.floor(h * 10)))] += 1;
    const judged = mems.map(memoryState).filter((s) => s !== "unknown");
    const stab = mems.map((m) => m.stability_days).filter((s): s is number => s != null).sort((a, b) => a - b);
    const now = Date.now();
    cards = {
      due: dueSet.size,
      dueByCourse: [...byCourse.entries()].sort((a, b) => b[1] - a[1]),
      heatAvg: heats.reduce((a, b) => a + b, 0) / heats.length,
      heatHist: hist,
      warm: heats.filter((h) => h >= 0.5).length,
      cold: heats.filter((h) => h < 0.5).length,
      withMemory: mems.length,
      masteredPct: judged.length ? Math.round((100 * judged.filter((s) => s === "good").length) / judged.length) : null,
      stabilityMedian: stab.length ? stab[Math.floor(stab.length / 2)] : null,
      reviewed7d: mems.filter((m) => m.last_reviewed && now - Date.parse(m.last_reviewed) < 7 * 86_400_000).length,
    };
    if (!dueList) cards.due = NaN; // no verdict row yet: "ingen dom", not 0
  }
  return { graph: { nodes, links, courses: mapCourses }, cards };
}

// ── timeline rows: teaching weeks, one merged break row, the exam week ──────

export interface TimelineRow {
  key: string;
  label: string;
  start: string;   // monday
  end: string;     // last day covered (sunday)
  kind: TermWeek["kind"];
  n: number | null;
  current: boolean;
  past: boolean;
}

export function timelineRows(weeks: TermWeek[]): TimelineRow[] {
  const rows: TimelineRow[] = [];
  for (const w of weeks) {
    const end = addDays(w.monday, 6);
    const prev = rows[rows.length - 1];
    if (w.kind === "break" && prev?.kind === "break") {
      prev.end = end; prev.current ||= w.current; prev.past = w.past;
      continue;
    }
    rows.push({
      key: w.monday, start: w.monday, end, kind: w.kind, n: w.n, current: w.current, past: w.past,
      label: w.kind === "break" ? "Jul" : w.kind === "exam" ? "Eksamen" : `U${w.n}`,
    });
  }
  return rows;
}

function addDays(ymd: string, n: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + n * 86_400_000).toISOString().slice(0, 10);
}

/** "27/11" */
export function dm(ymd: string): string {
  const [, m, d] = ymd.split("-").map(Number);
  return `${d}/${m}`;
}

/** Deadline titles are written for PathFinder ("AADS Assignment 4 — ONSDAG (+ evt. …)"):
 *  the timeline shows the core only — course prefix, dash-tail and parentheses dropped. */
export function shortTitle(t: string): string {
  return t.replace(/^(AADS|HQP|VR)\b[:\s]*/i, "").split(/\s+[—–-]\s+|\s*\(/)[0].trim();
}

export const TEACHING_WEEKS = (weeks: TermWeek[]) => weeks.filter((w) => w.kind === "week").length;
export const DAYS_TO = (ymd: string) =>
  Math.max(0, Math.round((Date.parse(ymd) - Date.parse(todayCph())) / 86_400_000));
export { BLOCK };
