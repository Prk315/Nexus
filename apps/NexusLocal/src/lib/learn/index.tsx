/**
 * Barrel for the Learn feature. `LearnPage` is the full page mounted from
 * `App.tsx` when its `page` state is `"learn"` (App.tsx owns a lightweight
 * `"node" | "learn"` switcher, no router lib — see App.tsx's header/nav).
 * Panels register here — one entry per line — never in `App.tsx`.
 *
 * v2 (2026-08-07): Learn became its own page (it was a stacked
 * `<LearnPanels />` mount below the node dashboard before) and switched to
 * the soft-white "paper" theme — DESIGN.md §7. `App.tsx`'s outer container
 * is dark (`#0a0a0f`) and stays that way for the node dashboard; this
 * wrapper paints its own `#F6F5F1` paper background full-bleed so nothing
 * dark leaks through at the edges. `-mx-6 -mb-6` cancels the parent's
 * `p-6` padding on the sides and bottom (App.tsx's flex column), and
 * `flex-1` lets it fill the remaining viewport height below the shared
 * header/nav — the same trick as a `fixed inset-0` layer without covering
 * the chrome above it.
 *
 * v3 (2026-08-10): desktop reading layout — DESIGN.md §8. The page keeps ONE
 * centred column at every width (`max-w-xl` → `md:max-w-2xl`) rather than
 * fanning the spine and the review card out side-by-side on a wide Mac
 * window. The spine is the hero and the review card is its footer stat; a
 * two-column split at 2000px would leave both floating in the middle of
 * nowhere. Wide windows buy margin, not more columns.
 *
 * v4 (2026-08-11): multi-course — LEARN_PLAN.md "App course support".
 * `CourseProvider` wraps the whole page so every panel below (and every
 * `player/` primitive `PathPanel`'s `Player` mounts) resolves the active
 * course via `CourseContext.useCourse()` with zero prop-drilling — the
 * course switcher itself lives in `PathPanel`'s header (the page's one
 * course-scoped spine), not as a second control here.
 *
 * v5 (2026-09-29): two tabs. The composed learning day (Today + Review) is
 * NOT course material — it spans every course and the exam books — yet it
 * rendered stacked above and below the LA path, which read as "part of the
 * Lineær Algebra course" and buried Review under 28 path units. "Today" is
 * now the default tab (the daily surfaces); "Kursus" holds the
 * course-scoped spine and its session panels. The choice sticks per device
 * in localStorage — a preference, not state worth syncing.
 */

import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useNexusAuth } from "@nexus/core";
import { CourseProvider } from "./CourseContext";
import { PathPanel } from "./PathPanel";
import { ReviewPanel } from "./ReviewPanel";
import { PathStatsPanel } from "./PathStatsPanel";
import { DojoPanel } from "./DojoPanel";
import { MathKeyboardBar } from "./MathKeyboardBar";
import { ToolDock } from "./tools/ToolDock";
import { InfinitePanel } from "./InfinitePanel";
import { ChallengePanel } from "./ChallengePanel";
import { SprintPanel } from "./SprintPanel";
import { StatsPanel } from "./StatsPanel";
import { CodePanel } from "./code/CodePractice";
import { CoursesPanel } from "./courses/CoursesPanel";
import { readCoursePage, writeCoursePage } from "./courses/catalog";
import { useCourse } from "./CourseContext";
import type { CourseKey } from "./courses";
import { OverblikHeader, OverblikTop, useOverblikState, type OverblikState } from "./front/OverblikTop";

// Lazy: the Review view is Vault's 3D observatory (three.js +
// react-force-graph-3d) — no other view should pay for it.
const ReviewGraphPage = lazy(() => import("./review/ReviewGraphPage"));

/**
 * v6 (2026-10-05): separation + overblik. Three tabs, one concern each —
 * "I dag" is the DO surface (the composed day + repetition), "Roadmap" is
 * the PLAN surface (countdowns, book progress, lesson curriculum), and
 * "Kursus" keeps the course-scoped spine and its session panels. Above all
 * three sits the OverviewStrip: one chip per course and the nearest graded
 * deadline, so the glanceable answer to "hvor er jeg, og hvad brænder?"
 * never requires picking the right tab first.
 */
/** v7 (2026-11-12): tredje tab, "Eksamen" — eksamenstrænerne (MLA-sættene,
 *  MatAn-tutoren, REX mundtlig) er deres egen aktivitet, ikke dagligt
 *  overblik, så de flyttede fra Overblik til egen fane. */
/** v8 (2026-11-27): fjerde fane, "Pensum" — det ugentlige kursuspensum
 *  (AADS/HQP/HPPS) bygget fra kursusmapperne: én lille graf pr. kursus,
 *  farvet efter præstation, med ugens lektion og dojo-projekter. Holdt
 *  ADSKILT fra Kursus-fanens bogstier — pensum er kun det kursusmappen
 *  indeholder (LearnAndRetain pipeline/course_week). */
/** v10 (2026-11-30): femte visning, "Review" — hele siden er Vaults
 *  læringsgraf (den delte `@nexus/core/learngraph`, ikke Overblikkets egen
 *  ConceptMap3D) med dagens review-kø lysende guld og "Start review" i bunden. */
/** v11 (2026-11-30): "Pensum" blev til **Courses** — universitetskurserne
 *  (AADS, HQP, HPPS, VR; MLA, MatAn, REX) som kort, hvert med sin egen side;
 *  Eksamen-fanens trænere bor nu på deres kursus' side, og den gamle
 *  "Kursus"-fane (bog-stierne) hedder **Paths**. */
type LearnTab = "overblik" | "review" | "courses" | "paths";

function readTab(): LearnTab {
  try {
    const t = localStorage.getItem("nl-learn-tab");
    if (t === "review" || t === "courses" || t === "paths") return t;
    // names before v11
    if (t === "course") return "paths";
    if (t === "pensum" || t === "exam") return "courses";
    return "overblik";
  } catch {
    return "overblik";
  }
}

const VIEWS: { key: LearnTab; label: string }[] = [
  { key: "overblik", label: "Overblik" },
  { key: "review", label: "Review" },
  { key: "courses", label: "Courses" },
  { key: "paths", label: "Paths" },
];

/** v9 (2026-11-30): the tab pills moved into the header box as a menu at its
 *  far right, and the stats header now leads every view. On the web the page
 *  stands alone (no app bar), so the menu also carries sign-in. */
function ViewMenu({ tab, onPick, onRequestLogin }: {
  tab: LearnTab; onPick: (t: LearnTab) => void; onRequestLogin?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const { session, user, signOut } = useNexusAuth();
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("mousedown", down); document.removeEventListener("keydown", key); };
  }, [open]);
  const item = "flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-[13px]";
  return (
    <div ref={box} className="relative ml-auto shrink-0">
      <button onClick={() => setOpen((v) => !v)} aria-haspopup="menu" aria-expanded={open}
        className="flex h-8 items-center gap-1.5 rounded-lg bg-[#1A1A24] pl-3 pr-2 text-[13px] font-semibold text-white hover:bg-[#2C2C38]">
        {VIEWS.find((v) => v.key === tab)?.label}
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden className={`transition-transform ${open ? "rotate-180" : ""}`}>
          <path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-[calc(100%+6px)] z-50 w-48 rounded-xl border border-[#E3E2DC] bg-white p-1 text-[#1A1A24] shadow-[0_8px_24px_rgba(26,26,36,0.12)]">
          {VIEWS.map((v) => (
            <button key={v.key} role="menuitemradio" aria-checked={tab === v.key}
              onClick={() => { onPick(v.key); setOpen(false); }}
              className={`${item} ${tab === v.key ? "bg-[#F1F0EB] font-semibold" : "hover:bg-[#F6F5F1]"}`}>
              <span className={`h-1.5 w-1.5 rounded-full ${tab === v.key ? "bg-[#1A1A24]" : "bg-transparent"}`} />
              {v.label}
            </button>
          ))}
          {onRequestLogin && (
            <>
              <div className="my-1 h-px bg-[#E3E2DC]" />
              {session ? (
                <button role="menuitem" onClick={() => { setOpen(false); void signOut(); }} className={`${item} hover:bg-[#F6F5F1]`}>
                  <span className="min-w-0 flex-1 truncate text-[#62626C]">{user?.email}</span>
                  <span className="shrink-0 font-semibold">Log ud</span>
                </button>
              ) : (
                <button role="menuitem" onClick={() => { setOpen(false); onRequestLogin(); }} className={`${item} font-semibold hover:bg-[#F6F5F1]`}>
                  Log ind
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function LearnPage({ standalone = false, onRequestLogin }: {
  /** true on the web, where Learn is the whole page (no app bar above it). */
  standalone?: boolean;
  onRequestLogin?: () => void;
}) {
  const [tab, setTab] = useState<LearnTab>(readTab);
  const [coursePage, setCoursePage] = useState<string | null>(readCoursePage);
  const overblik = useOverblikState();
  const pick = (t: LearnTab) => {
    setTab(t);
    try { localStorage.setItem("nl-learn-tab", t); } catch { /* per-device convenience */ }
  };
  const openCoursePage = (key: string | null) => { setCoursePage(key); writeCoursePage(key); };
  // the menu's Courses always lands on the overview
  const pickFromMenu = (t: LearnTab) => { if (t === "courses") openCoursePage(null); pick(t); };
  const wide = tab === "overblik" || tab === "courses" || tab === "review";
  return (
    <CourseProvider>
      {/* Global på touch: klæber til ethvert fokuseret tekstfelt i Learn. */}
      <MathKeyboardBar />
      {/* Universel Calc/Python-dock — virker også oven på Review-overlayet. */}
      <ToolDock />
      <div className={`flex-1 overflow-y-auto bg-[#F6F5F1] text-[#1A1A24] ${standalone ? "" : "-mx-6 -mb-6 -mt-5"}`}
           style={{ ["--nl-chrome" as string]: standalone ? "0px" : "65px" }}>
        <div className="mx-auto flex max-w-[1760px] flex-col gap-3 px-3 pb-16 pt-3 sm:px-4 md:pb-20">
          <OverblikHeader state={overblik}
            right={<ViewMenu tab={tab} onPick={pickFromMenu} onRequestLogin={standalone ? onRequestLogin : undefined} />} />
          <div className={`mx-auto flex w-full flex-col gap-6 md:gap-8 ${wide ? "" : "max-w-xl pt-4 md:max-w-2xl md:pt-6"}`}>
            {tab === "overblik" && <OverblikLayout state={overblik} onOpenCourseTab={() => pick("paths")}
              onOpenPensum={(key) => { openCoursePage(key); pick("courses"); }} />}
            {tab === "paths" && (
              <>
                <PathPanel />
                <ChallengePanel />
                <SprintPanel />
                <InfinitePanel />
                <StatsPanel />
              </>
            )}
            {tab === "review" && (
              <Suspense fallback={<div className="h-[max(520px,calc(100dvh-var(--nl-chrome,0px)-84px))] rounded-2xl border border-[#E3E2DC] bg-[#F7F6F2]" />}>
                <ReviewGraphPage />
              </Suspense>
            )}
            {tab === "courses" && (
              <CoursesTab state={overblik} page={coursePage} onOpenPage={openCoursePage}
                onOpenPaths={() => pick("paths")} />
            )}
          </div>
        </div>
      </div>
    </CourseProvider>
  );
}

/** Overblik: to kolonner — læringssti-statistikken til venstre, dagen +
 *  review + eksamenskortene i den dobbelt så brede højrekolonne. På smalle
 *  skærme stakkes med GØR-fladen først; statistikken er orientering.
 *  Roadmap-træet, I/O-grafen og lektions-tidslinjen blev pensioneret
 *  2026-11-07 (eksamenerne overstået) — PathStatsPanel afløste dem.
 *  v2 (2026-11-29): den igangværende BLOK leder siden — OverblikTop (designet
 *  på et canvas først): én header-boks med blok- og kortstatistik, tidslinje
 *  til venstre, hele læringsgrafen i midten og de tre pensum-grafer (HPPS,
 *  AADS, HQP) stablet til højre, alle i concept map-stilen fra Vault. Review
 *  og stierne følger under.
 *  v3 (2026-11-30): dagsplanen (TodayPanel / lr_daily_plan) fjernet fra
 *  Overblik efter hans ønske — filen og edge-funktionen er urørte. */
function OverblikLayout({ state, onOpenCourseTab, onOpenPensum }: {
  state: OverblikState; onOpenCourseTab: () => void; onOpenPensum: (courseKey: string) => void;
}) {
  return (
    <div className="flex flex-col gap-8">
      <OverblikTop state={state} onOpenPensum={onOpenPensum} />
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-3">
        <div className="order-2 flex flex-col gap-6 lg:order-1 lg:col-span-1 lg:sticky lg:top-4">
          <DojoPanel />
          <PathStatsPanel onOpenCourseTab={onOpenCourseTab} />
        </div>
        <div className="order-1 flex flex-col gap-6 lg:order-2 lg:col-span-2">
          <ReviewPanel />
          <CodePanel />
        </div>
      </div>
    </div>
  );
}

/** Courses, inside the CourseProvider: a course page's path button selects
 *  that book path on the Paths tab. */
function CoursesTab({ state, page, onOpenPage, onOpenPaths }: {
  state: OverblikState; page: string | null; onOpenPage: (key: string | null) => void; onOpenPaths: () => void;
}) {
  const { setCourseKey } = useCourse();
  return (
    <CoursesPanel state={state} page={page} onOpenPage={onOpenPage}
      onOpenPath={(k: CourseKey) => { setCourseKey(k); onOpenPaths(); }} />
  );
}
