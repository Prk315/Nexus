/**
 * Deliberate practice sessions for one course (2026-12-19) — the plans the
 * code-practice `/practice <course>` skill writes to `lr_practice_session`
 * after reading the course's DAG (`lr_practice_brief`). Read-only here: the
 * session's focus, status, and per concept the role it was chosen for and the
 * level it is trained at. Concept titles come from the pensum the page already
 * loaded. An L4 session (above the course) also lists what it takes from
 * beyond the curriculum (`plan.beyond`) — never plan items, so never evidence.
 *
 * Honesty as elsewhere in Learn: a failed fetch says so; no sessions says how
 * to start one — never an empty box that looks like "nothing to practise".
 */
import { useEffect, useState } from "react";
import { supabasePublic } from "../../supabase";
import type { PensumConcept } from "./pensumData";

const USER = "default";

interface Item { concept_id: string; role: string; target: string; rationale?: string }
interface Session {
  slug: string;
  status: string;
  created_at: string;
  plan: { focus?: string; rung?: string; minutes?: number; items?: Item[]; beyond?: string[] };
  artifact: { projects?: string[] } | null;
}

const ROLE: Record<string, string> = {
  new: "ny", review: "repetition", repair: "reparation", stretch: "stræk", support: "støtte",
};
const TARGET: Record<string, string> = {
  trace: "spor", apply: "anvend", adapt: "tilpas", transfer: "overfør",
};
const STATUS: Record<string, { label: string; cls: string }> = {
  planned:   { label: "planlagt",  cls: "bg-sky-100 text-sky-800" },
  authored:  { label: "klar",      cls: "bg-sky-100 text-sky-800" },
  active:    { label: "i gang",    cls: "bg-amber-100 text-amber-800" },
  done:      { label: "færdig ✓",  cls: "bg-emerald-100 text-emerald-800" },
  abandoned: { label: "droppet",   cls: "bg-black/[0.06] text-[#6E6E78]" },
};

export function PracticeSessions({ courseKey, concepts }: { courseKey: string; concepts: PensumConcept[] }) {
  const [rows, setRows] = useState<Session[] | null | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    setRows(undefined);
    supabasePublic.from("lr_practice_session")
      .select("slug,status,created_at,plan,artifact")
      .eq("user_id", USER).eq("course_key", courseKey)
      .order("created_at", { ascending: false }).limit(5)
      .then(({ data, error }) => {
        if (!alive) return;
        if (error) { console.error("[learn] practice sessions fetch failed", error); setRows(null); return; }
        setRows((data ?? []) as Session[]);
      });
    return () => { alive = false; };
  }, [courseKey]);

  const title = new Map(concepts.map((c) => [c.id, c.title]));

  return (
    <div className="rounded-2xl bg-white p-4 shadow-sm">
      <h3 className="text-sm font-semibold">Øvelser
        <span className="ml-2 text-xs font-normal text-[#9A9AA8]">planlagt ud fra grafen</span>
      </h3>
      {rows === undefined && <p className="mt-2 text-sm text-[#6E6E78]">Indlæser…</p>}
      {rows === null && <p className="mt-2 text-sm text-[#6E6E78]">Øvelserne kunne ikke hentes.</p>}
      {rows && rows.length === 0 && (
        <p className="mt-2 text-sm text-[#6E6E78]">
          Ingen øvelse endnu — kør <code className="rounded bg-black/[0.06] px-1">/practice {courseKey}</code> i code-practice.
        </p>
      )}
      {rows && rows.length > 0 && (
        <div className="mt-2 flex flex-col gap-3">
          {rows.map((s) => {
            const st = STATUS[s.status] ?? STATUS.planned;
            const items = s.plan.items ?? [];
            return (
              <div key={s.slug} className="border-t border-black/[0.06] pt-2 first:border-0 first:pt-0">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="min-w-0 text-sm">
                    <span className="tabular-nums text-[#9A9AA8]">{s.created_at.slice(0, 10)}</span>
                    <span className="ml-2">{s.plan.focus ?? s.slug}</span>
                  </span>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${st.cls}`}>{st.label}</span>
                </div>
                <div className="mt-1 text-[11px] text-[#9A9AA8]">
                  {[s.plan.rung, s.plan.minutes ? `${s.plan.minutes} min` : null,
                    s.artifact?.projects?.length ? s.artifact.projects.join(", ") : null].filter(Boolean).join(" · ")}
                </div>
                {s.plan.beyond && s.plan.beyond.length > 0 && (
                  <div className="mt-1 text-[11px] text-[#6E6E78]">
                    ud over pensum: {s.plan.beyond.join(" · ")}
                  </div>
                )}
                <ul className="mt-1 flex flex-wrap gap-1.5">
                  {items.map((it) => (
                    <li key={it.concept_id} title={it.rationale}
                      className="rounded-full bg-[#EBEAE5] px-2 py-0.5 text-[11px] text-[#1A1A24]">
                      {title.get(it.concept_id) ?? it.concept_id}
                      <span className="ml-1 text-[#6E6E78]">· {ROLE[it.role] ?? it.role} · {TARGET[it.target] ?? it.target}</span>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
