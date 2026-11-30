/**
 * The top of the Overblik tab (2026-11-29) — designed on a canvas first, then
 * built: ONE header box of block + card statistics, a timeline of the block on
 * the left, the whole learning graph in the middle, and the three pensum
 * graphs (HPPS, AADS, HQP) stacked at equal height on the right. Every graph
 * is drawn in the concept-map look (ConceptMap3D).
 *
 * Absent is never zero: no session → no deadlines (said so), no verdict row →
 * "—" for due cards, a failed fetch → "—", never a fabricated 0.
 */
import { Suspense, lazy, useEffect, useMemo, useState } from "react";
import { supabase } from "../../supabase";
import { PENSUM_COURSES, fetchPensum, type PensumCourse, type PensumData, type PerfState } from "../pensum/pensumData";
import { BLOCK, fetchDeadlines, inDaysLabel, termWeeks, todayCph, type Deadline } from "./frontData";
import {
  DAYS_TO, TEACHING_WEEKS, dm, fetchOverblik, shortTitle, timelineRows,
  type OverblikData, type TimelineRow,
} from "./overblikData";
import type { CMLabel, CMNode } from "./ConceptMap3D";

const ConceptMap3D = lazy(() => import("./ConceptMap3D"));

const INK = "#1A1A24", FAINT = "#85858F", RED = "#B42318";
const HATCH = "repeating-linear-gradient(135deg,#E4E3DD 0 3px,#F1F0EB 3px 7px)";
const STATE_BG: Record<PerfState, string> = { good: "#0ca30c", mixed: "#fab219", lacking: "#d03b3b", unknown: HATCH };
const SPHERE_DOT: Record<PerfState, string> = { good: "#0ca30c", mixed: "#fab219", lacking: "#d03b3b", unknown: "#8b8b93" };
const COURSE_DOT: Record<string, string> = { AADS: "#4F46E5", HQP: "#C026D3", HPPS: "#0E7490", VR: "#6E6E78" };
const GROUND = "radial-gradient(circle at 50% 46%, #F3F2F5 0%, #E4E3E8 62%, #D3D2D9 100%)";
const BUILT = PENSUM_COURSES.filter((c) => !c.pending);
const STACK = ["hpps", "aads", "hqp"] as const;

type DL = Deadline[] | null | "nosession" | undefined;
type Pensum = Record<string, PensumData | null | undefined>;

/** Everything the Overblik reads, fetched once per Learn page — the header
 *  box sits above every tab, the timeline and graphs only on Overblik. */
export function useOverblikState() {
  const weeks = useMemo(() => termWeeks(), []);
  const rows = useMemo(() => timelineRows(weeks), [weeks]);
  const [deadlines, setDeadlines] = useState<DL>(undefined);
  const [pensum, setPensum] = useState<Pensum>({});
  const [ov, setOv] = useState<OverblikData | null | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    const loadDeadlines = async (signedIn: boolean) => {
      if (!signedIn) { if (alive) setDeadlines("nosession"); return; }
      const d = await fetchDeadlines();
      if (alive) setDeadlines(d);
    };
    supabase.auth.getSession().then(({ data }) => loadDeadlines(!!data.session));
    // signing in from the header menu should fill the deadlines without a reload
    const { data: sub } = supabase.auth.onAuthStateChange((ev, session) => {
      if (ev === "SIGNED_IN" || ev === "SIGNED_OUT") loadDeadlines(!!session);
    });
    for (const c of BUILT) {
      fetchPensum(c)
        .then((d) => alive && setPensum((p) => ({ ...p, [c.key]: d })))
        .catch((e) => { console.error("[learn] overblik pensum fetch failed", e); if (alive) setPensum((p) => ({ ...p, [c.key]: null })); });
    }
    fetchOverblik()
      .then((d) => alive && setOv(d))
      .catch((e) => { console.error("[learn] overblik graph fetch failed", e); if (alive) setOv(null); });
    return () => { alive = false; sub.subscription.unsubscribe(); };
  }, []);

  const cur = weeks.find((w) => w.current);
  return { weeks, rows, deadlines, pensum, ov, cur };
}
export type OverblikState = ReturnType<typeof useOverblikState>;

/** The page header: the block + card statistics, with whatever `right` holds
 *  (the Learn page's view menu) pinned to the far right. */
export function OverblikHeader({ state, right }: { state: OverblikState; right?: React.ReactNode }) {
  return <HeaderBox weeks={state.weeks} cur={state.cur} pensum={state.pensum} ov={state.ov}
                    deadlines={state.deadlines} right={right} />;
}

export function OverblikTop({ state, onOpenPensum }: { state: OverblikState; onOpenPensum: (courseKey: string) => void }) {
  const { rows, deadlines, pensum, ov, cur } = state;
  // the card opens that course's page under Courses (catalog keys = pensum keys)
  const openCourse = (c: PensumCourse) => onOpenPensum(c.key);

  // The row fills what is left of the viewport under the header, so the whole
  // graph is in view without scrolling (--nl-chrome = app bar height, 0 on web).
  return (
    <div className="flex flex-col gap-3 lg:h-[max(520px,calc(100dvh-var(--nl-chrome,0px)-84px))] lg:flex-row">
      <Timeline rows={rows} pensum={pensum} deadlines={deadlines} />
      <BigGraph ov={ov} pensum={pensum} />
      <div className="grid shrink-0 grid-cols-1 gap-3 sm:grid-cols-3 lg:w-[300px] lg:grid-cols-1 lg:grid-rows-3 2xl:w-[340px]">
        {STACK.map((k) => {
          const c = PENSUM_COURSES.find((p) => p.key === k)!;
          return <PensumCard key={k} course={c} data={c.pending ? null : pensum[k]} weekN={cur?.n ?? null}
                             onOpen={() => openCourse(c)} />;
        })}
      </div>
    </div>
  );
}

// ── header ───────────────────────────────────────────────────────────────────

function counts(xs: { state: PerfState }[]): Record<PerfState, number> {
  const r: Record<PerfState, number> = { good: 0, mixed: 0, lacking: 0, unknown: 0 };
  for (const x of xs) r[x.state] += 1;
  return r;
}

function MiniBar({ c, total }: { c: Record<PerfState, number>; total: number }) {
  return (
    <span className="inline-flex h-[5px] w-11 overflow-hidden rounded-[3px]">
      {(["good", "mixed", "lacking", "unknown"] as PerfState[]).filter((s) => c[s] > 0).map((s) => (
        <span key={s} style={{ width: `${Math.max(2, (100 * c[s]) / total)}%`, background: STATE_BG[s] }} />
      ))}
    </span>
  );
}

function Metric({ label, children, title, className = "" }: {
  label: string; children: React.ReactNode; title?: string; className?: string;
}) {
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap ${className}`} title={title}>
      <span className="text-[11px] text-[#62626C]">{label}</span>
      <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold tabular-nums">{children}</span>
    </span>
  );
}

const Sep = ({ className = "" }: { className?: string }) => <span className={`h-4 w-px shrink-0 bg-[#E3E2DC] ${className}`} />;
const dash = <span className="font-normal text-[#85858F]">—</span>;

function heatCol(h: number) {
  const c = [150, 152, 160], hot = [232, 84, 22];
  return `rgb(${c.map((v, i) => Math.round(v + (hot[i] - v) * h)).join(",")})`;
}

function HeaderBox({ weeks, cur, pensum, ov, deadlines, right }: {
  weeks: ReturnType<typeof termWeeks>; cur: ReturnType<typeof termWeeks>[number] | undefined;
  pensum: Pensum; ov: OverblikData | null | undefined; deadlines: DL; right?: React.ReactNode;
}) {
  const dl = Array.isArray(deadlines) ? deadlines : [];
  // the first exam from today on — a past exam row nobody ticked off read as "0 d"
  const firstExam = dl.find((d) => d.exam && !d.done && d.inDays >= 0)?.due ?? BLOCK.examMonday;
  const pc = BUILT.flatMap((c) => pensum[c.key]?.concepts ?? []);
  const pensumReady = BUILT.every((c) => pensum[c.key] !== undefined);
  const graphNodes = ov?.graph.nodes ?? [];
  const gc = counts(graphNodes);
  const cards = ov?.cards;
  const hmax = Math.max(1, ...(cards?.heatHist ?? [1]));
  const dojoNew = new Set(BUILT.flatMap((c) => (pensum[c.key]?.weeks ?? []).flatMap((w) => w.dojo))
    .filter((d) => d.status === "new").map((d) => d.project)).size;
  const next = dl.find((d) => !d.done && d.inDays >= 0);
  const loading = <span className="font-normal text-[#85858F]">…</span>;
  const v = <T,>(x: T | undefined | null, f: (x: T) => React.ReactNode) => (x === undefined ? loading : x === null ? dash : f(x));

  return (
    <header className="flex min-h-[46px] flex-wrap items-center gap-x-3.5 gap-y-1.5 rounded-xl border border-[#E3E2DC] bg-white py-1.5 pl-3.5 pr-1.5 text-[#1A1A24]">
      <span className="whitespace-nowrap text-sm font-bold">
        {cur?.kind === "break" ? "Juleferie" : cur?.kind === "exam" ? "Eksamensuge"
          : cur?.n ? <>Uge {cur.n}<span className="text-[#A0A0AA]">/{TEACHING_WEEKS(weeks)}</span></> : BLOCK.label}
      </span>
      <span className="whitespace-nowrap text-[11px] text-[#62626C]">{DAYS_TO(firstExam)} d til eksamen</span>
      <Sep />
      <Metric label="Pensum">
        {pensumReady ? <>{pc.length}<MiniBar c={counts(pc)} total={Math.max(1, pc.length)} /></> : loading}
      </Metric>
      <Metric label="Graf">
        {v(ov, (o) => <>{(graphNodes.length - gc.unknown).toLocaleString("da-DK")}
          <span className="font-normal text-[#62626C]">/{o.graph.nodes.length.toLocaleString("da-DK")}</span>
          <MiniBar c={gc} total={Math.max(1, graphNodes.length)} /></>)}
      </Metric>
      <Sep />
      <Metric label="Til repetition" title={cards?.dueByCourse.map(([c, n]) => `${c} ${n}`).join(" · ")}>
        {v(ov, () => cards && Number.isFinite(cards.due) ? cards.due : dash)}
      </Metric>
      <Metric label="Varme" title={cards ? `${cards.warm} varme · ${cards.cold} kolde` : undefined}>
        {v(ov, () => cards ? <>{cards.heatAvg.toFixed(2).replace(".", ",")}
          <span className="inline-flex h-3.5 items-end gap-px">
            {cards.heatHist.map((n, i) => (
              <span key={i} className="w-[3px] rounded-[1px]"
                style={{ height: n ? 2 + 12 * Math.sqrt(n / hmax) : 0, background: heatCol((i + 0.5) / 10) }} />
            ))}
          </span></> : dash)}
      </Metric>
      <Metric label="Mestret">{v(ov, () => (cards?.masteredPct != null ? `${cards.masteredPct} %` : dash))}</Metric>
      <Metric label="Stabilitet" className="max-xl:hidden">{v(ov, () => (cards?.stabilityMedian != null ? `${Math.round(cards.stabilityMedian)} d` : dash))}</Metric>
      <Metric label="Repeteret 7 d" className="max-2xl:hidden">{v(ov, () => (cards ? cards.reviewed7d : dash))}</Metric>
      <Sep />
      <Metric label="Dojo">{pensumReady ? `${dojoNew} nye` : loading}</Metric>
      <span className="ml-auto whitespace-nowrap text-[11.5px] font-semibold">
        {deadlines === "nosession" ? <span className="font-normal text-[#85858F]">Frister: log ind</span>
          : deadlines === null ? <span className="font-normal text-[#85858F]">Frister kunne ikke hentes</span>
          : deadlines === undefined ? null
          : next ? <span style={{ color: next.inDays <= 3 ? RED : INK }}>
              {next.exam ? "★" : "◆"} {next.course ? `${next.course} ` : ""}{shortTitle(next.title)} · {inDaysLabel(next.inDays)}
            </span>
          : <span className="font-normal text-[#85858F]">Ingen kommende frister</span>}
      </span>
      {right}
    </header>
  );
}

// ── timeline ─────────────────────────────────────────────────────────────────

function Timeline({ rows, pensum, deadlines }: { rows: TimelineRow[]; pensum: Pensum; deadlines: DL }) {
  const dl = Array.isArray(deadlines) ? deadlines : [];
  const today = todayCph();
  return (
    <aside className="flex min-h-0 shrink-0 flex-col gap-1.5 lg:w-[210px]">
      <h2 className="px-2 text-[13px] font-bold">Tidslinje</h2>
      <ol className="flex max-h-[320px] min-h-0 flex-col gap-0.5 overflow-y-auto text-[11px] leading-[1.35] lg:max-h-none">
        {rows.map((r) => {
          const built = r.n != null ? BUILT.map((c) => ({ c, w: pensum[c.key]?.weeks.find((w) => w.week === r.n) }))
            .filter((x) => x.w) : [];
          const due = dl.filter((d) => d.due >= r.start && d.due <= r.end);
          return (
            <li key={r.key} className={`flex flex-col gap-[3px] rounded-[10px] px-2 py-1.5 ${
              r.current ? "bg-white shadow-[0_0_0_1.5px_#1A1A24]" : ""}`}>
              <div className="flex items-baseline gap-1.5 text-xs">
                {r.kind === "exam"
                  ? <span className="rounded-[5px] bg-[#1A1A24] px-1.5 font-bold text-white">{r.label}</span>
                  : <span className={`font-bold ${r.past ? "text-[#62626C]" : ""}`}>{r.label}</span>}
                <span className="text-[10.5px] text-[#85858F]">{dm(r.start)}</span>
                {r.current && <span className="rounded-full bg-[#1A1A24] px-1.5 text-[9.5px] font-bold text-white">nu</span>}
              </div>
              {built.map(({ c, w }) => (
                <div key={c.key} className="flex items-center gap-1.5">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: COURSE_DOT[c.label] }} />
                  {w!.lesson
                    ? <a href={w!.lesson.url} target="_blank" rel="noreferrer" className="font-semibold text-[#4F46E5] hover:underline">{c.label} lektion</a>
                    : <span className="font-semibold">{c.label}</span>}
                  {w!.dojo[0] && <span className="truncate text-[#85858F]">{w!.dojo.map((d) => d.project).join(", ")}</span>}
                </div>
              ))}
              {due.map((d) => {
                const hot = !d.done && d.due <= today;
                return (
                  <div key={d.id} className={`flex items-baseline gap-1.5 ${d.done ? "text-[#A0A0A8] line-through" : ""}`}
                       style={d.done ? undefined : { color: hot ? RED : INK }} title={d.title}>
                    <span className="text-[9px]" style={{ color: COURSE_DOT[d.course ?? "VR"] ?? FAINT }}>{d.exam ? "★" : "◆"}</span>
                    <span><b className="font-semibold">{d.course ?? ""}</b> {shortTitle(d.title)} <span className="text-[#85858F]">{dm(d.due)}</span></span>
                  </div>
                );
              })}
            </li>
          );
        })}
        {deadlines === "nosession" && <li className="px-2 pt-1 text-[10.5px] text-[#85858F]">Frister vises, når du er logget ind.</li>}
      </ol>
    </aside>
  );
}

// ── graphs ───────────────────────────────────────────────────────────────────

const Legend = () => (
  <span className="ml-auto inline-flex flex-wrap gap-2.5 text-[10.5px] text-[#62626C]">
    {([["good", "sidder"], ["mixed", "blandet"], ["lacking", "mangler"], ["unknown", "ukendt"]] as [PerfState, string][]).map(([s, t]) => (
      <span key={s} className="inline-flex items-center gap-1"><span className="h-[7px] w-[7px] rounded-full" style={{ background: SPHERE_DOT[s] }} />{t}</span>
    ))}
    <span className="inline-flex items-center gap-1"><span className="h-[7px] w-[7px] rounded-full shadow-[inset_0_0_0_1.5px_#1A1A24]" />denne uge</span>
    <span className="inline-flex items-center gap-1"><span className="h-[7px] w-[7px] rounded-full shadow-[inset_0_0_0_1.5px_#C2410C]" />til repetition</span>
  </span>
);

const Waiting = ({ text }: { text: string }) => (
  <div className="absolute inset-0 flex items-center justify-center text-[11.5px] text-[#85858F]">{text}</div>
);

function BigGraph({ ov, pensum }: { ov: OverblikData | null | undefined; pensum: Pensum }) {
  const { nodes, labels } = useMemo(() => {
    if (!ov) return { nodes: [] as CMNode[], labels: [] as CMLabel[] };
    // pensum concepts are judged by their evidence (lessons + dojo), like on the Pensum tab
    const pState = new Map(BUILT.flatMap((c) => (pensum[c.key]?.concepts ?? []).map((x) => [x.id, x.state] as const)));
    const nodes: CMNode[] = ov.graph.nodes.map((n) => ({
      id: n.id, title: n.title, weight: n.importance, group: n.course, heat: n.heat,
      state: pState.get(n.id) ?? n.state, ring: n.due ? "due" : undefined,
    }));
    const labels: CMLabel[] = ov.graph.courses.map((c) => ({ id: `c${c.cId}`, group: c.cId, text: c.label, strong: c.pensum }));
    return { nodes, labels };
  }, [ov, pensum]);

  return (
    <section className="flex min-h-[420px] min-w-0 flex-1 flex-col overflow-hidden rounded-[14px] border border-[#D4D3D9]"
             style={{ background: GROUND }}>
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1 px-3.5 pt-2.5">
        <h2 className="text-[13px] font-bold">Læringsgraf</h2>
        <Legend />
      </div>
      <div className="relative min-h-0 flex-1">
        {ov === undefined ? <Waiting text="Henter læringsgrafen…" />
          : ov === null ? <Waiting text="Læringsgrafen kunne ikke hentes." />
          : <Suspense fallback={<Waiting text="Tegner grafen…" />}>
              <ConceptMap3D nodes={nodes} links={ov.graph.links} labels={labels} clustered
                ariaLabel={`Læringsgrafen: ${nodes.length} begreber i ${ov.graph.courses.length} kurser`} />
            </Suspense>}
      </div>
    </section>
  );
}

function PensumCard({ course, data, weekN, onOpen }: {
  course: PensumCourse; data: PensumData | null | undefined; weekN: number | null; onOpen: () => void;
}) {
  const { nodes, labels } = useMemo(() => {
    if (!data) return { nodes: [] as CMNode[], labels: [] as CMLabel[] };
    const deg = new Map<string, number>();
    for (const [a, b] of data.edges) { deg.set(a, (deg.get(a) ?? 0) + 1); deg.set(b, (deg.get(b) ?? 0) + 1); }
    const maxDeg = Math.max(1, ...deg.values());
    const nodes: CMNode[] = data.concepts.map((c) => ({
      id: c.id, title: c.title, state: c.state, weight: (deg.get(c.id) ?? 0) / maxDeg,
      ring: weekN != null && c.week === weekN ? "week" : undefined,
    }));
    const labels: CMLabel[] = [...data.concepts].sort((a, b) => (deg.get(b.id) ?? 0) - (deg.get(a.id) ?? 0)).slice(0, 4)
      .map((c) => {
        const t = c.title.split(" (")[0];
        return { id: c.id, text: t.length > 24 ? `${t.slice(0, 23)}…` : t };
      });
    return { nodes, labels };
  }, [data, weekN]);
  const links = useMemo(() => (data?.edges ?? []).map(([source, target]) => ({ source, target })), [data]);

  return (
    <section className="flex min-h-[180px] min-w-0 flex-col overflow-hidden rounded-xl border border-[#D4D3D9]" style={{ background: GROUND }}>
      <div className="flex items-center gap-1.5 px-3 pt-2">
        <span className="h-1.5 w-1.5 rounded-full" style={{ background: COURSE_DOT[course.label] }} />
        <h3 className="text-[12.5px] font-bold">{course.label}</h3>
        <button onClick={onOpen} className="ml-auto text-[11px] font-semibold text-[#62626C] hover:text-[#1A1A24]">Åbn ↗</button>
      </div>
      <div className="relative min-h-0 flex-1">
        {course.pending ? <Waiting text="Afventer kursusmappe" />
          : data === undefined ? <Waiting text="Henter…" />
          : data === null ? <Waiting text="Kunne ikke hentes." />
          : <Suspense fallback={<Waiting text="Tegner grafen…" />}>
              <ConceptMap3D nodes={nodes} links={links} labels={labels} onNodeClick={onOpen}
                ariaLabel={`${course.label}: ${nodes.length} begreber, ${links.length} forudsætninger`} />
            </Suspense>}
      </div>
    </section>
  );
}
