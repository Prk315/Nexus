/**
 * Pensum tab — one small graph per course, built week by week from the course
 * folder (see pensumData.ts). Weeks are columns; a node's colour says how the
 * concept is going across every practice surface (dojo /review, lesson gates,
 * review cards). Status colours are the dataviz skill's fixed status steps and
 * ALWAYS travel with a glyph + label — never colour alone. Unknown (no
 * evidence) is a dashed grey outline: absent is not zero.
 *
 * The week list under the graph is the table view of the same data, and the
 * place the week's lesson and dojo projects live.
 */
import { useEffect, useMemo, useState } from "react";
import {
  CONCEPT_MODULE, NODE_H, NODE_W, fetchPensum, layoutPensum,
  type PensumConcept, type PensumCourse, type PensumData, type PerfState,
} from "./pensumData";
import { PracticeSessions } from "./PracticeSessions";

export const STATUS: Record<PerfState, { color: string; tint: string; glyph: string; label: string }> = {
  good:    { color: "#0ca30c", tint: "#0ca30c1f", glyph: "✓", label: "sidder" },
  mixed:   { color: "#fab219", tint: "#fab21926", glyph: "~", label: "blandet" },
  lacking: { color: "#d03b3b", tint: "#d03b3b1c", glyph: "!", label: "mangler" },
  unknown: { color: "#9A9AA8", tint: "#ffffff",   glyph: "?", label: "ukendt — intet bevis endnu" },
};
export const ORDER: PerfState[] = ["good", "mixed", "lacking", "unknown"];
const PAD = 24;

const SOURCE_LABEL: Record<string, string> = {
  dojo: "Dojo", gate: "Lektion · port", test: "Lektion · test", memory: "Repetition",
};

function wrap(title: string, max = 21): string[] {
  const words = title.split(/\s+/);
  const lines: string[] = [""];
  for (const w of words) {
    const cur = lines[lines.length - 1];
    if ((cur + " " + w).trim().length <= max) lines[lines.length - 1] = (cur + " " + w).trim();
    else if (lines.length < 2) lines.push(w);
    else { lines[1] = (lines[1] + " " + w).slice(0, max - 1) + "…"; break; }
  }
  return lines.map((l) => (l.length > max ? l.slice(0, max - 1) + "…" : l));
}

/** One course's pensum: summary, week graph and week list. Lives on that
 *  course's page under Courses (2026-11-30) — the old Pensum tab with its own
 *  AADS/HQP/HPPS switch is gone; Courses is the switch now. */
export function PensumCourseView({ course }: { course: PensumCourse }) {
  const [data, setData] = useState<PensumData | null | undefined>(undefined);
  const [hover, setHover] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setData(undefined);
    setHover(null);
    if (course.pending) return;
    fetchPensum(course)
      .then((d) => { if (alive) setData(d); })
      .catch((e) => { console.error("[learn] pensum fetch failed", e); if (alive) setData(null); });
    return () => { alive = false; };
  }, [course]);

  return (
    <section className="flex flex-col gap-4">
      {course.pending && (
        <Card><p className="text-sm text-[#6E6E78]">{course.pending} Strukturen er klar — ugerne bygges, så snart mappen er der.</p></Card>
      )}
      {!course.pending && data === undefined && <Card><p className="text-sm text-[#6E6E78]">Indlæser…</p></Card>}
      {!course.pending && data === null && (
        <div className="rounded-2xl border border-dashed border-black/[0.12] bg-black/[0.02] p-5 text-sm text-[#6E6E78]">
          Pensum-grafen kunne ikke hentes.
        </div>
      )}
      {!course.pending && data && data.concepts.length === 0 && (
        <Card><p className="text-sm text-[#6E6E78]">Ingen uger bygget endnu.</p></Card>
      )}
      {!course.pending && data && data.concepts.length > 0 && (
        <>
          <Summary concepts={data.concepts} />
          <Graph data={data} hover={hover} setHover={setHover} />
          <WeekList data={data} course={course} />
          <PracticeSessions courseKey={course.key} concepts={data.concepts} />
        </>
      )}
    </section>
  );
}

function Card({ children }: { children: React.ReactNode }) {
  return <div className="rounded-2xl bg-white p-5 shadow-sm">{children}</div>;
}

export function Badge({ state }: { state: PerfState }) {
  const s = STATUS[state];
  return (
    <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] font-bold"
      style={state === "unknown"
        ? { border: `1.5px dashed ${s.color}`, color: s.color }
        : { background: s.color, color: "#fff" }}>
      {s.glyph}
    </span>
  );
}

function Summary({ concepts }: { concepts: PensumConcept[] }) {
  const n = (s: PerfState) => concepts.filter((c) => c.state === s).length;
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-2xl bg-white px-5 py-3 shadow-sm">
      {ORDER.map((s) => (
        <span key={s} className="flex items-center gap-1.5 text-xs text-[#1A1A24]">
          <Badge state={s} />
          <span className="tabular-nums font-semibold">{n(s)}</span>
          <span className="text-[#6E6E78]">{STATUS[s].label}</span>
        </span>
      ))}
      <span className="ml-auto text-[11px] text-[#9A9AA8]">nyeste bevis vejer tungest</span>
    </div>
  );
}

function Graph({ data, hover, setHover }: {
  data: PensumData; hover: string | null; setHover: (id: string | null) => void;
}) {
  const { pos, bands, width, height } = useMemo(
    () => layoutPensum(data.concepts, data.edges), [data]);
  const byId = useMemo(() => new Map(data.concepts.map((c) => [c.id, c])), [data]);
  const near = useMemo(() => {
    if (!hover) return null;
    const s = new Set([hover]);
    for (const [a, b] of data.edges) { if (a === hover) s.add(b); if (b === hover) s.add(a); }
    return s;
  }, [hover, data.edges]);
  const W = width + 2 * PAD;
  const H = height + 2 * PAD;
  const hc = hover ? byId.get(hover) : null;
  const hp = hover ? pos.get(hover) : null;

  return (
    <div className="overflow-x-auto rounded-2xl bg-white shadow-sm">
     <div className="relative mx-auto" style={{ width: W }}>
      <svg width={W} height={H} role="img" className="block"
        aria-label={`Pensum-graf: ${data.concepts.length} begreber over ${bands.length} uger`}>
        {bands.map((b) => (
          <g key={b.week}>
            <rect x={PAD - 8} y={PAD + b.y0 - 8} width={W - 2 * PAD + 16} height={b.y1 - b.y0 + 16}
              rx={12} fill="#F6F5F1" />
            <text x={PAD + 4} y={PAD + b.y0 + 12} fontSize={11} fontWeight={600} fill="#6E6E78"
              letterSpacing="0.12em">UGE {b.week}</text>
          </g>
        ))}
        <g transform={`translate(${PAD},${PAD})`}>
          {data.edges.map(([a, b]) => {
            const p = pos.get(a), q = pos.get(b);
            if (!p || !q) return null;
            const x1 = p.x + NODE_W / 2, y1 = p.y + NODE_H, x2 = q.x + NODE_W / 2, y2 = q.y;
            const my = (y1 + y2) / 2;
            const on = near ? near.has(a) && near.has(b) && (a === hover || b === hover) : false;
            return (
              <path key={`${a}>${b}`} d={`M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2}`}
                fill="none" stroke="#1A1A24" strokeOpacity={near ? (on ? 0.7 : 0.06) : 0.18}
                strokeWidth={on ? 2 : 1.25} />
            );
          })}
          {data.concepts.map((c) => {
            const p = pos.get(c.id);
            if (!p) return null;
            const s = STATUS[c.state];
            const dim = near && !near.has(c.id);
            const lines = wrap(c.title);
            return (
              <g key={c.id} transform={`translate(${p.x},${p.y})`} opacity={dim ? 0.3 : 1}
                onMouseEnter={() => setHover(c.id)} onMouseLeave={() => setHover(null)}
                style={{ cursor: "default" }}>
                <rect width={NODE_W} height={NODE_H} rx={10} fill={s.tint} stroke={s.color}
                  strokeWidth={2} strokeDasharray={c.state === "unknown" ? "4 3" : undefined} />
                <circle cx={NODE_W - 14} cy={14} r={8}
                  fill={c.state === "unknown" ? "#fff" : s.color}
                  stroke={s.color} strokeWidth={c.state === "unknown" ? 1.5 : 0}
                  strokeDasharray={c.state === "unknown" ? "2 2" : undefined} />
                <text x={NODE_W - 14} y={18} textAnchor="middle" fontSize={11} fontWeight={700}
                  fill={c.state === "unknown" ? s.color : "#fff"}>{s.glyph}</text>
                {lines.map((l, i) => (
                  <text key={i} x={10} y={lines.length === 1 ? 31 : 22 + i * 15} fontSize={12}
                    fontWeight={600} fill="#1A1A24">{l}</text>
                ))}
              </g>
            );
          })}
        </g>
      </svg>
      {hc && hp && (
        <div className="pointer-events-none absolute z-10 w-72 rounded-xl border border-black/[0.08] bg-white p-3 text-xs shadow-lg"
          style={{ left: Math.min(PAD + hp.x, W - 300), top: PAD + hp.y + NODE_H + 8 }}>
          <div className="flex items-center gap-1.5">
            <Badge state={hc.state} />
            <span className="font-semibold text-[#1A1A24]">{hc.title}</span>
          </div>
          <div className="mt-0.5 text-[#9A9AA8]">
            Uge {hc.week}{hc.kind ? ` · ${hc.kind}` : ""} · {STATUS[hc.state].label}
            {hc.score != null && ` · ${Math.round(hc.score * 100)} %`}
          </div>
          {hc.description && <p className="mt-1.5 text-[#6E6E78]">{hc.description}</p>}
          {hc.evidence.length > 0 && (
            <ul className="mt-2 space-y-0.5 border-t border-black/[0.06] pt-1.5">
              {[...hc.evidence].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 5).map((e, i) => (
                <li key={i} className="flex justify-between gap-2 text-[#6E6E78]">
                  <span>{SOURCE_LABEL[e.source] ?? e.source} · {e.verdict}</span>
                  <span className="tabular-nums text-[#9A9AA8]">{e.at.slice(0, 10)}</span>
                </li>
              ))}
            </ul>
          )}
          {(data.bridges[hc.id] ?? []).length > 0 && (
            <div className="mt-2 border-t border-black/[0.06] pt-1.5 text-[#6E6E78]">
              <span className="mr-1 rounded bg-[#EBEAE5] px-1 py-px text-[10px] font-semibold text-[#1A1A24]">
                {data.bridges[hc.id][0].label}
              </span>
              Bygger på: {data.bridges[hc.id].map((b) => b.title).join(" · ")}
            </div>
          )}
          {hc.source && <SourceLine source={hc.source} />}
        </div>
      )}
     </div>
    </div>
  );
}

/** `gh:<owner>/<repo>@<sha>:<path>` = taken from the course's GitHub repo (HPPS);
 *  shown as a tag + the path, so repo-sourced concepts read apart from book ones. */
function SourceLine({ source }: { source: string }) {
  const gh = source.match(/^gh:([^@]+)@([0-9a-f]+):(.*)$/);
  if (!gh) return <div className="mt-1.5 text-[10px] text-[#9A9AA8]">Kilde: {source}</div>;
  return (
    <div className="mt-1.5 text-[10px] text-[#9A9AA8]">
      <span className="mr-1 rounded bg-[#0E7490]/10 px-1 py-px font-semibold text-[#0E7490]">GitHub</span>
      {gh[3]}
    </div>
  );
}

function WeekList({ data, course }: { data: PensumData; course: PensumCourse }) {
  return (
    <div className="flex flex-col gap-3">
      {data.weeks.map((w) => {
        const cs = data.concepts.filter((c) => c.week === w.week);
        const key = `${course.key}-w${String(w.week).padStart(2, "0")}`;
        return (
          <div key={w.week} className="rounded-2xl bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-sm font-semibold">Uge {w.week}
                <span className="ml-2 text-xs font-normal text-[#9A9AA8]">{cs.length} begreber</span>
              </h3>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                {w.lesson
                  ? <a href={w.lesson.url} target="_blank" rel="noreferrer"
                      className="rounded-lg bg-[#1A1A24] px-2.5 py-1 font-semibold text-white">Ugens lektion ↗</a>
                  : <span className="text-[#9A9AA8]">lektion ikke publiceret endnu ({key})</span>}
                {w.dojo.map((d) => (
                  <span key={d.project} className="rounded-full bg-[#EBEAE5] px-2 py-0.5 text-[#1A1A24]">
                    dojo {d.project}{d.level ? ` · ${d.level}` : ""} · {d.status}
                  </span>
                ))}
                {w.dojo.length === 0 && <span className="text-[#9A9AA8]">intet dojo-projekt endnu</span>}
              </div>
            </div>
            <ul className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">
              {cs.map((c) => (
                <li key={c.id} className="flex items-center gap-2 text-sm">
                  <Badge state={c.state} />
                  <span className="truncate">{c.title}</span>
                  <span className="ml-auto shrink-0 text-[11px] text-[#9A9AA8]">{STATUS[c.state].label.split(" ")[0]}</span>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
      <p className="text-[11px] text-[#9A9AA8]">
        Lektionerne åbner i Concept Module ({CONCEPT_MODULE.replace("https://", "")}).
      </p>
    </div>
  );
}
