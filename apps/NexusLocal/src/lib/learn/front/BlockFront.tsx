/**
 * Overblik front (2026-11-29) — the CURRENT BLOCK leads the Learn page.
 *
 * One band per course: what this week asks of you (lesson, dojo, next
 * deadline) beside a term ribbon — one column per course week, filled with
 * that week's concepts in the pensum status palette (glyph + label in the
 * legend and tooltip, never colour alone; "ukendt" is a hatched grey: absent
 * is not zero), the current week ringed, the Christmas break and exam week
 * marked, deadlines as markers under their week. VR has no pensum by design,
 * so it gets a slim deadlines-only band.
 */
import { useEffect, useMemo, useState } from "react";
import { supabase } from "../../supabase";
import { PENSUM_COURSES, fetchPensum, type PensumCourse, type PensumData, type PerfState } from "../pensum/pensumData";
import { Badge, ORDER, STATUS } from "../pensum/PensumPanel";
import {
  BLOCK, fetchDeadlines, inDaysLabel, shortDate, termWeeks, todayCph, weekIndexOf,
  type Deadline, type TermWeek,
} from "./frontData";

const HATCH = "repeating-linear-gradient(135deg,#E4E3DD 0 3px,#F1F0EB 3px 7px)";
const DOJO_STATUS: Record<string, string> = { new: "ny", started: "i gang", green: "grøn", reviewed: "reviewed ✓" };
const FRONT_COURSES = PENSUM_COURSES.filter((c) => !c.pending); // AADS, HQP

type DL = Deadline[] | null | "nosession" | undefined;

export function BlockFront({ onOpenPensum }: { onOpenPensum: () => void }) {
  const weeks = useMemo(() => termWeeks(), []);
  const [deadlines, setDeadlines] = useState<DL>(undefined);
  const [pensum, setPensum] = useState<Record<string, PensumData | null | undefined>>({});

  useEffect(() => {
    let alive = true;
    (async () => {
      const { data } = await supabase.auth.getSession();
      if (!data.session) { if (alive) setDeadlines("nosession"); return; }
      const d = await fetchDeadlines();
      if (alive) setDeadlines(d);
    })();
    for (const c of FRONT_COURSES) {
      fetchPensum(c)
        .then((d) => alive && setPensum((p) => ({ ...p, [c.key]: d })))
        .catch((e) => { console.error("[learn] front pensum fetch failed", e); if (alive) setPensum((p) => ({ ...p, [c.key]: null })); });
    }
    return () => { alive = false; };
  }, []);

  const cur = weeks.find((w) => w.current);
  const teaching = weeks.filter((w) => w.kind === "week").length;
  const dl = Array.isArray(deadlines) ? deadlines : [];
  const firstExam = dl.find((d) => d.exam && !d.done);
  const examDay = firstExam?.due ?? BLOCK.examMonday;
  const toExam = Math.max(0, Math.round((Date.parse(examDay) - Date.parse(todayCph())) / 86_400_000));

  const open = (c: PensumCourse) => {
    try { localStorage.setItem("nl-pensum-course", c.key); } catch { /* per-device */ }
    onOpenPensum();
  };

  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div>
          <h1 className="text-[34px] font-semibold leading-[1.05] tracking-tight text-[#1A1A24]">
            {cur?.kind === "break" ? "Juleferie" : cur?.kind === "exam" ? "Eksamensuge"
              : cur?.n ? <>Uge {cur.n} <span className="text-[#9A9AA8]">af {teaching}</span></> : BLOCK.label}
          </h1>
          <p className="mt-1.5 text-sm text-[#6E6E78]">
            {BLOCK.label} · AADS · HQP · VR ·{" "}
            <span className="font-semibold text-[#1A1A24] tabular-nums">{toExam} dage</span> til første eksamen ({shortDate(examDay)})
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[#6E6E78]">
          {ORDER.map((s) => (
            <span key={s} className="flex items-center gap-1"><Badge state={s} />{STATUS[s].label.split(" ")[0]}</span>
          ))}
          <span className="flex items-center gap-1"><span className="text-[#1A1A24]">◆</span>frist</span>
        </div>
      </div>

      {FRONT_COURSES.map((c) => (
        <CourseBand key={c.key} course={c} weeks={weeks} data={pensum[c.key]}
          deadlines={dl.filter((d) => d.course === c.label)} dlState={deadlines} onOpen={() => open(c)} />
      ))}
      <VrBand weeks={weeks} deadlines={dl.filter((d) => d.course === "VR")} dlState={deadlines} />
    </section>
  );
}

function counts(cs: { state: PerfState }[]): Record<PerfState, number> {
  const r: Record<PerfState, number> = { good: 0, mixed: 0, lacking: 0, unknown: 0 };
  for (const c of cs) r[c.state] += 1;
  return r;
}

function NextDeadline({ deadlines, dlState }: { deadlines: Deadline[]; dlState: DL }) {
  if (dlState === undefined) return <p className="text-xs text-[#9A9AA8]">Henter frister…</p>;
  if (dlState === "nosession") return <p className="text-xs text-[#9A9AA8]">Frister vises, når du er logget ind.</p>;
  if (dlState === null) return <p className="text-xs text-[#9A9AA8]">Fristerne kunne ikke hentes.</p>;
  const next = deadlines.find((d) => !d.done && d.inDays >= 0);
  if (!next) return <p className="text-xs text-[#9A9AA8]">Ingen kommende frister registreret.</p>;
  const hot = next.inDays <= 3;
  return (
    <p className={`text-sm ${hot ? "text-[#B42318]" : "text-[#1A1A24]"}`}>
      <span className="mr-1">{next.exam ? "★" : "◆"}</span>
      <span className="font-medium">{next.title.replace(/^(AADS|HQP|VR)[:\s]*/i, "")}</span>
      <span className={`ml-1.5 whitespace-nowrap ${hot ? "" : "text-[#6E6E78]"}`}>· {shortDate(next.due)} · {inDaysLabel(next.inDays)}</span>
    </p>
  );
}

function CourseBand({ course, weeks, data, deadlines, dlState, onOpen }: {
  course: PensumCourse; weeks: TermWeek[]; data: PensumData | null | undefined;
  deadlines: Deadline[]; dlState: DL; onOpen: () => void;
}) {
  const cur = weeks.find((w) => w.current);
  // In the break or exam week, "this week" is the last teaching week before it.
  const focusN = cur?.n ?? [...weeks].reverse().find((w) => w.kind === "week" && w.past)?.n ?? 1;
  const thisWeek = data?.weeks.find((w) => w.week === focusN);
  const all = data?.concepts ?? [];
  const tot = counts(all);

  return (
    <div className="grid grid-cols-1 gap-5 rounded-2xl bg-white p-5 shadow-sm md:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <div className="flex min-w-0 flex-col gap-3">
        <div>
          <button onClick={onOpen} className="group text-left">
            <h2 className="text-xl font-semibold leading-tight text-[#1A1A24] group-hover:underline">{course.label}</h2>
            <p className="text-xs text-[#9A9AA8]">{course.title}</p>
          </button>
        </div>
        <div className="rounded-xl bg-[#F6F5F1] p-3">
          <p className="text-[11px] font-semibold text-[#6E6E78]">Uge {focusN}</p>
          {data === undefined && <p className="mt-1 text-sm text-[#9A9AA8]">Indlæser…</p>}
          {data === null && <p className="mt-1 text-sm text-[#9A9AA8]">Pensum kunne ikke hentes.</p>}
          {data && !thisWeek && (
            <p className="mt-1 text-sm text-[#6E6E78]">Ugen er ikke bygget endnu — den bygges, når Week{focusN}-mappen er klar.</p>
          )}
          {data && thisWeek && (
            <div className="mt-1.5 flex flex-col gap-2">
              {thisWeek.lesson
                ? <a href={thisWeek.lesson.url} target="_blank" rel="noreferrer"
                    className="block rounded-lg bg-gradient-to-r from-[#4F46E5] to-[#C026D3] px-3 py-2 text-sm font-semibold text-white shadow-sm hover:opacity-95">
                    Ugens lektion ↗
                    <span className="block truncate text-xs font-normal opacity-85">
                      {thisWeek.lesson.title.replace(/^.*?—\s*/, "").replace(/\s*—\s*Concept Module$/, "")}
                    </span>
                  </a>
                : <p className="text-sm text-[#6E6E78]">Lektionen er ikke publiceret endnu.</p>}
              <div className="flex flex-wrap gap-1.5">
                {thisWeek.dojo.length
                  ? thisWeek.dojo.map((d) => (
                      <span key={d.project} className="rounded-full bg-white px-2 py-0.5 text-xs text-[#1A1A24] shadow-[inset_0_0_0_1px_rgba(0,0,0,0.08)]">
                        dojo · {d.project}{d.level ? ` · ${d.level}` : ""} · {DOJO_STATUS[d.status] ?? d.status}
                      </span>))
                  : <span className="text-xs text-[#9A9AA8]">intet dojo-projekt endnu</span>}
              </div>
            </div>
          )}
        </div>
        <NextDeadline deadlines={deadlines} dlState={dlState} />
        {data && all.length > 0 && (
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[#6E6E78]">
            <span className="tabular-nums">{all.length} begreber</span>
            {ORDER.filter((s) => tot[s] > 0).map((s) => (
              <span key={s} className="flex items-center gap-1 tabular-nums"><Badge state={s} />{tot[s]}</span>
            ))}
          </p>
        )}
      </div>
      <Ribbon weeks={weeks} data={data ?? null} deadlines={deadlines} />
    </div>
  );
}

interface Tip { x: number; text: string[] }

function Ribbon({ weeks, data, deadlines }: { weeks: TermWeek[]; data: PensumData | null; deadlines: Deadline[] }) {
  const [tip, setTip] = useState<Tip | null>(null);
  return (
    <div className="relative flex min-w-0 flex-col justify-center gap-2" onMouseLeave={() => setTip(null)}>
      <p className="text-[11px] text-[#9A9AA8]">Terminen — hver uge fyldt med sine begreber, farvet efter hvor godt de sidder</p>
      <div className="flex items-end gap-1.5">
        {weeks.map((w, i) => {
          const cs = w.n != null && data ? data.concepts.filter((c) => c.week === w.n) : [];
          const wk = w.n != null ? data?.weeks.find((x) => x.week === w.n) : undefined;
          const ds = deadlines.filter((d) => weekIndexOf(weeks, d.due) === i);
          const c = counts(cs);
          const narrow = w.kind === "break";
          const label = w.kind === "break" ? "jul" : w.kind === "exam" ? "eks." : `U${w.n}`;
          const lines = [
            w.kind === "break" ? `Juleferie (uge af ${shortDate(w.monday)})` :
              w.kind === "exam" ? `Eksamensuge (${shortDate(w.monday)})` : `Uge ${w.n} · fra ${shortDate(w.monday)}`,
            ...(cs.length ? [`${cs.length} begreber — ${ORDER.map((s) => `${c[s]} ${STATUS[s].label.split(" ")[0]}`).join(", ")}`] : w.kind === "week" ? ["ikke bygget endnu"] : []),
            ...(wk?.lesson ? ["lektion publiceret"] : []),
            ...(wk?.dojo.length ? [`dojo: ${wk.dojo.map((d) => d.project).join(", ")}`] : []),
            ...ds.map((d) => `${d.exam ? "★" : "◆"} ${d.title} (${shortDate(d.due)})`),
          ];
          return (
            <div key={w.monday} className={`flex min-w-0 flex-col items-center gap-1 ${narrow ? "w-5 shrink-0" : "flex-1"}`}
              onMouseEnter={(e) => {
                const host = (e.currentTarget.parentElement?.parentElement as HTMLElement).getBoundingClientRect();
                const r = e.currentTarget.getBoundingClientRect();
                setTip({ x: r.left - host.left + r.width / 2, text: lines });
              }}>
              <span className={`h-4 text-[10px] font-semibold ${w.current ? "text-[#1A1A24]" : "text-transparent"}`}>nu</span>
              <div className={`relative flex h-[112px] w-full flex-col-reverse overflow-hidden rounded-md ${
                  w.current ? "ring-2 ring-[#1A1A24] ring-offset-2" : ""} ${
                  w.kind === "break" ? "bg-[#F1F0EB]" :
                  w.kind === "exam" ? "bg-[#1A1A24]" :
                  cs.length ? "bg-white" : "border border-dashed border-black/15"}`}>
                {cs.length > 0 && ORDER.map((s) => c[s] > 0 && (
                  <div key={s} style={{
                    height: `${(100 * c[s]) / cs.length}%`,
                    background: s === "unknown" ? HATCH : STATUS[s].color,
                    borderTop: "2px solid #fff",
                  }} />
                ))}
                {w.kind === "exam" && <span className="m-auto text-sm text-white">★</span>}
              </div>
              <span className={`text-[11px] tabular-nums ${w.current ? "font-semibold text-[#1A1A24]" : "text-[#9A9AA8]"}`}>{label}</span>
              <span className="h-3 text-[10px] tabular-nums leading-none text-[#9A9AA8]">{cs.length || ""}</span>
              <span className="flex h-3 items-center gap-0.5 text-[10px] leading-none text-[#1A1A24]">
                {ds.map((d) => <span key={d.id} className={d.done ? "opacity-30" : ""}>{d.exam ? "★" : "◆"}</span>)}
              </span>
            </div>
          );
        })}
      </div>
      {tip && (
        <div className="pointer-events-none absolute top-full z-10 mt-1 w-64 -translate-x-1/2 rounded-lg border border-black/[0.08] bg-white p-2.5 text-[11px] leading-snug text-[#1A1A24] shadow-lg"
          style={{ left: Math.max(128, tip.x) }}>
          {tip.text.map((t, i) => <p key={i} className={i === 0 ? "font-semibold" : "text-[#6E6E78]"}>{t}</p>)}
        </div>
      )}
    </div>
  );
}

function VrBand({ weeks, deadlines, dlState }: { weeks: TermWeek[]; deadlines: Deadline[]; dlState: DL }) {
  return (
    <div className="grid grid-cols-1 gap-5 rounded-2xl bg-white/60 px-5 py-4 shadow-sm md:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <div className="flex min-w-0 flex-col gap-1.5">
        <h2 className="text-base font-semibold text-[#1A1A24]">VR <span className="text-xs font-normal text-[#9A9AA8]">· Virtual Reality</span></h2>
        <p className="text-xs text-[#9A9AA8]">Projektkursus — ingen pensum-graf (bevidst).</p>
        <NextDeadline deadlines={deadlines} dlState={dlState} />
      </div>
      <div className="flex items-end gap-1.5 self-end">
        {weeks.map((w, i) => {
          const ds = deadlines.filter((d) => weekIndexOf(weeks, d.due) === i);
          return (
            <div key={w.monday} className={`flex flex-col items-center gap-1 ${w.kind === "break" ? "w-5 shrink-0" : "flex-1"}`}
              title={ds.map((d) => `${d.title} (${shortDate(d.due)})`).join("\n") || undefined}>
              <div className={`h-1.5 w-full rounded-full ${w.current ? "bg-[#1A1A24]" : w.past ? "bg-[#D9D8D2]" : "bg-[#ECEBE6]"}`} />
              <span className="flex h-3 items-center gap-0.5 text-[10px] leading-none text-[#1A1A24]">
                {ds.map((d) => <span key={d.id} className={d.done ? "opacity-30" : ""}>{d.exam ? "★" : "◆"}</span>)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
