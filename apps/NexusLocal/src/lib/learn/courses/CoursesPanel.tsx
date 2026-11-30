/**
 * Courses (2026-11-30) — was the Pensum tab. An overview of the university
 * courses as cards grouped by block; a card opens that course's own page.
 * The exam trainers that had their own Eksamen tab now sit on their course's
 * page (MLA, MatAn, REX).
 *
 * Absent is never zero: a pensum that has not loaded says so, deadlines need a
 * session and say so, a course with no pensum shows what it does have.
 */
import { BLOCK, inDaysLabel, type Deadline } from "../front/frontData";
import { dm, shortTitle } from "../front/overblikData";
import type { OverblikState } from "../front/OverblikTop";
import type { PensumData, PerfState } from "../pensum/pensumData";
import { ORDER, PensumCourseView, STATUS } from "../pensum/PensumPanel";
import { ExamPanel } from "../ExamPanel";
import { RexOralPanel } from "../RexOralPanel";
import { getCourse, type CourseKey } from "../courses";
import { BLOCKS, COURSE_DOT, UNI_COURSES, type BlockKey, type UniCourse } from "./catalog";

const RED = "#B42318";

export function CoursesPanel({ state, page, onOpenPage, onOpenPath }: {
  state: OverblikState;
  page: string | null;
  onOpenPage: (key: string | null) => void;
  onOpenPath: (key: CourseKey) => void;
}) {
  const course = UNI_COURSES.find((c) => c.key === page);
  if (course) return <CoursePage course={course} state={state} onBack={() => onOpenPage(null)} onOpenPath={onOpenPath} />;

  return (
    <div className="flex flex-col gap-8">
      {(Object.keys(BLOCKS) as BlockKey[]).map((b) => (
        <section key={b} className="flex flex-col gap-3">
          <h2 className="flex items-baseline gap-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-[#6E6E78]">
            {BLOCKS[b].label} · {BLOCKS[b].status}
            {b === "b2" && <span className="font-normal normal-case tracking-normal text-[#9A9AA8]">eksamen {dm(BLOCK.examMonday)}</span>}
          </h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {UNI_COURSES.filter((c) => c.block === b).map((c) => (
              <CourseCard key={c.key} course={c} state={state} onOpen={() => onOpenPage(c.key)} />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

// ── overview card ────────────────────────────────────────────────────────────

function counts(xs: { state: PerfState }[]): Record<PerfState, number> {
  const r: Record<PerfState, number> = { good: 0, mixed: 0, lacking: 0, unknown: 0 };
  for (const x of xs) r[x.state] += 1;
  return r;
}

function StateBar({ data }: { data: PensumData }) {
  const c = counts(data.concepts);
  const total = Math.max(1, data.concepts.length);
  return (
    <div className="flex flex-col gap-1.5">
      <span className="flex h-[6px] w-full overflow-hidden rounded-full bg-[#F1F0EB]">
        {ORDER.filter((s) => c[s] > 0).map((s) => (
          <span key={s} title={`${c[s]} ${STATUS[s].label}`}
            style={{ width: `${(100 * c[s]) / total}%`, background: s === "unknown" ? "#D6D5DD" : STATUS[s].color }} />
        ))}
      </span>
      <span className="flex flex-wrap gap-x-2.5 text-[11px] text-[#62626C]">
        {ORDER.filter((s) => c[s] > 0).map((s) => (
          <span key={s} className="tabular-nums"><span style={{ color: s === "unknown" ? "#9A9AA8" : STATUS[s].color }}>{STATUS[s].glyph}</span> {c[s]}</span>
        ))}
      </span>
    </div>
  );
}

function courseDeadlines(course: UniCourse, deadlines: OverblikState["deadlines"]): Deadline[] | "nosession" | null | undefined {
  if (!course.deadlines) return [];
  if (deadlines === undefined || deadlines === null || deadlines === "nosession") return deadlines;
  return deadlines.filter((d) => d.course === course.deadlines);
}

function NextDeadline({ course, state }: { course: UniCourse; state: OverblikState }) {
  if (!course.deadlines) return null;
  const dl = courseDeadlines(course, state.deadlines);
  if (dl === "nosession") return <span className="text-[11px] text-[#9A9AA8]">Frister: log ind</span>;
  if (dl === undefined) return <span className="text-[11px] text-[#9A9AA8]">…</span>;
  if (dl === null) return <span className="text-[11px] text-[#9A9AA8]">Frister kunne ikke hentes</span>;
  const next = dl.find((d) => !d.done && d.inDays >= 0);
  if (!next) return <span className="text-[11px] text-[#9A9AA8]">Ingen kommende frister</span>;
  return (
    <span className="truncate text-[11.5px] font-semibold" style={{ color: next.inDays <= 3 ? RED : "#1A1A24" }}>
      {next.exam ? "★" : "◆"} {shortTitle(next.title)} · {inDaysLabel(next.inDays)}
    </span>
  );
}

function CourseCard({ course, state, onOpen }: { course: UniCourse; state: OverblikState; onOpen: () => void }) {
  const data = course.pensum && !course.pensum.pending ? state.pensum[course.pensum.key] : undefined;
  return (
    <button onClick={onOpen}
      className="group flex min-h-[150px] flex-col gap-3 rounded-2xl border border-[#E3E2DC] bg-white p-4 text-left transition-shadow hover:shadow-[0_6px_20px_rgba(26,26,36,0.08)]">
      <div className="flex items-center gap-2">
        <span className="h-2 w-2 rounded-full" style={{ background: COURSE_DOT[course.label] }} />
        <span className="text-[15px] font-bold">{course.label}</span>
        <span className="ml-auto text-[#9A9AA8] transition-transform group-hover:translate-x-0.5">›</span>
      </div>
      <span className="-mt-2 text-[11.5px] leading-snug text-[#6E6E78]">{course.title}</span>
      <div className="mt-auto flex flex-col gap-2">
        {course.pensum?.pending ? <span className="text-[11.5px] text-[#9A9AA8]">Afventer kursusmappe</span>
          : course.pensum ? (
              data === undefined ? <span className="text-[11.5px] text-[#9A9AA8]">Henter pensum…</span>
              : data === null ? <span className="text-[11.5px] text-[#9A9AA8]">Pensum kunne ikke hentes</span>
              : <>
                  <span className="text-[11.5px] text-[#62626C]">
                    <b className="font-semibold text-[#1A1A24]">{data.concepts.length}</b> begreber · {data.weeks.length} {data.weeks.length === 1 ? "uge" : "uger"}
                  </span>
                  <StateBar data={data} />
                </>
            )
          : course.tagline && <span className="text-[11.5px] text-[#62626C]">{course.tagline}</span>}
        <NextDeadline course={course} state={state} />
      </div>
    </button>
  );
}

// ── course page ──────────────────────────────────────────────────────────────

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#6E6E78]">{title}</h2>
      {children}
    </section>
  );
}

function CoursePage({ course, state, onBack, onOpenPath }: {
  course: UniCourse; state: OverblikState; onBack: () => void; onOpenPath: (key: CourseKey) => void;
}) {
  const dl = courseDeadlines(course, state.deadlines);
  const upcoming = Array.isArray(dl) ? dl.filter((d) => !d.done) : [];
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-8">
      <header className="flex flex-col gap-2">
        <button onClick={onBack} className="self-start text-xs font-semibold text-[#6E6E78] hover:text-[#1A1A24]">‹ Courses</button>
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="h-2.5 w-2.5 self-center rounded-full" style={{ background: COURSE_DOT[course.label] }} />
          <h1 className="text-2xl font-bold">{course.label}</h1>
          <span className="text-sm text-[#6E6E78]">{course.title}</span>
          <span className="ml-auto rounded-full bg-[#EBEAE5] px-2.5 py-0.5 text-[11px] font-semibold text-[#62626C]">
            {BLOCKS[course.block].label} · {course.block === "b2" ? `eksamen ${dm(BLOCK.examMonday)}` : BLOCKS[course.block].status}
          </span>
        </div>
        {course.note && <p className="text-sm text-[#6E6E78]">{course.note}</p>}
      </header>

      {course.deadlines && (
        <Section title="Frister">
          {dl === "nosession" ? <p className="text-sm text-[#9A9AA8]">Frister vises, når du er logget ind.</p>
            : dl === undefined ? <p className="text-sm text-[#9A9AA8]">Henter…</p>
            : dl === null ? <p className="text-sm text-[#9A9AA8]">Fristerne kunne ikke hentes.</p>
            : upcoming.length === 0 ? <p className="text-sm text-[#9A9AA8]">Ingen kommende frister.</p>
            : (
              <ul className="flex flex-col divide-y divide-[#EFEEE9] rounded-2xl border border-[#E3E2DC] bg-white">
                {upcoming.map((d) => (
                  <li key={d.id} className="flex items-baseline gap-3 px-4 py-2.5 text-sm">
                    <span className="w-12 shrink-0 tabular-nums text-[#6E6E78]">{dm(d.due)}</span>
                    <span className="min-w-0 flex-1 truncate">{d.exam ? "★ " : ""}{shortTitle(d.title)}</span>
                    <span className="shrink-0 text-xs font-semibold" style={{ color: d.inDays < 0 || d.inDays <= 3 ? RED : "#62626C" }}>
                      {inDaysLabel(d.inDays)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
        </Section>
      )}

      {course.pensum && (
        <Section title="Pensum">
          <PensumCourseView course={course.pensum} />
        </Section>
      )}

      {course.exam && (
        <Section title="Eksamen">
          {course.exam === "mla" && <ExamPanel />}
          {course.exam === "matan" && <MatAnTutorCard />}
          {course.exam === "rex" && <RexOralPanel />}
        </Section>
      )}

      {(course.lessons && !course.pensum) || course.paths?.length ? (
        <Section title="Materiale">
          <div className="flex flex-wrap gap-2">
            {course.lessons && !course.pensum && (
              <a href={course.lessons} target="_blank" rel="noreferrer"
                className="rounded-xl border border-[#E3E2DC] bg-white px-3.5 py-2 text-sm font-semibold hover:border-[#1A1A24]">
                Lektioner ↗
              </a>
            )}
            {course.paths?.map((p) => (
              <button key={p} onClick={() => onOpenPath(p)}
                className="rounded-xl border border-[#E3E2DC] bg-white px-3.5 py-2 text-left text-sm hover:border-[#1A1A24]">
                <span className="font-semibold">{getCourse(p).shortLabel}</span>
                <span className="text-[#6E6E78]"> · {getCourse(p).title} · path →</span>
              </button>
            ))}
          </div>
          {course.pensum && course.paths?.length ? (
            <p className="text-xs text-[#9A9AA8]">Bog-pathen er sit eget spor — den indgår ikke i pensum ovenfor.</p>
          ) : null}
        </Section>
      ) : null}
    </div>
  );
}

/** MatAn's exam tutor lives in its own artifact (moved here from the Eksamen tab). */
function MatAnTutorCard() {
  return (
    <section className="rounded-2xl border border-[#E3E2DC] bg-white p-5">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">MatAn · Eksamenstutor</h2>
          <p className="mt-0.5 text-xs text-black/50">
            9 opgavetyper · 39 aktive varianter med AI-censor · prøveeksamen 5. nov
          </p>
        </div>
        <a href="https://claude.ai/artifact/Qwyn8mky2X1hQ7a1SNbFxT" target="_blank" rel="noreferrer"
          className="shrink-0 rounded-lg bg-[#1A1A24] px-3 py-2 text-xs font-semibold text-white">
          Åbn tutoren ↗
        </a>
      </div>
    </section>
  );
}
