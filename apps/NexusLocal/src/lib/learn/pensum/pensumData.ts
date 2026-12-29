/**
 * Pensum — the weekly curriculum graph per course (LearnAndRetain
 * `pipeline/course_week`, 2026-11-27). Pure data + one fetch; React-free.
 *
 * Curriculum = what is in the course folder. Each course has its OWN
 * `lr_course` ("AADS — pensum" c16, "HQP — pensum" c17, "HPPS — pensum" c18),
 * one `lr_topic` per week ("AADS W01"), concepts `<prefix>-wNN-<slug>` — `cw-aads`,
 * `cw-hqp`, and plain `hpps` for HPPS (built 2026-12-19 from the public course
 * repo; its concepts may take Modern C `mc-*` concepts as prerequisites, shown
 * as "ModC" bridges, never as nodes of the week graph).
 * Deliberately separate from the book paths in courses.ts (CLRS `ad-*`, the
 * HQP-book `hqp-*`, Modern C) — those stay on the Kursus tab.
 *
 * Performance per concept comes from `lr_concept_evidence` (dojo /review
 * verdicts, lesson gate results) and `lr_memory_state` when review cards
 * exist. **Absent is not zero:** a concept with no evidence is UNKNOWN —
 * never painted as weak.
 */
import { supabasePublic } from "../../supabase";

const USER = "default";
export const CONCEPT_MODULE = "https://claude.ai/artifact/S6hEV5gKZG7SkvcYJWnVGf";

export interface PensumCourse {
  key: "aads" | "hqp" | "hpps";
  cId: number;
  /** Concept-id namespace: `<prefix>-wNN-<slug>`. */
  prefix: string;
  label: string;
  title: string;
  /** No course folder yet — infrastructure only. */
  pending?: string;
}

export const PENSUM_COURSES: PensumCourse[] = [
  { key: "aads", cId: 16, prefix: "cw-aads", label: "AADS", title: "Advanced Algorithms and Data Structures" },
  { key: "hqp", cId: 17, prefix: "cw-hqp", label: "HQP", title: "Hybrid Quantum Programming" },
  { key: "hpps", cId: 18, prefix: "hpps", label: "HPPS", title: "High Performance Programming and Systems" },
];

export type PerfState = "good" | "mixed" | "lacking" | "unknown";

export interface Evidence {
  source: string;   // dojo | gate | test | memory
  ref: string;
  verdict: string;
  score: number;    // 0..1
  at: string;
}

export interface PensumConcept {
  id: string;
  week: number;
  title: string;
  kind: string | null;
  description: string | null;
  source: string | null;
  evidence: Evidence[];
  state: PerfState;
  score: number | null;
}

export interface PensumWeek {
  week: number;
  lesson: { title: string; url: string; status: string } | null;
  dojo: { project: string; title: string | null; status: string; level: string | null }[];
}

/** A prerequisite from another Learn path (HPPS → Modern C), keyed in
 *  `PensumData.bridges` by the course concept that builds on it. */
export interface BridgePrereq { id: string; title: string; label: string; }

export interface PensumData {
  concepts: PensumConcept[];
  edges: [string, string][];   // [prereq, dependent]
  bridges: Record<string, BridgePrereq[]>;
  weeks: PensumWeek[];
}

/** Newest evidence dominates: weights halve per step back in time. A later
 *  miss must be able to reopen a concept one old success "closed" — the same
 *  rule the dojo's ability model uses (newest verdict decides). */
export function conceptState(ev: Evidence[]): { state: PerfState; score: number | null } {
  if (!ev.length) return { state: "unknown", score: null };
  const sorted = [...ev].sort((a, b) => b.at.localeCompare(a.at));
  let w = 1, num = 0, den = 0;
  for (const e of sorted) { num += w * e.score; den += w; w /= 2; }
  const score = num / den;
  return { state: score >= 0.75 ? "good" : score >= 0.4 ? "mixed" : "lacking", score };
}

export function weekOfTopic(title: string): number | null {
  const m = title.match(/W(\d+)/i);
  return m ? Number(m[1]) : null;
}

/** PostgREST caps every response at 1000 rows and says nothing: HPPS passed 1000
 *  prereq edges and the bare select silently dropped the rest. Page with a stable
 *  order until a short page. `make` must build a FRESH query each call. */
const PAGE = 1000;
type Page = { data: Record<string, unknown>[] | null; error: unknown };
async function allRows(make: () => { range: (from: number, to: number) => PromiseLike<Page> }): Promise<Page> {
  const data: Record<string, unknown>[] = [];
  for (let from = 0; ; from += PAGE) {
    const r = await make().range(from, from + PAGE - 1);
    if (r.error) return { data: null, error: r.error };
    data.push(...(r.data ?? []));
    if ((r.data ?? []).length < PAGE) return { data, error: null };
  }
}

export async function fetchPensum(course: PensumCourse): Promise<PensumData> {
  const pref = `${course.prefix}-%`;
  const topics = await supabasePublic.from("lr_topic").select("t_id,title").eq("c_id", course.cId);
  if (topics.error) throw topics.error;
  const tIds = (topics.data ?? []).map((t) => t.t_id as number);
  const weekOf = new Map((topics.data ?? []).map((t) => [t.t_id as number, weekOfTopic(t.title as string)]));

  const [cs, es, ev, mem, les, dojo] = await Promise.all([
    tIds.length
      ? allRows(() => supabasePublic.from("lr_concept")
          .select("concept_id,t_id,title,item_type,description,source_ref").in("t_id", tIds)
          .order("concept_id"))
      : Promise.resolve({ data: [], error: null }),
    allRows(() => supabasePublic.from("lr_concept_prereq").select("prereq_id,concept_id")
      .like("concept_id", pref).order("concept_id").order("prereq_id")),
    supabasePublic.from("lr_concept_evidence").select("concept_id,source,ref,verdict,score,at")
      .eq("user_id", USER).like("concept_id", pref),
    allRows(() => supabasePublic.from("lr_memory_state").select("concept_id,value_alpha,value_beta,last_reviewed")
      .eq("user_id", USER).like("concept_id", pref).order("concept_id")),
    supabasePublic.from("lr_materials").select("title,url,status,chapter_prefix")
      .eq("course_id", course.cId).eq("kind", "lesson"),
    supabasePublic.from("dojo_projects").select("project,title,status,level,concepts,updated_at")
      .eq("user_id", USER).eq("track", course.key),
  ]);
  for (const r of [cs, es, ev, mem, les, dojo]) if (r.error) throw r.error;

  const byConcept = new Map<string, Evidence[]>();
  for (const e of ev.data ?? []) {
    const list = byConcept.get(e.concept_id as string) ?? [];
    list.push({ source: e.source, ref: e.ref, verdict: e.verdict, score: Number(e.score), at: e.at });
    byConcept.set(e.concept_id as string, list);
  }
  // Review cards, when they exist, are evidence too — but only with enough
  // behind them (α+β ≥ 3), the same floor the Stats board uses.
  for (const m of mem.data ?? []) {
    const a = Number(m.value_alpha), b = Number(m.value_beta);
    if (a + b < 3 || !m.last_reviewed) continue;
    const list = byConcept.get(m.concept_id as string) ?? [];
    list.push({ source: "memory", ref: "review", verdict: `${Math.round((100 * a) / (a + b))} %`,
                score: a / (a + b), at: m.last_reviewed as string });
    byConcept.set(m.concept_id as string, list);
  }

  const concepts: PensumConcept[] = (cs.data ?? []).map((c) => {
    const evidence = byConcept.get(c.concept_id as string) ?? [];
    const { state, score } = conceptState(evidence);
    return {
      id: c.concept_id as string,
      week: weekOf.get(c.t_id as number) ?? 0,
      title: c.title as string,
      kind: (c.item_type as string) ?? null,
      description: (c.description as string) ?? null,
      source: (c.source_ref as string) ?? null,
      evidence, state, score,
    };
  }).sort((a, b) => a.week - b.week || a.id.localeCompare(b.id));

  const known = new Set(concepts.map((c) => c.id));
  const allEdges = (es.data ?? [])
    .map((e) => [e.prereq_id as string, e.concept_id as string] as [string, string]);
  const edges = allEdges.filter(([a, b]) => known.has(a) && known.has(b));

  // Prereqs outside the course (HPPS → Modern C `mc-*`) are not week-graph
  // nodes; they ride along on the concept that builds on them.
  const outside = allEdges.filter(([a, b]) => !known.has(a) && known.has(b));
  const bridges: Record<string, BridgePrereq[]> = {};
  if (outside.length) {
    const ids = [...new Set(outside.map(([a]) => a))];
    const t = await supabasePublic.from("lr_concept").select("concept_id,title").in("concept_id", ids);
    if (t.error) throw t.error;
    const title = new Map((t.data ?? []).map((r) => [r.concept_id as string, r.title as string]));
    for (const [a, b] of outside) {
      if (!title.has(a)) continue; // dangling: say nothing rather than invent
      (bridges[b] ??= []).push({ id: a, title: title.get(a)!, label: a.startsWith("mc-") ? "ModC" : a.split("-")[0] });
    }
  }

  const weekNums = [...new Set(concepts.map((c) => c.week))].sort((a, b) => a - b);
  const lessonOf = (n: number) => {
    const key = `${course.key}-w${String(n).padStart(2, "0")}`;
    const row = (les.data ?? []).find((l) => String(l.url ?? "").endsWith(`lesson=${key}`));
    return row ? { title: row.title as string, url: row.url as string, status: row.status as string } : null;
  };
  const dojoOf = (n: number) => (dojo.data ?? [])
    .filter((d) => {
      // Any concept list counts: archetype projects carry {mastered, stretch},
      // /practice session projects {targets, support}.
      const ids: string[] = Object.values((d.concepts ?? {}) as Record<string, unknown>)
        .flatMap((v) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []));
      return ids.some((id) => id.startsWith(`${course.prefix}-w${String(n).padStart(2, "0")}-`));
    })
    .map((d) => ({ project: d.project as string, title: (d.title as string) ?? null,
                   status: d.status as string, level: (d.level as string) ?? null }));

  return { concepts, edges, bridges, weeks: weekNums.map((n) => ({ week: n, lesson: lessonOf(n), dojo: dojoOf(n) })) };
}

// ── layout: weeks are horizontal bands stacked top→bottom; inside a week,
//    rows by prerequisite depth (a chain reads downward, the week stays narrow).
//    Width follows the broadest row, not the longest chain — and new weeks
//    extend the page downward, the direction this page already scrolls.

export interface NodePos { x: number; y: number; }
export const NODE_W = 156;
export const NODE_H = 52;
const COL_GAP = 16;
const ROW_GAP = 30;
const WEEK_GAP = 44;
export const BAND_HEAD = 26;
const MAX_PER_ROW = 5;

export function layoutPensum(concepts: PensumConcept[], edges: [string, string][]) {
  const weekOf = new Map(concepts.map((c) => [c.id, c.week]));
  const preds = new Map<string, string[]>();
  for (const [a, b] of edges) preds.set(b, [...(preds.get(b) ?? []), a]);

  const depth = new Map<string, number>();
  const d = (id: string, seen = new Set<string>()): number => {
    if (depth.has(id)) return depth.get(id)!;
    if (seen.has(id)) return 0; // cycles are rejected upstream; never loop here
    seen.add(id);
    const same = (preds.get(id) ?? []).filter((p) => weekOf.get(p) === weekOf.get(id));
    const v = same.length ? 1 + Math.max(...same.map((p) => d(p, seen))) : 0;
    depth.set(id, v);
    return v;
  };
  concepts.forEach((c) => d(c.id));

  // Independent sub-graphs inside a week (AADS week 2 = LP ⫽ randomized
  // algorithms) stay together left-to-right instead of interleaving per row.
  const parent = new Map(concepts.map((c) => [c.id, c.id]));
  const find = (x: string): string => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x)!)), parent.get(x)!));
  for (const [a, b] of edges) if (weekOf.get(a) === weekOf.get(b)) parent.set(find(a), find(b));
  const compOrder = new Map<string, number>();
  concepts.forEach((c) => { const r = find(c.id); if (!compOrder.has(r)) compOrder.set(r, compOrder.size); });
  const comp = (id: string) => compOrder.get(find(id)) ?? 0;

  const weeks = [...new Set(concepts.map((c) => c.week))].sort((a, b) => a - b);
  const pos = new Map<string, NodePos>();
  const bands: { week: number; y0: number; y1: number }[] = [];
  const rows: { y: number; ids: string[] }[] = [];
  let y = 0;
  let maxCols = 1;
  for (const w of weeks) {
    const inWeek = concepts.filter((c) => c.week === w);
    const y0 = y;
    y += BAND_HEAD;
    const levels = Math.max(...inWeek.map((c) => depth.get(c.id) ?? 0)) + 1;
    for (let lv = 0; lv < levels; lv++) {
      const level = inWeek.filter((c) => (depth.get(c.id) ?? 0) === lv);
      // order by the mean column of placed prerequisites (one barycentre pass)
      const bary = (c: PensumConcept) => {
        const xs = (preds.get(c.id) ?? []).map((p) => pos.get(p)?.x).filter((v): v is number => v != null);
        return xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : Infinity;
      };
      level.sort((a, b) => comp(a.id) - comp(b.id) || bary(a) - bary(b) || a.id.localeCompare(b.id));
      for (let i = 0; i < level.length; i += MAX_PER_ROW) {
        const chunk = level.slice(i, i + MAX_PER_ROW);
        maxCols = Math.max(maxCols, chunk.length);
        chunk.forEach((c, j) => pos.set(c.id, { x: j * (NODE_W + COL_GAP), y }));
        rows.push({ y, ids: chunk.map((c) => c.id) });
        y += NODE_H + ROW_GAP;
      }
    }
    y -= ROW_GAP;
    bands.push({ week: w, y0, y1: y });
    y += WEEK_GAP;
  }
  const width = maxCols * NODE_W + (maxCols - 1) * COL_GAP;
  // centre each row under the widest one
  for (const r of rows) {
    const rowW = r.ids.length * NODE_W + (r.ids.length - 1) * COL_GAP;
    const off = (width - rowW) / 2;
    for (const id of r.ids) pos.get(id)!.x += off;
  }
  return { pos, bands, width, height: Math.max(0, y - WEEK_GAP) };
}
