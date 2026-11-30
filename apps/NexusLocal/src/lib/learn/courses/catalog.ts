/**
 * The university courses shown under Courses (2026-11-30): the current block
 * and the one before it, as in lr_course_enrollment. Each course page is put
 * together from what already exists for it — the weekly pensum (AADS, HQP,
 * HPPS), an exam trainer (MLA, MatAn, REX), related book paths (opened on the
 * Paths tab) and the block's deadlines.
 *
 * Book paths stay SEPARATE from the pensum (course_week rule: only what is in
 * the course folder is curriculum) — a course page links to its book path, it
 * never mixes the two.
 */
import { PENSUM_COURSES, CONCEPT_MODULE, type PensumCourse } from "../pensum/pensumData";
import type { CourseKey } from "../courses";
import type { CourseLabel } from "../front/frontData";

export type BlockKey = "b2" | "b1";

export const BLOCKS: Record<BlockKey, { label: string; status: string }> = {
  b2: { label: "Blok 2", status: "nu" },
  b1: { label: "Blok 1", status: "afsluttet" },
};

export interface UniCourse {
  key: string;
  label: string;
  title: string;
  block: BlockKey;
  /** Weekly pensum built from the course folder. */
  pensum?: PensumCourse;
  /** Exam trainer that used to live on the Eksamen tab. */
  exam?: "mla" | "matan" | "rex";
  /** Book paths about the same subject, opened on the Paths tab. */
  paths?: CourseKey[];
  /** Lesson artifact. */
  lessons?: string;
  /** Deadlines are matched on this prefix (frontData's COURSE_RE). */
  deadlines?: CourseLabel;
  note?: string;
  /** One line for the overview card when there is no pensum to summarise. */
  tagline?: string;
}

const pensum = (k: PensumCourse["key"]) => PENSUM_COURSES.find((c) => c.key === k)!;

export const UNI_COURSES: UniCourse[] = [
  { key: "aads", label: "AADS", title: "Advanced Algorithms and Data Structures", block: "b2",
    pensum: pensum("aads"), paths: ["ad"], lessons: CONCEPT_MODULE, deadlines: "AADS" },
  { key: "hqp", label: "HQP", title: "Hybrid Quantum Programming", block: "b2",
    pensum: pensum("hqp"), paths: ["hqp"], lessons: CONCEPT_MODULE, deadlines: "HQP" },
  { key: "hpps", label: "HPPS", title: "High Performance Programming and Systems", block: "b2",
    pensum: pensum("hpps") },
  { key: "vr", label: "VR", title: "Virtual Reality", block: "b2", deadlines: "VR",
    tagline: "Kun frister",
    note: "Kursets struktur passer ikke til pensum-mekanismen, så her er kun fristerne." },
  { key: "mla", label: "MLA", title: "Machine Learning A", block: "b1",
    exam: "mla", paths: ["uml"], lessons: CONCEPT_MODULE, tagline: "Eksamenstræner" },
  { key: "matan", label: "MatAn", title: "Matematisk Analyse", block: "b1",
    exam: "matan", paths: ["kal"], tagline: "Eksamenstutor" },
  { key: "rex", label: "REX", title: "Probabilistic Robotics", block: "b1",
    exam: "rex", tagline: "Mundtlig træning" },
];

export const COURSE_DOT: Record<string, string> = {
  AADS: "#4F46E5", HQP: "#C026D3", HPPS: "#0E7490", VR: "#6E6E78",
  MLA: "#0F766E", MatAn: "#B45309", REX: "#BE123C",
};

/** Which course page is open (null = the overview). Per device. */
const PAGE_KEY = "nl-course-page";
export function readCoursePage(): string | null {
  try {
    const k = localStorage.getItem(PAGE_KEY);
    return UNI_COURSES.some((c) => c.key === k) ? k : null;
  } catch { return null; }
}
export function writeCoursePage(k: string | null): void {
  try { if (k) localStorage.setItem(PAGE_KEY, k); else localStorage.removeItem(PAGE_KEY); } catch { /* per device */ }
}
