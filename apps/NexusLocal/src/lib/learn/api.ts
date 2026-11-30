/**
 * Supabase access for the Learn feature. All `lr_*` tables are anon-keyed
 * (`user_id = "default"`, permissive `anon_all` RLS) — same posture as the
 * productivity stack, so every call here goes through `supabasePublic`, never
 * `supabase`. Reading these tables with the authenticated JWT returns an
 * empty set, not an error (see CLAUDE.md's "Conventions that fail silently").
 */

import { supabasePublic } from "../supabase";
import type {
  AnswerType,
  Archetype,
  ChallengeRoundSummary,
  ContentStatus,
  Drill,
  Grade,
  JudgeResult,
  Lens,
  LrChallengeRun,
  LrDisposition,
  LrItemFeedback,
  LrItemRenderRow,
  LrLearnState,
  LrMemoryState,
  LrProofContentRow,
  LrProofProgress,
  LrProofUnit,
  LrSocraticContentRow,
  LrSprintDrill,
  LrUnit,
  LrUnitContentRow,
  LrUnitProgress,
  PathUnit,
  PracticeGroup,
  PrereqEdge,
  ProofProgressStatus,
  ProofUnitEntry,
  SocraticExchangeTurn,
  SocraticQuestion,
  SprintBucketStat,
  UnitProgressStatus,
} from "./types";
import type { AttemptRow } from "./stats";

import { nodeUserId } from "../nodeUser";
import { applyBlame } from "./memory";

// Resolved per call from the node config rather than hardcoded — see
// `lib/nodeUser.ts`.

// ── Socratic judge (LEARN_PLAN.md "Socratic dialogue nodes") — the ONE call
// in this file that doesn't go through `supabasePublic`. Edge functions are
// invoked over plain HTTPS + the anon key as a Bearer token (same pattern as
// `GarminPanel.tsx`'s `functions/v1/garmin-import` call), not the
// `supabase-js` client, so a network/503/malformed-JSON failure is a plain
// `fetch` rejection or a non-2xx response `judgeAnswer` can catch cleanly and
// turn into `null` — never an exception that reaches the caller. ───────────
const PRIMER_DRILLS_URL = `${(import.meta.env.VITE_SUPABASE_URL as string).replace(/\/$/, "")}/functions/v1/primer-drills`;
const SOCRATIC_JUDGE_URL = `${(import.meta.env.VITE_SUPABASE_URL as string).replace(/\/$/, "")}/functions/v1/socratic-judge`;
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY as string;

// Content status preference when several rows exist for the same unit_id:
// live beats approved beats draft. The app never renders a plain "draft" as
// if it were finished content — see Player.tsx's "KLADDE" badge.
const STATUS_RANK: Record<ContentStatus, number> = {
  live: 2,
  approved: 1,
  draft: 0,
};

// Generic over `LrUnitContentRow` / `LrProofContentRow` — both carry the same
// `{ status, version }` shape and the same live > approved > draft, then
// highest-version-within-status resolution rule.
function bestContentRow<T extends { status: ContentStatus; version: number }>(rows: T[]): T | null {
  if (rows.length === 0) return null;
  return rows.reduce((best, row) => {
    const rankDiff = STATUS_RANK[row.status] - STATUS_RANK[best.status];
    if (rankDiff > 0) return row;
    if (rankDiff < 0) return best;
    return row.version > best.version ? row : best;
  });
}

/**
 * The path spine: every unit IN THE GIVEN COURSE, this user's progress on it
 * (defaulting to "locked"), and whether it has any content to show — one
 * round trip per table, joined client-side.
 *
 * `courseId` (`lr_unit.course_id`, `courses.ts`'s `CourseDef.courseId`) is
 * required and filters `lr_unit` — LEARN_PLAN.md "App course support": "the
 * critical fix, today it selects all units" (pre-multi-course, this function
 * had no course filter at all and returned every course's units mixed
 * together on one spine). Every caller now resolves its course via
 * `CourseContext.useCourse()` and passes `course.courseId` — there is no
 * "give me everything" mode.
 */
export async function fetchPath(courseId: number): Promise<PathUnit[]> {
  const [unitsRes, progressRes, contentRes] = await Promise.all([
    supabasePublic.from("lr_unit").select("*").eq("course_id", courseId).order("idx", { ascending: true }),
    supabasePublic.from("lr_unit_progress").select("*").eq("user_id", await nodeUserId()),
    supabasePublic.from("lr_unit_content").select("unit_id, version, status"),
  ]);

  if (unitsRes.error) throw unitsRes.error;
  if (progressRes.error) throw progressRes.error;
  if (contentRes.error) throw contentRes.error;

  const units = (unitsRes.data ?? []) as LrUnit[];
  const progressByUnit = new Map<number, UnitProgressStatus>();
  for (const p of (progressRes.data ?? []) as LrUnitProgress[]) {
    progressByUnit.set(p.unit_id, p.status);
  }

  const contentByUnit = new Map<number, ContentStatus[]>();
  for (const row of (contentRes.data ?? []) as Array<Pick<LrUnitContentRow, "unit_id" | "version" | "status">>) {
    const list = contentByUnit.get(row.unit_id) ?? [];
    list.push(row.status);
    contentByUnit.set(row.unit_id, list);
  }

  return units.map((unit) => {
    const statuses = contentByUnit.get(unit.unit_id) ?? [];
    const best = statuses.reduce<ContentStatus | null>((acc, s) => {
      if (acc === null || STATUS_RANK[s] > STATUS_RANK[acc]) return s;
      return acc;
    }, null);
    return {
      unit,
      progress: progressByUnit.get(unit.unit_id) ?? "locked",
      hasContent: statuses.length > 0,
      contentStatus: best,
    };
  });
}

/**
 * Best available content for one unit: prefer status live > approved > draft,
 * then the highest version within that status. Returns null if the unit has
 * no content rows at all.
 *
 * Returns the full row (including `version`) so callers — namely Player.tsx's
 * approve/demote control — can address exactly the row that was loaded
 * without a second lookup.
 */
export async function fetchUnitContent(unitId: number): Promise<LrUnitContentRow | null> {
  const { data, error } = await supabasePublic
    .from("lr_unit_content")
    .select("*")
    .eq("unit_id", unitId);
  if (error) throw error;
  return bestContentRow((data ?? []) as LrUnitContentRow[]);
}

/**
 * The draft → live curation transition (LEARN_PLAN.md: "Humans flip status;
 * agents only ever write `draft`"). Targets exactly one row via the table's
 * `(unit_id, version)` primary key — never a bare `eq("unit_id", …)`, which
 * would flip every version of the unit's content at once.
 */
export async function approveUnitContent(unitId: number, version: number): Promise<void> {
  const { error } = await supabasePublic
    .from("lr_unit_content")
    .update({ status: "live" })
    .eq("unit_id", unitId)
    .eq("version", version);
  if (error) throw error;
}

/**
 * The undo side of `approveUnitContent` — mistakes happen. Sets exactly one
 * row back to `draft` by its `(unit_id, version)` primary key.
 */
export async function demoteUnitContent(unitId: number, version: number): Promise<void> {
  const { error } = await supabasePublic
    .from("lr_unit_content")
    .update({ status: "draft" })
    .eq("unit_id", unitId)
    .eq("version", version);
  if (error) throw error;
}

// ── Proof side-paths (LEARN_PLAN.md "Proof side-paths (pinned, 2026-08-10)")
// — optional content branching off a mastered unit. Same anon-keyed
// `supabasePublic` posture, same live > approved > draft resolution as the
// unit-content functions above. Never touches `lr_unit_progress`,
// `lr_unit_content`, or memory/heat state — those stay Player.tsx's job via
// the normal grading path, unchanged for proof drills. ─────────────────────

/**
 * Every proof unit, this user's progress on it (defaulting to "available" —
 * the DB column's own default; a proof is available the moment its parent
 * masters, not locked-until-granted), and whether it has content — same
 * three-way join shape as `fetchPath()`. PathPanel filters this by
 * `parent_unit_id` and derives "locked" itself from the parent unit's
 * mastery; this function does no such filtering, matching `fetchPath()`'s
 * "return everything, let the caller derive display status" contract.
 */
export async function fetchProofUnits(): Promise<ProofUnitEntry[]> {
  const [proofRes, progressRes, contentRes] = await Promise.all([
    supabasePublic.from("lr_proof_unit").select("*"),
    supabasePublic.from("lr_proof_progress").select("*").eq("user_id", await nodeUserId()),
    supabasePublic.from("lr_proof_content").select("proof_id, version, status"),
  ]);

  if (proofRes.error) throw proofRes.error;
  if (progressRes.error) throw progressRes.error;
  if (contentRes.error) throw contentRes.error;

  const proofUnits = (proofRes.data ?? []) as LrProofUnit[];
  const progressByProof = new Map<number, ProofProgressStatus>();
  for (const p of (progressRes.data ?? []) as LrProofProgress[]) {
    progressByProof.set(p.proof_id, p.status);
  }

  const contentByProof = new Map<number, ContentStatus[]>();
  for (const row of (contentRes.data ?? []) as Array<Pick<LrProofContentRow, "proof_id" | "version" | "status">>) {
    const list = contentByProof.get(row.proof_id) ?? [];
    list.push(row.status);
    contentByProof.set(row.proof_id, list);
  }

  return proofUnits.map((proofUnit) => {
    const statuses = contentByProof.get(proofUnit.proof_id) ?? [];
    const best = statuses.reduce<ContentStatus | null>((acc, s) => {
      if (acc === null || STATUS_RANK[s] > STATUS_RANK[acc]) return s;
      return acc;
    }, null);
    return {
      proofUnit,
      progress: progressByProof.get(proofUnit.proof_id) ?? "available",
      hasContent: statuses.length > 0,
      contentStatus: best,
    };
  });
}

/**
 * Best available content for one proof unit: prefer status live > approved >
 * draft, then the highest version within that status. Returns null if the
 * proof has no content rows at all — callers render the quiet "ikke klar
 * endnu" state, not an error (LEARN_PLAN.md: the pilot content is authored
 * concurrently with this app slice).
 */
export async function fetchProofContent(proofId: number): Promise<LrProofContentRow | null> {
  const { data, error } = await supabasePublic.from("lr_proof_content").select("*").eq("proof_id", proofId);
  if (error) throw error;
  return bestContentRow((data ?? []) as LrProofContentRow[]);
}

/**
 * Same table, same resolution rule as `fetchProofContent` — only the return
 * type differs (`content: SocraticScript`, not `UnitContent`). `kind:
 * "socratic"` rows live in `lr_proof_content` exactly like `kind: "proof"` /
 * `"workshop"` rows do; there is no separate table (LEARN_PLAN.md "Socratic
 * dialogue nodes": "Storage: the lr_proof_* trio with kind='socratic'").
 * `approveProofContent` / `demoteProofContent` below are reused as-is for
 * socratic content — they only ever address the row by `(proof_id, version)`
 * and never look at `content`.
 */
export async function fetchSocraticContent(proofId: number): Promise<LrSocraticContentRow | null> {
  const { data, error } = await supabasePublic.from("lr_proof_content").select("*").eq("proof_id", proofId);
  if (error) throw error;
  return bestContentRow((data ?? []) as LrSocraticContentRow[]);
}

/**
 * Classify one learner answer via the `socratic-judge` edge function
 * (LEARN_PLAN.md "Runtime judge": Claude `claude-opus-5`, structured JSON —
 * "input = the question's rubric material + the learner's answer (+ short
 * exchange history); output = { verdict, facets_hit, misconception,
 * coach_md }. The judge CLASSIFIES ONLY — every question the learner sees is
 * authored.").
 *
 * **Fail-open, no exceptions**: network failure, a non-2xx status, or a
 * response that doesn't parse as JSON / doesn't carry a recognised `verdict`
 * ALL resolve to `null` — never a thrown error. `SocraticSession.tsx` reads
 * `null` as "judge unavailable for this exchange" and falls into rubric mode
 * for the rest of the session (LEARN_PLAN.md "Fail-open": "judge unavailable
 * (no ANTHROPIC_API_KEY secret, network, 503) → RUBRIC MODE ... The node
 * never breaks; the LLM upgrades it.").
 */
export async function judgeAnswer(
  question: SocraticQuestion,
  answer: string,
  history: SocraticExchangeTurn[]
): Promise<JudgeResult | null> {
  try {
    const res = await fetch(SOCRATIC_JUDGE_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      },
      // The edge function's contract (parseRequest): a NESTED `question`
      // object and history as {role, text} turns. This was flat question
      // fields + {prompt_md, answer} history for a while — every call 400'd
      // and the session silently lived in rubric mode forever (fail-open hid
      // it completely: no judge, no coach, "asks but never teaches").
      body: JSON.stringify({
        mode: "judge",
        question: {
          prompt_md: question.prompt_md,
          target_md: question.target_md,
          facets: question.facets,
          misconceptions: question.misconceptions,
        },
        answer,
        history: history.flatMap((h) => [
          { role: "tutor", text: h.prompt_md },
          { role: "learner", text: h.answer },
        ]),
      }),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || (data.verdict !== "solid" && data.verdict !== "partial" && data.verdict !== "off")) {
      return null;
    }
    return {
      verdict: data.verdict,
      facets_hit: Array.isArray(data.facets_hit) ? data.facets_hit.filter((f: unknown) => typeof f === "string") : [],
      misconception: typeof data.misconception === "string" ? data.misconception : null,
      coach_md: typeof data.coach_md === "string" ? data.coach_md : "",
    };
  } catch {
    return null;
  }
}

/**
 * Explain mode on the same edge function: the learner explicitly asked to be
 * TAUGHT, so this returns a real explanation (definitions, intuition, general
 * LA knowledge beyond the rubric — it may reveal the answer; grading is
 * untouched by it). `ask` is the learner's own optional question. Null on any
 * failure, same fail-open posture as `judgeAnswer`.
 */
export async function explainQuestion(
  question: SocraticQuestion,
  history: SocraticExchangeTurn[],
  ask?: string,
): Promise<string | null> {
  try {
    const res = await fetch(SOCRATIC_JUDGE_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      },
      body: JSON.stringify({
        mode: "explain",
        question: {
          prompt_md: question.prompt_md,
          target_md: question.target_md,
          facets: question.facets,
          misconceptions: question.misconceptions,
        },
        answer: ask ?? "",
        history: history.flatMap((h) => [
          { role: "tutor", text: h.prompt_md },
          { role: "learner", text: h.answer },
        ]),
      }),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return data && typeof data.explain_md === "string" && data.explain_md.trim()
      ? data.explain_md
      : null;
  } catch {
    return null;
  }
}

/** The draft → live curation transition for proof content — mirrors `approveUnitContent`. */
export async function approveProofContent(proofId: number, version: number): Promise<void> {
  const { error } = await supabasePublic
    .from("lr_proof_content")
    .update({ status: "live" })
    .eq("proof_id", proofId)
    .eq("version", version);
  if (error) throw error;
}

/** The undo side of `approveProofContent` — mirrors `demoteUnitContent`. */
export async function demoteProofContent(proofId: number, version: number): Promise<void> {
  const { error } = await supabasePublic
    .from("lr_proof_content")
    .update({ status: "draft" })
    .eq("proof_id", proofId)
    .eq("version", version);
  if (error) throw error;
}

/**
 * Flip a proof's progress status. Deliberately separate from
 * `setUnitProgress` — a proof completion must never touch
 * `lr_unit_progress` or trigger heat-seeding; concept credit for proof
 * drills flows only through the normal `logAttempt`/`upsertMemory` path in
 * Player.tsx's grading handler, identical to a unit's drills.
 */
export async function setProofProgress(proofId: number, status: ProofProgressStatus): Promise<void> {
  const { error } = await supabasePublic.from("lr_proof_progress").upsert(
    {
      user_id: await nodeUserId(),
      proof_id: proofId,
      status,
      ...(status === "completed" ? { completed_at: new Date().toISOString() } : {}),
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id,proof_id" }
  );
  if (error) throw error;
}

/** Record one graded attempt (drill or test question). */
export async function logAttempt(params: {
  itemRef: string;
  lens: Lens | null;
  grade: Grade;
}): Promise<void> {
  const { error } = await supabasePublic.from("lr_attempt_log").insert({
    user_id: await nodeUserId(),
    item_ref: params.itemRef,
    lens: params.lens,
    grade: params.grade,
  });
  if (error) throw error;
}

/** Fetch current memory state for a set of concepts (missing = never bootstrapped). */
export async function fetchMemoryStates(
  conceptIds: string[]
): Promise<Record<string, LrMemoryState>> {
  if (conceptIds.length === 0) return {};
  const { data, error } = await supabasePublic
    .from("lr_memory_state")
    .select("*")
    .eq("user_id", await nodeUserId())
    .in("concept_id", conceptIds);
  if (error) throw error;
  const out: Record<string, LrMemoryState> = {};
  for (const row of (data ?? []) as LrMemoryState[]) {
    out[row.concept_id] = row;
  }
  return out;
}

/** Upsert a full memory-state row (alpha/beta/heat/lens_counts already computed by memory.ts). */
export async function upsertMemory(state: LrMemoryState): Promise<void> {
  const { error } = await supabasePublic
    .from("lr_memory_state")
    .upsert({ ...state, user_id: await nodeUserId() }, { onConflict: "user_id,concept_id" });
  if (error) throw error;
}

/**
 * Batched direct-prerequisite lookup — `lr_concept_prereq(prereq_id,
 * concept_id)`, one row per edge (migration `20260806190000`, mirrors
 * `concept_prereq` in the LearnAndRetain source 1:1). One hop only: this
 * returns each input concept's own `prereq_id`s, never walking further up
 * the DAG — the "blame propagation" pinned charter (LEARN_PLAN.md "DAG-v2
 * review brain") is explicit that blame is "never recursive (one hop)".
 * Returns `{ concept_id: prereq_id[] }`; concepts with no prereqs (roots)
 * are simply absent from the result, not mapped to `[]`.
 */
export async function fetchDirectPrereqs(conceptIds: string[]): Promise<Record<string, string[]>> {
  if (conceptIds.length === 0) return {};
  const { data, error } = await supabasePublic
    .from("lr_concept_prereq")
    .select("concept_id, prereq_id")
    .in("concept_id", conceptIds);
  if (error) throw error;
  const out: Record<string, string[]> = {};
  for (const row of (data ?? []) as { concept_id: string; prereq_id: string }[]) {
    (out[row.concept_id] ??= []).push(row.prereq_id);
  }
  return out;
}

/**
 * Blame-propagation orchestration (LEARN_PLAN.md "DAG-v2 review brain",
 * item 3) — the fetch→apply→upsert wiring around `memory.applyBlame`'s pure
 * computation. Called fire-and-forget after a grading path's normal
 * `applyGrade`/`upsertMemory` updates, same pattern as `logAttempt`
 * elsewhere in this file: callers do `applyBlamePropagation(...).catch(...)`
 * and never await it inline.
 *
 * `gradedConceptIds` are the concept(s) just graded (a whole practice
 * group's `concept_ids` for Player/Review, one challenge drill's tagged
 * concepts, or a single Infinite-exercise concept — callers pass whatever
 * shares `grade`/`weight`). Skips the network round-trip entirely when
 * `grade` isn't 0/1 (memory.py:377's gate, mirrored in `applyBlame`) or
 * there's nothing to grade.
 *
 * Mirrors `_propagate_to_dag_neighbors`'s own "skip prereqs with no
 * existing memory_state row" behavior (memory.py:359–361, `if not
 * state_resp.data: continue`) — a prereq never attempted has no evidence to
 * revise, so it is left out of `fetchMemoryStates`' result and never
 * bootstrapped here.
 */
export async function applyBlamePropagation(
  gradedConceptIds: string[],
  grade: Grade,
  weight: number = 1.0
): Promise<void> {
  if ((grade !== 0 && grade !== 1) || gradedConceptIds.length === 0) return;

  const prereqMap = await fetchDirectPrereqs(gradedConceptIds);
  const prereqIds = Array.from(new Set(Object.values(prereqMap).flat()));
  if (prereqIds.length === 0) return;

  const states = await fetchMemoryStates(prereqIds);
  const existing = prereqIds.map((id) => states[id]).filter((s): s is LrMemoryState => s != null);
  if (existing.length === 0) return;

  const blamed = applyBlame(existing, grade, weight);
  await Promise.all(blamed.map((state) => upsertMemory(state)));
}

/** Flip a unit's progress status. Pass `masteredAt` when status transitions to "mastered". */
export async function setUnitProgress(
  unitId: number,
  status: UnitProgressStatus,
  masteredAt?: string
): Promise<void> {
  const { error } = await supabasePublic.from("lr_unit_progress").upsert(
    {
      user_id: await nodeUserId(),
      unit_id: unitId,
      status,
      ...(masteredAt ? { mastered_at: masteredAt } : {}),
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id,unit_id" }
  );
  if (error) throw error;
}

/**
 * The server-computed verdict row (blocking_state pattern). A missing row
 * means "no verdict has ever been computed" — NEVER "nothing due". Callers
 * must render that as "ingen dom endnu", not as an empty due queue.
 */
export async function fetchLearnState(): Promise<LrLearnState | null> {
  const { data, error } = await supabasePublic
    .from("lr_learn_state")
    .select("*")
    .eq("user_id", await nodeUserId())
    .maybeSingle();
  if (error) throw error;
  return (data as LrLearnState | null) ?? null;
}

/** How many times (any grade) this user has attempted each of the given drill ids. */
async function fetchAttemptCounts(itemRefs: string[]): Promise<Record<string, number>> {
  if (itemRefs.length === 0) return {};
  const { data, error } = await supabasePublic
    .from("lr_attempt_log")
    .select("item_ref")
    .eq("user_id", await nodeUserId())
    .in("item_ref", itemRefs);
  if (error) throw error;
  const counts: Record<string, number> = {};
  for (const row of (data ?? []) as Array<{ item_ref: string }>) {
    counts[row.item_ref] = (counts[row.item_ref] ?? 0) + 1;
  }
  return counts;
}

/**
 * Which of these drills this user has already graded at least once — i.e. the
 * Player's "solved" set, recovered from `lr_attempt_log`.
 *
 * Same definition of "solved" the Player uses in-session (a drill counts once
 * it has been graded, at any grade), just persisted. The layered flow needs it
 * for continuity: re-entering a unit resumes at the first layer with unsolved
 * drills, and the test's `unlock_ratio` no longer resets every time the
 * overlay is closed.
 *
 * Failures are the caller's to swallow — an empty set means "no evidence of
 * solving", which keeps the test gate closed rather than opening it, the same
 * fail-toward-still-gated posture the productivity stack uses.
 */
export async function fetchSolvedDrillIds(drillIds: string[]): Promise<Set<string>> {
  const counts = await fetchAttemptCounts(drillIds);
  return new Set(Object.keys(counts));
}

const REVIEW_QUEUE_SIZE = 30; // was 10; raised with the day-cap (90) so a session is a third of the day, not a ninth

// ── Card flags ──────────────────────────────────────────────────────────────
// A user judgement that a specific card is broken. `item_ref` is the drill id
// (same key as lr_attempt_log), so authored and synthesized drills flag the
// same way. Unresolved flags are excluded from every future review queue;
// clearing `resolved_at` (manual, after fixing the card) lets it back in.

export const CARD_FLAG_REASONS = [
  { value: "duplicate", label: "Duplicate" },
  { value: "missing_info", label: "Missing information" },
  { value: "unclear", label: "Unclear" },
  { value: "wrong", label: "Wrong" },
  { value: "bad", label: "Bad card" },
] as const;
export type CardFlagReason = (typeof CARD_FLAG_REASONS)[number]["value"];

/** One active flag per card: flagging again replaces the reason. */
export async function flagCard(params: {
  itemRef: string;
  conceptId: string | null;
  reason: CardFlagReason;
}): Promise<void> {
  const { error } = await supabasePublic.from("lr_card_flags").upsert(
    {
      user_id: await nodeUserId(),
      item_ref: params.itemRef,
      concept_id: params.conceptId,
      reason: params.reason,
      resolved_at: null,
    },
    { onConflict: "user_id,item_ref" }
  );
  if (error) throw error;
}

/** Drill ids with an unresolved flag — the review queue's exclusion set. */
export async function fetchFlaggedItemRefs(): Promise<Set<string>> {
  const { data, error } = await supabasePublic
    .from("lr_card_flags")
    .select("item_ref")
    .eq("user_id", await nodeUserId())
    .is("resolved_at", null);
  if (error) throw error;
  return new Set((data ?? []).map((r) => r.item_ref as string));
}

/** One resolved drill in a review session, plus the bookkeeping ReviewSession.tsx needs. */
export interface ReviewQueueItem {
  drill: Drill;
  // The drill's own practice group — grading credits every concept in
  // `group.concept_ids`, exactly like Player.tsx's Practice step.
  group: PracticeGroup;
  archetype: Archetype;
  // The due concept this item was selected to cover (may differ from every
  // id in group.concept_ids — a group can span several concepts).
  conceptId: string;
  unitId: number;
}

/**
 * Builds a flat, concept-level review queue (~`REVIEW_QUEUE_SIZE` drills)
 * from `lr_learn_state.due_concepts` (LEARN_PLAN.md's pinned Phase 3
 * contract — already sorted by priority desc, capped at 30 server-side).
 *
 * For each due concept, in priority order:
 *   1. Resolve that concept's unit's best content row (live > approved >
 *      draft, per `fetchUnitContent`).
 *   2. Collect every drill in that unit whose *group* or *own* `concept_ids`
 *      include the due concept.
 *   3. Prefer drills whose `lens` matches the concept's `least_seen_lens`
 *      (falls back to the full candidate pool when nothing matches or
 *      `least_seen_lens` is null).
 *   4. Within that pool, prefer the least-attempted drill (fewest rows in
 *      `lr_attempt_log`, ties broken by content order).
 *
 * A due concept with no resolvable drill (unit has no content yet, or the
 * concept is theory-only) is skipped, not an error — the queue is simply
 * shorter. Stops once `limit` items are collected or due concepts run out.
 *
 * Returns `null` when `lr_learn_state` has no row at all — "never
 * computed", per the blocking_state doctrine — so the UI can render "ingen
 * dom endnu" instead of a queue that merely looks empty. Returns `[]` (a
 * real, legitimate empty queue) when the row exists but nothing is due or
 * resolvable — that is a different, honest state from "unknown".
 */
/** Dagens "ryk-tilbage"-regel, delt mellem køen og panelets tæller så de to
 *  aldrig kan være uenige om hvad "klaret i dag" betyder: et kort besvaret
 *  inden for de sidste 20 timer er ikke due — medmindre det blev besvaret
 *  "igen" (stability ≤ 1), som pr. kalibreringen MÅ vende tilbage samme dag.
 *  Det er denne regel der gør en afbrudt session genoptagelig: hver grading
 *  skriver `last_reviewed` med det samme, så næste åbning serverer kun
 *  resten. */
export function filterStillDue<T extends { concept_id: string }>(
  due: T[],
  states: Record<string, LrMemoryState>
): T[] {
  const nowMs = Date.now();
  return due.filter((d) => {
    const m = states[d.concept_id];
    if (!m?.last_reviewed) return true;
    const hoursAgo = (nowMs - new Date(m.last_reviewed).getTime()) / 3_600_000;
    return hoursAgo >= 20 || (m.stability_days ?? 1) <= 1;
  });
}

export async function fetchReviewQueue(limit: number = REVIEW_QUEUE_SIZE): Promise<ReviewQueueItem[] | null> {
  const state = await fetchLearnState();
  if (!state) return null;

  let due = state.due_concepts ?? [];
  if (due.length === 0) return [];

  // ⚠️ Samme ryk-tilbage-i-dag-filter som memoryWideDue, men for det
  // KLASSISKE spor: lr_learn_state genberegnes kun hvert ~15. minut, så
  // "runde 2" lige efter "runde 1" fik præcis samme due-liste serveret
  // igen (brugerrapporteret 2026-10-18: to runder i træk, flere identiske
  // kort). Et kort besvaret inden for de sidste 20 timer er ikke due —
  // medmindre det blev besvaret "igen" (stability ≤ 1), som pr.
  // kalibreringen MÅ vende tilbage samme dag. Fail-open: kan memory-
  // tilstanden ikke læses, står den oprindelige kø urørt.
  try {
    const states = await fetchMemoryStates(due.map((d) => d.concept_id));
    // Alle due netop gennemgået = ægte tom kø i dag ("alt klaret"), ikke en fejl.
    due = filterStillDue(due, states);
    if (due.length === 0) return [];
  } catch { /* fail-open */ }

  // Cards the user has flagged as broken never come back while the flag is
  // unresolved. Fail-open: an unreadable flag table must not empty the queue.
  let flagged = new Set<string>();
  try {
    flagged = await fetchFlaggedItemRefs();
  } catch { /* fail-open */ }

  const unitIds = Array.from(new Set(due.map((d) => d.unit_id)));
  const contentEntries = await Promise.all(
    unitIds.map(async (uid) => [uid, await fetchUnitContent(uid).catch(() => null)] as const)
  );
  const contentByUnit = new Map(contentEntries);

  type Candidate = { drill: Drill; group: PracticeGroup; archetype: Archetype };
  const perConcept = new Map<string, Candidate[]>();
  const allCandidateIds = new Set<string>();

  for (const dc of due) {
    const row = contentByUnit.get(dc.unit_id);
    const content = row?.content;
    if (!content) continue;
    const candidates: Candidate[] = [];
    for (const group of content.practice) {
      const groupCovers = group.concept_ids.includes(dc.concept_id);
      for (const drill of group.drills) {
        const drillCovers = groupCovers || (drill.concept_ids?.includes(dc.concept_id) ?? false);
        if (flagged.has(drill.id)) continue;
        if (drillCovers) {
          candidates.push({ drill, group, archetype: group.archetype });
          allCandidateIds.add(drill.id);
        }
      }
    }
    // Review happens standing on the metro: serve only machine-checkable
    // drills (tiles, true/false, numeric, vector, choice) — a self-graded
    // `text` card ("show solution", rate yourself) is a reading exercise,
    // not a review rep, and it is unanswerable one-handed on a phone. A
    // concept whose unit authored ONLY text drills keeps them as fallback:
    // dropping it from the queue entirely would leave it due forever.
    const fast = candidates.filter((c) => c.drill.answer_type !== "text");
    if (fast.length > 0) perConcept.set(dc.concept_id, fast);
    else if (candidates.length > 0) perConcept.set(dc.concept_id, candidates);
  }

  // ⚠️ Due concepts the unit content cannot serve (2026-11-30: 84 of 90 —
  // 58 had no unit at all, mostly Modern C; 23 had a unit with no drill for
  // them; 3 pointed at a unit without content) used to fall out of the
  // classic track entirely, and the queue came up at 15 instead of 30. They
  // now go through the same fallback chain as the memory-wide track:
  // authored drills in any unit that covers them → the drill bank → a
  // synthesised choice card. Flagged cards are skipped at every step.
  const unserved = due.filter((dc) => !perConcept.has(dc.concept_id)).slice(0, Math.ceil(limit * 1.5));
  const fallback = await resolveFallbackItems(unserved.map((dc) => dc.concept_id), flagged)
    .catch(() => new Map<string, ReviewQueueItem>());

  let attemptCounts: Record<string, number> = {};
  try {
    attemptCounts = await fetchAttemptCounts(Array.from(allCandidateIds));
  } catch {
    // Best-effort ranking signal only — an unattempted-looking pool (all
    // zero counts) still yields a valid, deterministic pick.
  }

  // One card once per session: a group drill credits every concept in its
  // group, so several due concepts could resolve to the SAME card and it was
  // served twice in one session (seen 2026-11-30 — mc-191-b1, prob_m1_u1-p1-d2
  // …). A concept whose only card is already queued is covered by that card.
  const usedDrills = new Set<string>();
  const pickFor = (dc: (typeof due)[number]): ReviewQueueItem | null => {
    const all = perConcept.get(dc.concept_id);
    const candidates = all?.filter((c) => !usedDrills.has(c.drill.id));
    if (!candidates || candidates.length === 0) {
      if (all && all.length > 0) return null;
      const fb = fallback.get(dc.concept_id);
      return fb && !usedDrills.has(fb.drill.id) ? fb : null;
    }

    let pool = candidates;
    if (dc.least_seen_lens) {
      const lensMatched = candidates.filter((c) => c.drill.lens === dc.least_seen_lens);
      if (lensMatched.length > 0) pool = lensMatched;
    }

    let best = pool[0];
    let bestCount = attemptCounts[best.drill.id] ?? 0;
    for (const c of pool.slice(1)) {
      const count = attemptCounts[c.drill.id] ?? 0;
      if (count < bestCount) {
        best = c;
        bestCount = count;
      }
    }

    return {
      drill: best.drill,
      group: best.group,
      archetype: best.archetype,
      conceptId: dc.concept_id,
      unitId: dc.unit_id,
    };
  };

  // Det klassiske spor (learn-evaluate's due_concepts) må ikke fylde hele
  // køen: med 30 LA-koncepter due og en kø på 10 kørte memory-wide-
  // udvidelsen nedenfor ALDRIG, og Review var ren Lineær Algebra uanset
  // hvor meget andet brugeren havde haft om. Cap'en reserverer pladser;
  // top-up-løkken efter udvidelsen giver dem tilbage hvis resten af
  // hukommelsen ikke kan fylde dem — køen bliver aldrig kortere af det.
  const classicCap = Math.min(limit, Math.ceil(limit * 0.6));
  const items: ReviewQueueItem[] = [];
  for (const dc of due) {
    if (items.length >= classicCap) break;
    const item = pickFor(dc);
    if (item) { items.push(item); usedDrills.add(item.drill.id); }
  }

  // ── Resten af køen: ALT brugeren har haft om, ikke kun mestrede paths ──
  // Path-grænsen gjorde Review til ren Lineær Algebra: learn-evaluate regner
  // kun koncepter fra mestrede units som "retained", så eksamenskursernes
  // (bog-ingesterede) koncepter nåede aldrig drill-maskinen. Toppen af køen
  // fyldes nu fra hele lr_memory_state: due-koncepter med evidens, uanset om
  // de har en unit. Koncepter uden forfattede drills får en SYNTETISERET
  // choice-drill — termen mod distraktor-titler fra samme emne — så selv et
  // bog-koncept er auto-tjekbart og telefon-hurtigt, aldrig "husk og vurder
  // selv". Deterministisk (hash-shuffle af concept_id): samme kø, samme dag.
  if (items.length < limit) {
    try {
      const extra = await memoryWideDue(
        limit - items.length,
        new Set(items.map((i) => i.conceptId)),
        flagged,
      );
      // VÆV dem ind i stedet for at hænge dem bagpå: klassisk-først betød at
      // kort 1-6 altid var LA, og den der stopper efter en håndfuld kort har
      // bogstaveligt talt kun set Lineær Algebra — præcis klagen blandingen
      // skulle løse. Interleavet er deterministisk: c1, m1, c2, m2, …
      const woven: ReviewQueueItem[] = [];
      for (let i = 0; i < Math.max(items.length, extra.length); i++) {
        if (i < items.length) woven.push(items[i]);
        if (i < extra.length && !usedDrills.has(extra[i].drill.id)) {
          woven.push(extra[i]);
          usedDrills.add(extra[i].drill.id);
        }
      }
      items.length = 0;
      items.push(...woven);
    } catch (e) {
      // Udvidelsen er additiv: fejler den, står den klassiske kø urørt.
      console.error("[learn] memoryWideDue failed", e);
    }
  }

  // Top-up: ubrugte reserverede pladser går tilbage til det klassiske spor,
  // så en tom/kort memory-wide-kø aldrig gør Review kortere end før cap'en.
  if (items.length < limit) {
    const taken = new Set(items.map((i) => i.conceptId));
    for (const dc of due) {
      if (items.length >= limit) break;
      if (taken.has(dc.concept_id)) continue;
      const item = pickFor(dc);
      if (item) { items.push(item); taken.add(dc.concept_id); usedDrills.add(item.drill.id); }
    }
  }

  return items;
}

/** Deterministisk Fisher-Yates med FNV-hash-seed — ingen Math.random, så
 *  køen flimrer ikke mellem åbninger samme dag. */
function seededShuffle<T>(arr: T[], seedStr: string): T[] {
  let h = 2166136261;
  for (let i = 0; i < seedStr.length; i++) { h ^= seedStr.charCodeAt(i); h = Math.imul(h, 16777619); }
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    const j = (h >>> 0) % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const DUE_HEAT = 0.5;
const DUE_COMP = 0.6;

async function memoryWideDue(
  want: number,
  excluded: Set<string>,
  flagged: Set<string> = new Set(),
): Promise<ReviewQueueItem[]> {
  const userId = await nodeUserId();
  const now = new Date();
  const mem = await supabasePublic.from("lr_memory_state")
    .select("concept_id, value_alpha, value_beta, heat, last_decayed, last_reviewed, stability_days")
    .eq("user_id", userId);
  if (mem.error) throw mem.error;

  const needy = (mem.data ?? [])
    .map((r) => {
      const a = r.value_alpha ?? 1, b = r.value_beta ?? 1;
      const mean = a / (a + b);
      const decayed = r.last_decayed
        ? (r.heat ?? 0) * Math.exp(-(Math.log(2) / 24) * Math.max(0, (now.getTime() - new Date(r.last_decayed).getTime()) / 3_600_000))
        : (r.heat ?? 0);
      return {
        id: r.concept_id as string, mean, decayed, evidence: a + b - 2,
        reviewedHoursAgo: r.last_reviewed
          ? (now.getTime() - new Date(r.last_reviewed as string).getTime()) / 3_600_000
          : Infinity,
        stability: (r.stability_days as number | null) ?? 1,
      };
    })
    // ⚠️ Ryk-tilbage-i-dag-filteret: et kort besvaret for nylig er IKKE due
    // igen samme dag — det var kilden til "samme kort, session efter
    // session" (brugerrapporteret 2026-10-18): lav-kompetence-klausulen
    // (mean < 0.6) holdt netop gennemgåede kort i puljen, og den
    // deterministiske sortering serverede dem forrest igen. Undtagelsen er
    // "igen"-svar (stability ≤ 1): de MÅ komme tilbage inden for dagen —
    // det er hele kalibreringen fra 2026-10-15.
    .filter((m) => m.reviewedHoursAgo >= 20 || m.stability <= 1)
    .filter((m) => m.evidence >= 1 && !excluded.has(m.id) &&
      (m.decayed < DUE_HEAT || m.mean < DUE_COMP))
    // mest trængende først: lav kompetence og kold hukommelse vægter op
    .sort((x, y) => (x.mean + x.decayed) - (y.mean + y.decayed));

  // Round-robin over emne-buckets (slug-præfiks før første '-'): LA alene
  // har ~150 due-koncepter i lr_memory_state, så en ren trængende-først-
  // rækkefølge gav de reserverede pladser tilbage til LA — præcis det
  // denne udvidelse skulle modvirke. Én fra hver bucket pr. runde, mest
  // trængende bucket først, giver spredning uden at opfinde en kursustabel.
  const buckets = new Map<string, typeof needy>();
  for (const m of needy) {
    const key = m.id.split("-")[0];
    const arr = buckets.get(key);
    if (arr) arr.push(m); else buckets.set(key, [m]);
  }
  const due: typeof needy = [];
  // Buckets det klassiske spor allerede dækker (LA i praksis) bagerst:
  // de reserverede pladser findes for VARIATION, og en runde der starter
  // med 'la' giver den første af dem tilbage til netop det spor der fyldte
  // resten af køen.
  const excludedPrefixes = new Set([...excluded].map((id) => id.split("-")[0]));
  const queues = Array.from(buckets.entries())
    .sort(([a], [b]) => Number(excludedPrefixes.has(a)) - Number(excludedPrefixes.has(b)))
    .map(([, q]) => q);
  for (let round = 0; due.length < want * 3; round++) {
    let added = false;
    for (const q of queues) {
      if (round < q.length && due.length < want * 3) { due.push(q[round]); added = true; }
    }
    if (!added) break;
  }
  if (!due.length) return [];

  const rows = await supabasePublic.from("lr_concept")
    .select("concept_id, t_id, title, description")
    .in("concept_id", due.map((d) => d.id));
  if (rows.error) throw rows.error;
  const byId = new Map((rows.data ?? []).map((r) => [r.concept_id as string, r]));

  const items: ReviewQueueItem[] = [];
  // Flagged cards are skipped HERE, before the count — filtering the
  // returned list afterwards (as before) silently shortened the queue by
  // every flagged card the memory track happened to pick.
  const authored = await authoredItemsFor(due.map((d) => d.id), flagged).catch(() => new Map<string, ReviewQueueItem>());
  const bank = await bankItemsFor(due.filter((d) => !authored.has(d.id)).map((d) => d.id), "memdue-");
  for (const d of due) {
    if (items.length >= want) break;
    const fromBank = bank.get(d.id);
    let item = authored.get(d.id) ?? (fromBank && !flagged.has(fromBank.drill.id) ? fromBank : undefined) ?? null;
    if (!item) {
      const synth = await synthChoiceItem(byId.get(d.id), "memdue");
      item = synth && !flagged.has(synth.drill.id) ? synth : null;
    }
    if (item) items.push(item);
  }
  return items;
}


/** Bog-beskrivelse → drill-prompt: markdown-emfase strippet, og klippet på
 *  SÆTNINGS-grænse inden for budgettet — et hårdt 300-tegns snit efterlod
 *  prompts der stoppede midt i en sætning og midt i en $$-formel. En
 *  ubalanceret $$-blok i det beholdte stykke droppes helt: halv LaTeX er
 *  støj, ingen LaTeX er bare kortere. Null når der ikke er en hel, brugbar
 *  sætning at stille spørgsmålet over. */
function clipForPrompt(raw: string, budget = 380): string | null {
  const clean = raw.replace(/[*_]/g, "").replace(/\s+/g, " ").trim();
  let out = clean;
  if (clean.length > budget) {
    const sentences = clean.match(/[^.!?]*[.!?]+(?:\s|$)/g) ?? [];
    out = "";
    for (const s of sentences) {
      if ((out + s).length > budget) break;
      out += s;
    }
    out = out.trim();
    // ingen hel sætning inden for budgettet → ord-klip med ærlig ellipse
    if (out.length < 60) {
      const cut = clean.slice(0, budget);
      out = cut.slice(0, Math.max(cut.lastIndexOf(" "), 60)).trim() + " …";
    }
  }
  // ulige antal $$ = en formel blev åbnet men aldrig lukket i klippet
  if (((out.match(/\$\$/g) ?? []).length) % 2 === 1) {
    out = out.slice(0, out.lastIndexOf("$$")).trim();
  }
  return out.length >= 40 ? out : null;
}

/** Syntetiseret choice-drill for ét koncept: beskrivelsen som prompt, titlen
 *  blandt distraktor-titler fra samme emne-nabolag (t_id ± 2). Deterministisk
 *  (hash-shuffle af concept_id). Null når konceptet ikke kan bære en FAIR
 *  drill — struktur-/statement-titler er ikke valgmuligheder. Delt mellem
 *  memoryWideDue og fetchPrimerQueue, så de to aktiviteter aldrig driver
 *  fra hinanden. */

/** Autorerede drills for en liste koncepter: lr_unit_concept → lr_unit_content,
 *  samme kandidat-regler som fetchReviewQueue (dækker konceptet, maskin-
 *  tjekbar). Returnerer ét ReviewQueueItem pr. koncept der HAR et. Synth-kort
 *  er fallback, aldrig førstevalg — et forfattet drill med facit, hints og
 *  solution_md slår altid "hvilket begreb beskrives her?". */
async function authoredItemsFor(conceptIds: string[], flagged: Set<string> = new Set()): Promise<Map<string, ReviewQueueItem>> {
  const out = new Map<string, ReviewQueueItem>();
  if (!conceptIds.length) return out;
  const links = await supabasePublic.from("lr_unit_concept")
    .select("unit_id, concept_id").in("concept_id", conceptIds);
  if (links.error || !links.data?.length) return out;
  const byConcept = new Map<string, number[]>();
  for (const r of links.data as { unit_id: number; concept_id: string }[]) {
    const arr = byConcept.get(r.concept_id) ?? [];
    arr.push(r.unit_id);
    byConcept.set(r.concept_id, arr);
  }
  const unitIds = [...new Set((links.data as { unit_id: number }[]).map((r) => r.unit_id))];
  const contents = new Map<number, LrUnitContentRow | null>();
  await Promise.all(unitIds.map(async (uid) => {
    contents.set(uid, await fetchUnitContent(uid).catch(() => null));
  }));
  for (const cid of conceptIds) {
    for (const uid of byConcept.get(cid) ?? []) {
      const content = contents.get(uid)?.content;
      if (!content) continue;
      for (const group of content.practice) {
        const groupCovers = group.concept_ids.includes(cid);
        const drill = group.drills.find((dr) =>
          (groupCovers || (dr.concept_ids?.includes(cid) ?? false)) && dr.answer_type !== "text" && !flagged.has(dr.id));
        if (drill) {
          out.set(cid, { drill, group, archetype: group.archetype, conceptId: cid, unitId: uid });
          break;
        }
      }
      if (out.has(cid)) break;
    }
  }
  return out;
}


/** One card per concept id, through the fallback chain the memory-wide track
 *  uses (authored drill in any covering unit → drill bank → synthesised
 *  choice card), never a flagged card. Same id prefixes as memoryWideDue, so a
 *  flag set on a card from either track holds on both. */
async function resolveFallbackItems(conceptIds: string[], flagged: Set<string>): Promise<Map<string, ReviewQueueItem>> {
  const out = new Map<string, ReviewQueueItem>();
  if (!conceptIds.length) return out;
  const authored = await authoredItemsFor(conceptIds, flagged).catch(() => new Map<string, ReviewQueueItem>());
  for (const [cid, item] of authored) out.set(cid, item);
  let rest = conceptIds.filter((id) => !out.has(id));
  for (let i = 0; i < rest.length; i += 40) {
    const bank = await bankItemsFor(rest.slice(i, i + 40), "memdue-");
    for (const [cid, item] of bank) if (!flagged.has(item.drill.id)) out.set(cid, item);
  }
  rest = conceptIds.filter((id) => !out.has(id));
  if (rest.length) {
    const rows = await supabasePublic.from("lr_concept")
      .select("concept_id, t_id, title, description").in("concept_id", rest);
    const byId = new Map((rows.data ?? []).map((r) => [r.concept_id as string, r]));
    await Promise.all(rest.map(async (cid) => {
      const item = await synthChoiceItem(byId.get(cid), "memdue").catch(() => null);
      if (item && !flagged.has(item.drill.id)) out.set(cid, item);
    }));
  }
  return out;
}

/** Claude-forfattede drills fra lr_concept_drill_bank, via primer-drills-
 *  funktionen (som genererer manglende én gang og cacher). Fail-open: enhver
 *  fejl giver et tomt map, og kortene falder tilbage til synth. Returnerede
 *  drills valideres — serveren er en anden deploy-enhed end denne klient. */
async function bankItemsFor(conceptIds: string[], idPrefix: string): Promise<Map<string, ReviewQueueItem>> {
  const out = new Map<string, ReviewQueueItem>();
  if (!conceptIds.length) return out;
  try {
    const res = await fetch(PRIMER_DRILLS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
      body: JSON.stringify({ concept_ids: conceptIds.slice(0, 40) }),
    });
    if (!res.ok) return out;
    const data = await res.json().catch(() => null) as { drills?: Record<string, unknown[]> } | null;
    if (!data?.drills) return out;
    // Dagsrotation: samme kort hele dagen (deterministisk som resten af
    // køen), nyt kort i banken i morgen.
    const day = Math.floor(Date.now() / 86_400_000);
    for (const [cid, list] of Object.entries(data.drills)) {
      if (!Array.isArray(list) || !list.length) continue;
      const pick = list[day % list.length] as {
        prompt_md?: unknown; choices?: unknown; answer?: unknown; hints?: unknown;
        solution_md?: unknown; answer_type?: unknown;
      };
      // Numeric bank-kort (lesson-harvest, 2026-10-26): facit man regner sig
      // frem til — answer: {value: tal}. Valideres separat fra choice-formen.
      if (pick?.answer_type === "numeric" && typeof pick.prompt_md === "string"
          && typeof (pick.answer as { value?: unknown })?.value === "number") {
        const drill: Drill = {
          id: `${idPrefix}bank:${cid}`,
          prompt_md: pick.prompt_md,
          lens: detectConceptLens(cid),
          answer_type: "numeric",
          answer: { value: (pick.answer as { value: number }).value },
          hints: Array.isArray(pick.hints) ? (pick.hints as unknown[]).filter((h): h is string => typeof h === "string") : undefined,
          solution_md: typeof pick.solution_md === "string" ? pick.solution_md : undefined,
        };
        out.set(cid, {
          drill,
          group: { archetype: "computational", concept_ids: [cid], drills: [drill] },
          archetype: "computational",
          conceptId: cid,
          unitId: -1,
        });
        continue;
      }
      if (typeof pick?.prompt_md !== "string" || !Array.isArray(pick.choices) || pick.choices.length < 2) continue;
      const choices = pick.choices.filter((c): c is string => typeof c === "string");
      if (typeof pick.answer !== "string" || !choices.includes(pick.answer)) continue;
      const drill: Drill = {
        id: `${idPrefix}bank:${cid}`,
        prompt_md: pick.prompt_md,
        lens: detectConceptLens(cid),
        answer_type: "choice",
        choices,
        answer: { value: pick.answer },
        hints: Array.isArray(pick.hints) ? pick.hints.filter((h): h is string => typeof h === "string") : undefined,
        solution_md: typeof pick.solution_md === "string" ? pick.solution_md : undefined,
      };
      out.set(cid, {
        drill,
        group: { archetype: "conceptual", concept_ids: [cid], drills: [drill] },
        archetype: "conceptual",
        conceptId: cid,
        unitId: -1,
      });
    }
  } catch {
    // fail-open
  }
  return out;
}

/** Ingest-tekst er fuld af rå LaTeX ($\\mathbb{F}$ — 40% af beskrivelserne)
 *  og HTML-tags (<sup>, 16%) — ulæseligt på et kort. Dette er en TEKST-
 *  oprydning, ikke en renderer: kommandoer reduceres til deres argument,
 *  dollars og tags stripes. */
function cleanIngestText(raw: string): string {
  let r = raw;
  r = r.replace(/<[^>]+>/g, "");
  for (let i = 0; i < 6; i++) {
    r = r.replace(/\\(?:mathbb|mathbf|boldsymbol|mathrm|text|mathcal|operatorname)\{([^{}]*)\}/g, "$1");
  }
  r = r.replace(/\\langle/g, "⟨").replace(/\\rangle/g, "⟩")
    .replace(/\\times/g, "×").replace(/\\to\b/g, "→")
    .replace(/\\le\b/g, "≤").replace(/\\ge\b/g, "≥")
    .replace(/\\in\b/g, "∈").replace(/\\ldots|\\dots/g, "…")
    .replace(/\\lambda/g, "λ");
  r = r.replace(/\\[a-zA-Z]+/g, "").replace(/[${}]/g, "");
  return r.replace(/\s+/g, " ").trim();
}

async function synthChoiceItem(
  c: { concept_id: string; t_id: number | null; title: string | null; description: string | null } | undefined,
  idPrefix: string,
): Promise<ReviewQueueItem | null> {
  if (!c?.title || !c?.description || c.t_id == null) return null;
  if (c.title.length > 60 || c.title === c.title.toUpperCase()) return null;
  // distraktorer: titler OG beskrivelser fra samme emne-nabolag (t_id ± 2)
  const course = c.concept_id.split("-")[0];
  const sib = await supabasePublic.from("lr_concept")
    .select("concept_id, title, description")
    .gte("t_id", c.t_id - 2).lte("t_id", c.t_id + 2)
    .neq("concept_id", c.concept_id).limit(24);
  const sibs = (sib.data ?? [])
    // KUN samme kursus (id-præfiks): en DBMS-sætning blandt LA-valg
    // afslører sig selv og lærer intet.
    .filter((r) => (r.concept_id as string).split("-")[0] === course)
    .map((r) => ({ title: cleanIngestText(r.title ?? ""), description: cleanIngestText(r.description ?? "") }))
    .filter((r) => r.title && r.title !== c.title && r.title.length <= 60 && r.title !== r.title.toUpperCase());
  const titlePool = [...new Set(sibs.map((r) => r.title))];
  if (titlePool.length < 3) return null;
  const desc = clipForPrompt(c.description);
  if (!desc) return null;

  // To kortformer (term→beskrivelse-varianten er DRÆBT 2026-10-15:
  // bog-beskrivelser deler opsætningsklausul — "Lad enten F = R eller
  // F = C, lad (V, ⟨−,−⟩) være …" — så fire beskrivelses-valg var
  // identiske indtil klippegrænsen, med rå LaTeX/HTML ovenpå; ulæseligt).
  // Cloze når termen står i sin egen beskrivelse, ellers beskrivelse→term
  // på SANERET tekst.
  const cdesc = cleanIngestText(desc);
  let prompt: string;
  const term = c.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const clozeRe = new RegExp(term, "i");
  if (clozeRe.test(cdesc)) {
    prompt = `Udfyld det manglende begreb:\n\n> ${cdesc.replace(clozeRe, "_____")}`;
  } else {
    prompt = `Hvilket begreb beskrives her?\n\n> ${cdesc}`;
  }
  const choices = seededShuffle([c.title, ...seededShuffle(titlePool, c.concept_id).slice(0, 3)], c.concept_id + "|c");
  const answer = c.title;

  const drill: Drill = {
    id: `${idPrefix}:${c.concept_id}`,
    prompt_md: prompt,
    lens: detectConceptLens(c.concept_id),
    answer_type: "choice",
    choices,
    answer: { value: answer },
  };
  return {
    drill,
    group: { archetype: "conceptual", concept_ids: [c.concept_id], drills: [drill] },
    archetype: "conceptual",
    conceptId: c.concept_id,
    unitId: -1,
  };
}

/** Primer-køen: SAMME aktivitet som Repetition (auto-tjekbare drills gennem
 *  DrillCard), men scopet til dagens recap-koncepter — nøgleideerne fra de
 *  sidst læste sider, som learn-plan lagde i blocks.intro.primer_concept_ids
 *  — i stedet for due-hed. Bevarer edge-funktionens vigtigheds-orden. [] når
 *  ingen af koncepterne kan bære en fair drill (aldrig null: planen HAR en
 *  dom, der er bare intet at drille). */
export async function fetchPrimerQueue(conceptIds: string[]): Promise<ReviewQueueItem[]> {
  if (!conceptIds.length) return [];
  const rows = await supabasePublic.from("lr_concept")
    .select("concept_id, t_id, title, description")
    .in("concept_id", conceptIds);
  if (rows.error) throw rows.error;
  const byId = new Map((rows.data ?? []).map((r) => [r.concept_id as string, r]));
  const items: ReviewQueueItem[] = [];
  const authored = await authoredItemsFor(conceptIds).catch(() => new Map<string, ReviewQueueItem>());
  const bank = await bankItemsFor(conceptIds.filter((id) => !authored.has(id)), "primer-");
  for (const id of conceptIds) {
    const item = authored.get(id) ?? bank.get(id) ?? await synthChoiceItem(byId.get(id), "primer");
    if (item) items.push(item);
  }
  return items;
}

/** Kursus-lens ud fra koncept-id-præfikset — bruges kun til attempt-log-tags. */
function detectConceptLens(conceptId: string): Lens {
  return conceptId.startsWith("la-") ? "abstract" : "abstract";
}

// ── Infinite exercises (LEARN_PLAN.md "Infinite exercises", pinned
// 2026-08-10) — shuffle-practice over the ported LA exam/book item bank,
// separate from the unit path. ──────────────────────────────────────────

/**
 * One sub-part inside a `ProblemGroup`. `task_md` is the structured,
 * enrichment-cleaned ask when `lr_item_render` has a row for this item;
 * otherwise it falls back to `lr_item.prompt` verbatim (`hasRender: false`),
 * which on the raw path still carries the parent problem's duplicated
 * introduction and stray PDF-conversion HTML — see the migration's DDL
 * comment. `solution_md` is populated eagerly here (the render row is
 * already fetched, so it costs nothing extra) when a render row exists;
 * `null` otherwise, and `ExerciseSession.tsx` falls back to lazily fetching
 * `lr_written_item.solution` via `fetchItemSolution` on reveal, exactly like
 * the pre-grouping flow.
 */
export interface ProblemPart {
  item_id: number;
  slug: string;
  part_label: string | null;
  task_md: string;
  solution_md: string | null;
  hasRender: boolean;
}

/**
 * One exam/book problem, possibly multi-part. Fallback (no `lr_item_render`
 * row) items group as singletons keyed `item:<slug>` — LEARN_PLAN.md's
 * "Infinite exercises" rebuild spec. `parts` is sorted by `part_label`
 * ascending (nulls — i.e. singleton groups — sort first).
 */
export interface ProblemGroup {
  group_key: string;
  source: { title: string | null; year: number | null; source_ref: string | null };
  intro_md: string | null;
  context_md: string | null;
  parts: ProblemPart[];
  /** Min of each part's `lr_attempt_log` count — the shuffle's
   *  fewest-attempts-first bucketing signal, now computed across the whole
   *  group rather than one item. */
  attemptCount: number;
}

/** One `lr_qmatrix` row — the concept(s) an item's grading credits, and how much. */
export interface ItemConcept {
  concept_id: string;
  weight: number;
}

/**
 * Groups a flat item list into `ProblemGroup[]` using each item's
 * `lr_item_render` row (if any). Pure — no I/O — so it's unit-testable and
 * kept separate from the fetch below.
 */
function groupItems(
  items: Array<{
    item_id: number;
    slug: string;
    title: string | null;
    year: number | null;
    source_ref: string | null;
    prompt: string;
  }>,
  renderByItem: Map<number, LrItemRenderRow>,
  attemptCounts: Record<string, number>
): ProblemGroup[] {
  type Item = (typeof items)[number];
  type Bucket = { items: Item[]; renders: Map<number, LrItemRenderRow> };
  const buckets = new Map<string, Bucket>();
  for (const item of items) {
    const render = renderByItem.get(item.item_id);
    const key = render ? render.group_key : `item:${item.slug}`;
    const bucket: Bucket = buckets.get(key) ?? { items: [], renders: new Map() };
    bucket.items.push(item);
    if (render) bucket.renders.set(item.item_id, render);
    buckets.set(key, bucket);
  }

  const groups: ProblemGroup[] = [];
  for (const [group_key, bucket] of buckets) {
    let intro_md: string | null = null;
    let context_md: string | null = null;

    const parts: ProblemPart[] = bucket.items.map((item) => {
      const render = bucket.renders.get(item.item_id);
      if (render?.intro_md && intro_md === null) intro_md = render.intro_md;
      if (render?.context_md && context_md === null) context_md = render.context_md;
      return {
        item_id: item.item_id,
        slug: item.slug,
        part_label: render?.part_label ?? null,
        task_md: render?.task_md ?? item.prompt,
        solution_md: render?.solution_md ?? null,
        hasRender: !!render,
      };
    });
    parts.sort((a, b) => (a.part_label ?? "").localeCompare(b.part_label ?? ""));

    const first = bucket.items[0];
    const attemptCount = Math.min(...bucket.items.map((item) => attemptCounts[item.slug] ?? 0));

    groups.push({
      group_key,
      source: { title: first.title, year: first.year, source_ref: first.source_ref },
      intro_md,
      context_md,
      parts,
      attemptCount,
    });
  }
  return groups;
}

/**
 * The Infinite-exercises pool: every `format='written'` item whose slug
 * matches the course prefix and has a non-null `lr_written_item.solution`,
 * minus items this user has flagged broken or unclear
 * (`lr_item_feedback.exercise_broken` / `.solution_broken`), grouped into
 * `ProblemGroup[]` via `lr_item_render.group_key` (fallback items — no
 * render row yet — group as singletons; see `groupItems`).
 *
 * Three independent round trips, not one query, because PostgREST has no
 * single-request way to express "exists a solution" AND "does not exist a
 * true-flagged feedback row" together, and the render join is a separate
 * table keyed by `item_id`:
 *   1. `lr_item` inner-joined to `lr_written_item` (`!inner` join hint) with
 *      `lr_written_item.solution=not.is.null` — the inner join is what turns
 *      "no written_item row at all" into "row excluded", not null-padded.
 *   2. This user's `lr_item_feedback` rows carrying either flag, to build a
 *      client-side exclusion set.
 *   3. `lr_item_render` rows for exactly the surviving item ids — an
 *      enrichment pass fills this table concurrently (LEARN_PLAN.md), so a
 *      missing row per item is the expected steady state until it completes,
 *      not an error; those items simply group as singletons on their raw
 *      prompt (the migration's documented fallback contract).
 * A fourth, best-effort query (`fetchAttemptCounts`, already used by
 * `fetchReviewQueue`) attaches per-slug attempt counts for the shuffle's
 * ordering signal; its own failure degrades to "0 attempts everywhere" — a
 * valid, if less-informed, ordering — never a thrown error, matching this
 * file's existing best-effort-ranking-signal posture.
 *
 * `slugPrefix` (`courses.ts`'s `CourseDef.itemSlugPrefix`, e.g. `"la-"` /
 * `"dbms-"`) scopes the pool to one course's items — LEARN_PLAN.md "App
 * course support": "Challenge/review/exercise pools stay course-scoped by
 * slug/unit conventions". Sampled live 2026-08-10 for the LA pool: 401
 * `format='written'`, `slug like 'la-%'` items carry a non-null
 * `lr_written_item.solution` (of 656 `lr_written_item` rows total across
 * every course/format — LEARN_PLAN.md's "~656 items" describes that
 * unfiltered total, not this pool).
 */
export async function fetchExercisePool(slugPrefix: string): Promise<ProblemGroup[]> {
  const userId = await nodeUserId();

  const [poolRes, feedbackRes] = await Promise.all([
    supabasePublic
      .from("lr_item")
      .select("item_id, slug, title, year, source_ref, prompt, lr_written_item!inner(solution)")
      .eq("format", "written")
      .like("slug", `${slugPrefix}%`)
      .not("lr_written_item.solution", "is", null),
    supabasePublic
      .from("lr_item_feedback")
      .select("item_id")
      .eq("user_id", userId)
      .or("exercise_broken.eq.true,solution_broken.eq.true"),
  ]);
  if (poolRes.error) throw poolRes.error;
  if (feedbackRes.error) throw feedbackRes.error;

  const excluded = new Set((feedbackRes.data ?? []).map((row: { item_id: number }) => row.item_id));

  type Row = {
    item_id: number;
    slug: string | null;
    title: string | null;
    year: number | null;
    source_ref: string | null;
    prompt: string | null;
  };
  const rows = (poolRes.data ?? []) as Row[];
  const items = rows
    .filter((r) => r.slug && r.prompt && !excluded.has(r.item_id))
    .map((r) => ({
      item_id: r.item_id,
      slug: r.slug as string,
      title: r.title,
      year: r.year,
      source_ref: r.source_ref,
      prompt: r.prompt as string,
    }));

  const renderByItem = new Map<number, LrItemRenderRow>();
  if (items.length > 0) {
    const { data, error } = await supabasePublic
      .from("lr_item_render")
      .select("item_id, group_key, part_label, intro_md, task_md, context_md, solution_md")
      .in(
        "item_id",
        items.map((i) => i.item_id)
      );
    if (error) throw error;
    for (const row of (data ?? []) as LrItemRenderRow[]) {
      renderByItem.set(row.item_id, row);
    }
  }

  let counts: Record<string, number> = {};
  try {
    counts = await fetchAttemptCounts(items.map((i) => i.slug));
  } catch {
    // Best-effort ranking signal only, per this file's existing posture in
    // `fetchReviewQueue` — an all-zero pool still yields a valid ordering.
  }

  return groupItems(items, renderByItem, counts);
}

/** Lazily-fetched solution markdown for one item, revealed on "Vis løsning". */
export async function fetchItemSolution(itemId: number): Promise<string | null> {
  const { data, error } = await supabasePublic
    .from("lr_written_item")
    .select("solution")
    .eq("item_id", itemId)
    .maybeSingle();
  if (error) throw error;
  return (data as { solution: string | null } | null)?.solution ?? null;
}

/** This item's q-matrix rows — the concepts its grading credits, and each one's weight. */
export async function fetchItemConcepts(itemId: number): Promise<ItemConcept[]> {
  const { data, error } = await supabasePublic.from("lr_qmatrix").select("concept_id, weight").eq("item_id", itemId);
  if (error) throw error;
  return (data ?? []) as ItemConcept[];
}

/** Append one row to the append-only `lr_item_feedback` log. */
export async function submitItemFeedback(row: {
  itemId: number;
  difficulty: number | null;
  understood: boolean | null;
  exerciseBroken: boolean;
  solutionBroken: boolean;
  note?: string | null;
}): Promise<void> {
  const insert: Omit<LrItemFeedback, "fb_id" | "at"> = {
    user_id: await nodeUserId(),
    item_id: row.itemId,
    difficulty: row.difficulty,
    understood: row.understood,
    exercise_broken: row.exerciseBroken,
    solution_broken: row.solutionBroken,
    note: row.note ?? null,
  };
  const { error } = await supabasePublic.from("lr_item_feedback").insert(insert);
  if (error) throw error;
}

// ── Lynudfordring — timed challenge (LEARN_PLAN.md "Lynudfordring — timed
// challenge", pinned 2026-08-10; scoped chapter-checkpoint pilot added
// 2026-08-10) — a 15-minute, 3-round arcade session drawn from the same unit
// content `Player.tsx` renders, not a separate content pool. Two entry
// points: the unscoped Learn-page card (whole unlocked course) and a
// per-chapter checkpoint node on `PathPanel`'s spine (piloted at LA 2's end,
// generic by chapter). ────────────────────────────────────────────────────

/** Same `code.indexOf("·")` split `PathPanel.tsx` uses to derive a chapter
 * label ("LA 2 · U1" -> "LA 2") — duplicated here (not imported from
 * PathPanel, a UI file) so a chapter-scoped pool groups units exactly the way
 * the chapter checkpoint node that requests it does. */
function chapterOf(code: string): string {
  const i = code.indexOf("·");
  return i === -1 ? code.trim() : code.slice(0, i).trim();
}

/** Difficulty ≤ 2 drills, `text` excluded (never machine-checkable fast
 * enough for a timer), classified into exactly one of the three rounds by
 * `answer_type` and (for `choice`) the containing group's `archetype` —
 * LEARN_PLAN.md: "R1 numeric/vector/matrix + computational choice · R2
 * tiles only · R3 truefalse/conceptual choice". `numeric`/`vector`/`matrix`
 * always land in R1 regardless of archetype (only `translate` drills use
 * those types in practice, and a translate drill's numeric answer is still
 * "a quick, machine-checkable answer" in the same sense a computational
 * drill's is). `choice` needs the archetype split explicitly: a
 * `computational`/`translate` choice question is a fast fact-check (R1); a
 * `truefalse`/`conceptual` choice question is a judgment call (R3). Returns
 * `null` for `text`/`tiles`-mismatched/unknown types — fail closed, not into
 * a wrong round (tiles is handled by its own branch above this call).
 */
function classifyChallengeRound(archetype: Archetype, answerType: AnswerType): 1 | 2 | 3 | null {
  switch (answerType) {
    case "tiles":
      return 2;
    case "numeric":
    case "vector":
    case "matrix":
      return 1;
    case "choice":
      return archetype === "truefalse" || archetype === "conceptual" ? 3 : 1;
    default:
      return null;
  }
}

const CHALLENGE_MAX_DIFFICULTY = 2;
/** Exported so `ChallengeSession.tsx` can shrink its per-round queue size
 * proportionally off the same threshold rather than duplicating the number
 * (LEARN_PLAN.md's "shrink the session instead" rule, pinned 2026-08-11). */
export const CHALLENGE_MIN_POOL = 24;

export interface ChallengePoolDrill {
  drill: Drill;
  unitId: number;
  unitCode: string;
  /** `drill.concept_ids` when present, else the containing group's — same
   * "credit every concept the drill's own group covers" rule Player.tsx's
   * grading path and `fetchReviewQueue` both use. */
  conceptIds: string[];
  round: 1 | 2 | 3;
}

export interface ChallengePool {
  r1: ChallengePoolDrill[];
  r2: ChallengePoolDrill[];
  r3: ChallengePoolDrill[];
  /** True when the primary pool fell under `CHALLENGE_MIN_POOL` and the
   * fallback widened it. Unscoped: widened to every unit with content in the
   * whole course. Chapter-scoped: widened BACKWARDS only — earlier chapters
   * (by `lr_unit.idx` path order) were prepended one at a time; a later
   * chapter is never reached, even if the pool stays thin after exhausting
   * every earlier chapter (LEARN_PLAN.md's pool rule, pinned 2026-08-11).
   * Exposed so the session/panel can be transparent about it rather than
   * silently pulling in extra units. */
  widened: boolean;
}

/**
 * Builds the Lynudfordring drill pool.
 *
 * Unscoped (`opts.chapter` omitted — the Learn-page card): difficulty ≤ 2,
 * non-`text` drills from units in the *unlocked region*
 * (mastered/in_progress/available — mirrors `PathPanel.tsx`'s own status
 * derivation exactly, since `lr_unit_progress` only ever stores
 * `locked`/`in_progress`/`mastered` and "available" is a client-side read of
 * "previous unit mastered, or this one already has progress"). Falls back to
 * every unit with content in the whole course when that pool has fewer than
 * `CHALLENGE_MIN_POOL` eligible drills total. Unchanged by the 2026-08-11
 * chapter-scoping fix below.
 *
 * Chapter-scoped (`opts.chapter` set, e.g. `"LA 2"` — a `PathPanel`
 * checkpoint node): the unlocked-region rule does NOT apply — a checkpoint
 * draws from every unit in that chapter (`chapterOf(unit.code) === chapter`)
 * regardless of lock status, since the checkpoint itself is what determines
 * reachability (rendered only once ≥1 unit in the chapter is mastered — see
 * `PathPanel.tsx`), not `lr_unit_progress`.
 *
 * **Backwards-only widening (fixed 2026-08-11 — was pulling in later,
 * unseen chapters).** A chapter checkpoint must never serve material the
 * learner hasn't reached yet. When the scoped chapter alone yields fewer
 * than `CHALLENGE_MIN_POOL` drills, the nearest EARLIER chapter (by
 * `lr_unit.idx` path order — chapters occur in contiguous idx blocks, same
 * assumption `PathPanel.tsx`'s own chapter grouping makes) is prepended, one
 * chapter at a time, until the threshold is met or the start of the course
 * is reached. A later chapter is never included, no matter how thin the
 * pool stays — see `ChallengeSession.tsx` for how a still-thin pool degrades
 * the session (smaller round queues, or a round skipped entirely) instead of
 * ever widening forward.
 */
export async function fetchChallengePool(opts: { courseId: number; chapter?: string }): Promise<ChallengePool> {
  const chapter = opts.chapter;
  const path = await fetchPath(opts.courseId);
  const sorted = [...path].sort((a, b) => a.unit.idx - b.unit.idx);

  const unlockedUnitIds = new Set<number>();
  let prevMastered = true; // the first unit on the spine is never locked
  for (const pu of sorted) {
    const unlocked = pu.progress === "mastered" || pu.progress === "in_progress" || prevMastered;
    if (unlocked) unlockedUnitIds.add(pu.unit.unit_id);
    prevMastered = pu.progress === "mastered";
  }

  const withContent = sorted.filter((pu) => pu.hasContent);
  const contentPairs = await Promise.all(
    withContent.map(async (pu) => [pu.unit.unit_id, await fetchUnitContent(pu.unit.unit_id).catch(() => null)] as const)
  );
  const contentByUnit = new Map<number, LrUnitContentRow>();
  for (const [id, row] of contentPairs) if (row) contentByUnit.set(id, row);

  function collect(filterUnit: (pu: PathUnit) => boolean): ChallengePoolDrill[] {
    const out: ChallengePoolDrill[] = [];
    for (const pu of withContent) {
      if (!filterUnit(pu)) continue;
      const row = contentByUnit.get(pu.unit.unit_id);
      if (!row) continue;
      for (const group of row.content.practice) {
        for (const drill of group.drills) {
          const difficulty = drill.difficulty ?? 1;
          if (difficulty > CHALLENGE_MAX_DIFFICULTY) continue;
          const round = classifyChallengeRound(group.archetype, drill.answer_type);
          if (round === null) continue;
          out.push({
            drill,
            unitId: pu.unit.unit_id,
            unitCode: pu.unit.code,
            conceptIds: drill.concept_ids && drill.concept_ids.length > 0 ? drill.concept_ids : group.concept_ids,
            round,
          });
        }
      }
    }
    return out;
  }

  let pool: ChallengePoolDrill[];
  let widened = false;

  if (chapter) {
    // Distinct chapters in path order — first-seen while walking the full
    // idx-sorted spine (not just units with content), so "the nearest
    // earlier chapter" is well-defined even when that chapter's content
    // isn't authored yet (it will simply contribute zero drills).
    const chapterOrder: string[] = [];
    for (const pu of sorted) {
      const c = chapterOf(pu.unit.code);
      if (chapterOrder[chapterOrder.length - 1] !== c) chapterOrder.push(c);
    }
    const targetIdx = chapterOrder.indexOf(chapter);
    const included = new Set<string>([chapter]);
    let lo = targetIdx; // widening cutoff: chapterOrder[lo..targetIdx] are included
    pool = collect((pu) => included.has(chapterOf(pu.unit.code)));
    while (pool.length < CHALLENGE_MIN_POOL && targetIdx !== -1 && lo > 0) {
      lo -= 1;
      included.add(chapterOrder[lo]);
      widened = true;
      pool = collect((pu) => included.has(chapterOf(pu.unit.code)));
    }
  } else {
    pool = collect((pu) => unlockedUnitIds.has(pu.unit.unit_id));
    if (pool.length < CHALLENGE_MIN_POOL) {
      pool = collect(() => true);
      widened = true;
    }
  }

  return {
    r1: pool.filter((d) => d.round === 1),
    r2: pool.filter((d) => d.round === 2),
    r3: pool.filter((d) => d.round === 3),
    widened,
  };
}

/**
 * This user's highest-scoring run for the given scope, or `null` if none has
 * been submitted yet. `scope` is `null` for the unscoped whole-course session
 * (the Learn-page card's personal best) or a chapter label (a checkpoint
 * node's personal best) — matches whatever `submitChallengeRun` was called
 * with. Filtered client-side on `rounds.scope` rather than a server-side
 * jsonb-path query: the `rounds` column has no index for it and this table is
 * one row per completed session (a handful at most), so a full per-user scan
 * costs nothing meaningful today. Revisit with a real query (or a dedicated
 * `scope` column) if that stops being true.
 */
export async function fetchChallengeBest(scope: string | null = null): Promise<LrChallengeRun | null> {
  const { data, error } = await supabasePublic
    .from("lr_challenge_run")
    .select("*")
    .eq("user_id", await nodeUserId())
    .order("score", { ascending: false });
  if (error) throw error;
  const rows = (data ?? []) as LrChallengeRun[];
  return rows.find((r) => (r.rounds?.scope ?? null) === scope) ?? null;
}

/** Persists one completed run. Append-only — every attempt gets its own row,
 * `fetchChallengeBest` picks the max per scope. `scope` (`null` = unscoped
 * whole-course session, else a chapter label) is folded into the `rounds`
 * jsonb payload rather than a new column — see `LrChallengeRun.rounds`'s doc
 * comment in types.ts. */
export async function submitChallengeRun(row: {
  score: number;
  correct: number;
  total: number;
  bestStreak: number;
  durationSecs: number;
  rounds: ChallengeRoundSummary[];
  scope?: string | null;
}): Promise<void> {
  const { error } = await supabasePublic.from("lr_challenge_run").insert({
    user_id: await nodeUserId(),
    score: row.score,
    correct: row.correct,
    total: row.total,
    best_streak: row.bestStreak,
    duration_secs: row.durationSecs,
    rounds: { scope: row.scope ?? null, rounds: row.rounds },
  });
  if (error) throw error;
}

// ── Generalprøve (LEARN_PLAN.md "Generalprøve — the final canvas node",
// pinned 2026-08-17 — P1 slice). Same anon-keyed `supabasePublic` posture as
// everything else in this file: `lr_disposition` / `lr_concept_prereq` /
// `lr_unit_concept` all carry `anon_all` RLS (verified 2026-08-18), so the
// authenticated client would return an empty set, not an error. ────────────

/**
 * Every disposition authored for one course, in code order. Unlike
 * lr_unit_content there is NO version column and no live>approved>draft
 * resolution — each row is its own artefact, and draft rows are RETURNED,
 * badged KLADDE by the caller (Player.tsx's convention). Empty is the normal
 * state today: lr_disposition has 0 rows until the authoring pass lands.
 */
export async function fetchDispositions(courseId: number): Promise<LrDisposition[]> {
  const { data, error } = await supabasePublic
    .from("lr_disposition")
    .select("disposition_id, course_id, code, title, status, content, authored_by, notes, created_at")
    .eq("course_id", courseId)
    .order("code", { ascending: true });
  if (error) throw error;
  return (data ?? []) as LrDisposition[];
}

/**
 * Prerequisite edges among ONE course's concepts — the DAG the canvas lights
 * up automatically when two placed cards happen to be an edge.
 *
 * Course scoping goes through `lr_unit_concept` because neither
 * `lr_concept_prereq` nor `lr_concept` carries a course_id (verified against
 * information_schema, 2026-08-18). Verified sound for LA (course 2): 180
 * concepts via lr_unit_concept, and all 138 distinct concept_ids appearing in
 * the course's theory boxes are inside that set — so no card can be silently
 * edgeless because of scoping. 269 edges have both endpoints in the course;
 * 196 of them join two theory-box concepts.
 *
 * Note the existing `fetchDirectPrereqs` above is a DIFFERENT query with a
 * different contract (one-hop blame propagation, keyed by concept, returns a
 * Record) — the canvas needs the edge list, filtered to a course, in both
 * directions, so the two are deliberately not merged.
 */
export async function fetchPrereqEdges(courseId: number): Promise<PrereqEdge[]> {
  // FK `lr_unit_concept_unit_id_fkey` makes the !inner embed resolvable.
  const ucRes = await supabasePublic
    .from("lr_unit_concept")
    .select("concept_id, lr_unit!inner(course_id)")
    .eq("lr_unit.course_id", courseId)
    .limit(5000);
  if (ucRes.error) throw ucRes.error;

  const ids = Array.from(new Set((ucRes.data ?? []).map((r: { concept_id: string }) => r.concept_id)));
  if (ids.length === 0) return [];
  const inCourse = new Set(ids);

  // Chunked: LA's 180 ids total 4005 chars, and a single `.in()` builds a ~6 KB
  // GET URL — uncomfortably close to proxy header limits. 60 per chunk keeps
  // each request ~2 KB and makes this deterministic rather than lucky.
  const CHUNK = 60;
  const out: PrereqEdge[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await supabasePublic
      .from("lr_concept_prereq")
      .select("concept_id, prereq_id")
      .in("concept_id", ids.slice(i, i + CHUNK));
    if (error) throw error;
    for (const row of (data ?? []) as { concept_id: string; prereq_id: string }[]) {
      if (!inCourse.has(row.prereq_id)) continue; // both endpoints must be in-course
      const key = `${row.prereq_id}\u0000${row.concept_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ prereqId: row.prereq_id, conceptId: row.concept_id });
    }
  }
  return out;
}

// ── Sprint — bucketed fast-feedback exam training (LEARN_PLAN.md "Sprint —
// bucketed fast-feedback exam training", pinned 2026-08-18 — DBMS pilot; UI
// brief §D.5). Same anon-keyed `supabasePublic` posture as everything above.
//
// Deviation from the sprint UI brief, verified against the live table
// 2026-08-18: the brief's `fetchSprintAttemptIndex` doc comment and its
// "namespaced sprint codes" §D.4 note both describe the prefix as
// `dbms-sp-`. The rows the content pipeline actually inserted
// (`20260818120000_learn_sprint_drills.sql`) use `spr-dbms-...`
// (e.g. `spr-dbms-sql-query-007`, `spr-dbms-evaluation-cost-g410-0002`) — the
// generator/authoring scripts settled on `spr-<course>-` in practice. The
// bucket-stats RPC itself is unaffected (it joins on exact `code` equality,
// not a prefix), but this file's own `LIKE` filter is built from the real
// prefix so a never-practiced-first ordering doesn't quietly starve on a
// pattern that matches zero rows. Also deliberately uses `nodeUserId()`
// rather than a literal `"default"` (the brief's example) — every OTHER
// grading/read path in this file (`logAttempt`, `fetchMemoryStates`, …)
// resolves through `nodeUserId()`, and hardcoding `"default"` here would
// silently orphan attempt history the moment a machine's node config ever
// diverges from that fallback (CLAUDE.md's "empty set, not error" trap).

/** This course's bucket stats — drills/attempts/correct/accuracy/last_at per
 * bucket, via the `lr_sprint_bucket_stats` RPC (joined on `lr_attempt_log`,
 * no separate stats table). Powers both `SprintPanel`'s "Next: …" readout
 * and `SprintSession`'s once-at-session-start bucket ordering (§D.4). */
export async function fetchSprintBuckets(courseId: number): Promise<SprintBucketStat[]> {
  const { data, error } = await supabasePublic.rpc("lr_sprint_bucket_stats", {
    p_course_id: courseId,
    p_user_id: await nodeUserId(),
  });
  if (error) throw error;
  return (data ?? []) as SprintBucketStat[];
}

/**
 * Whether ANY sprint drill in this course is still `status === "draft"` —
 * powers `SprintPanel`'s KLADDE chip (§D.2). A one-column, `limit(1)`
 * existence probe, not a drill fetch. Not one of the brief's pinned "3 new
 * exported functions" (§D.1) — added because `lr_sprint_bucket_stats`
 * deliberately folds draft+live into one `drills` count (so a bucket doesn't
 * flicker in and out of the ordering the moment it's curated), which leaves
 * no other way to answer "is anything here still a draft" without this.
 */
export async function fetchSprintHasDraft(courseId: number): Promise<boolean> {
  const { data, error } = await supabasePublic
    .from("lr_sprint_drill")
    .select("drill_id")
    .eq("course_id", courseId)
    .eq("status", "draft")
    .limit(1);
  if (error) throw error;
  return (data ?? []).length > 0;
}

/** Every draft/live sprint drill for this course, one round trip — the whole
 * session runs from this in memory afterward (§D.5: "no network on the hot
 * path between drills"). */
export async function fetchSprintDrills(courseId: number): Promise<LrSprintDrill[]> {
  const { data, error } = await supabasePublic
    .from("lr_sprint_drill")
    .select("drill_id, course_id, bucket, code, format, content, status, source_slug")
    .eq("course_id", courseId)
    .in("status", ["draft", "live"]);
  if (error) throw error;
  return (data ?? []) as LrSprintDrill[];
}

/**
 * This user's sprint attempt history, keyed by drill `code` — `n` = attempt
 * count, `lastAt` = most recent attempt's timestamp. Drives within-bucket
 * drill ordering (§D.5: never-attempted first — shuffled — then least
 * recently seen, then fewest attempts). `coursePrefix` is the course's own
 * sprint-code prefix (`"spr-dbms"` for DBMS — see the file-header deviation
 * note; NOT `CourseDef.itemSlugPrefix`, which is the unrelated `lr_item`
 * pool prefix). Capped at 2000 rows, most recent first, same as the brief.
 */
export async function fetchSprintAttemptIndex(
  coursePrefix: string
): Promise<Map<string, { n: number; lastAt: string }>> {
  const { data, error } = await supabasePublic
    .from("lr_attempt_log")
    .select("item_ref, grade, at")
    .eq("user_id", await nodeUserId())
    .like("item_ref", `${coursePrefix}-%`)
    .order("at", { ascending: false })
    .limit(2000);
  if (error) throw error;
  const out = new Map<string, { n: number; lastAt: string }>();
  for (const row of (data ?? []) as { item_ref: string; at: string }[]) {
    const existing = out.get(row.item_ref);
    if (existing) {
      existing.n += 1;
      // Rows arrive newest-first, so the first hit per item_ref is already
      // the most recent — lastAt never needs updating after that.
    } else {
      out.set(row.item_ref, { n: 1, lastAt: row.at });
    }
  }
  return out;
}

// ── Statistik board (stats.ts) — read-only fetches feeding the pure
// aggregation functions in `./stats`. Same anon-keyed `supabasePublic`
// posture as everything else in this file; every function here returns
// GLOBAL (all-course) rows and leaves course scoping to the caller (via
// `stats.courseOfItemRef` for attempts, or a `course_id` join for units) —
// matching `stats.ts`'s own "course-agnostic in, course-scoped by the
// caller" contract. ─────────────────────────────────────────────────────

const STATS_ATTEMPT_ROW_LIMIT = 20000; // generous cap, not a real pagination
// boundary — 795 rows exist today; this only guards against an unbounded
// query if usage grows by orders of magnitude before this gets revisited.

/**
 * Every attempt this user has logged (or every attempt since `sinceIso`,
 * inclusive), oldest first — the raw feed every `stats.ts` chart/tile is
 * built from. Unlike `fetchAttemptCounts` (which needs a specific set of
 * `item_ref`s), this has no `item_ref` filter: the whole point of the stats
 * board is aggregating across everything the learner has ever done.
 */
export async function fetchAttempts(opts?: { sinceIso?: string }): Promise<AttemptRow[]> {
  let query = supabasePublic
    .from("lr_attempt_log")
    .select("item_ref, lens, grade, at")
    .eq("user_id", await nodeUserId())
    .order("at", { ascending: true })
    .limit(STATS_ATTEMPT_ROW_LIMIT);
  if (opts?.sinceIso) query = query.gte("at", opts.sinceIso);
  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []) as AttemptRow[];
}

/**
 * Every concept this user has any memory-state evidence for, across every
 * course — unlike `fetchMemoryStates` (which requires a specific
 * `conceptIds` list, e.g. "this unit's concepts"), this has no filter at
 * all. Powers `stats.weakestConcepts` and the "concepts retained" headline
 * tile, both of which need the FULL set, not one unit's slice of it.
 */
export async function fetchAllMemoryStates(): Promise<LrMemoryState[]> {
  const { data, error } = await supabasePublic
    .from("lr_memory_state")
    .select("*")
    .eq("user_id", await nodeUserId());
  if (error) throw error;
  return (data ?? []) as LrMemoryState[];
}

/**
 * `{ concept_id: title }` for the given concepts, chunked at 60 per request
 * — same URL-length caution as `fetchPrereqEdges` (341 concept ids tracked
 * live 2026-08-18 would otherwise build one very long `.in()` GET). A
 * concept_id absent from the result (should not happen — `lr_concept` is the
 * concept catalogue) is the caller's to fall back on; `stats.weakestConcepts`
 * falls back to the bare concept_id rather than throwing.
 */
export async function fetchConceptTitles(conceptIds: string[]): Promise<Record<string, string>> {
  if (conceptIds.length === 0) return {};
  const CHUNK = 60;
  const out: Record<string, string> = {};
  for (let i = 0; i < conceptIds.length; i += CHUNK) {
    const { data, error } = await supabasePublic
      .from("lr_concept")
      .select("concept_id, title")
      .in("concept_id", conceptIds.slice(i, i + CHUNK));
    if (error) throw error;
    for (const row of (data ?? []) as { concept_id: string; title: string }[]) {
      out[row.concept_id] = row.title;
    }
  }
  return out;
}

/**
 * Every `lr_unit_progress` row for this user, across every course —
 * `fetchPath`'s own internal progress fetch is the same query but private to
 * that function and course-filtered downstream via `lr_unit`, not exposed on
 * its own. Powers `stats.masteryGrowth` (global cumulative curve) and
 * `stats.masteryByCourse` (needs every course's rows to total each one).
 */
export async function fetchAllUnitProgress(): Promise<LrUnitProgress[]> {
  const { data, error } = await supabasePublic
    .from("lr_unit_progress")
    .select("*")
    .eq("user_id", await nodeUserId());
  if (error) throw error;
  return (data ?? []) as LrUnitProgress[];
}

/**
 * `(unit_id, course_id)` for every unit in every course, unfiltered — the
 * join `stats.masteryByCourse` needs to turn a flat `lr_unit_progress` list
 * into a per-course "X/total" breakdown, since `lr_unit_progress` itself
 * carries no `course_id`.
 */
export async function fetchUnitCourseMap(): Promise<Array<{ unit_id: number; course_id: number | null }>> {
  const { data, error } = await supabasePublic.from("lr_unit").select("unit_id, course_id");
  if (error) throw error;
  return (data ?? []) as Array<{ unit_id: number; course_id: number | null }>;
}

/** This user's Lynudfordring run history, most recent first, capped at
 * `limit` (default 50 — plenty for a "best score" callout; this table grows
 * one row per completed run, not one per attempt). */
export async function fetchChallengeRuns(limit: number = 50): Promise<LrChallengeRun[]> {
  const { data, error } = await supabasePublic
    .from("lr_challenge_run")
    .select("*")
    .eq("user_id", await nodeUserId())
    .order("at", { ascending: false })
    .limit(limit);
  if (error) throw error;
  return (data ?? []) as LrChallengeRun[];
}

// ── The composed learning day (lr_daily_plan, written by learn-plan) ────────

export interface DailyPlanBlocks {
  intro: { minutes: number; primer_concept_ids?: string[] };
  reading: {
    minutes: number; material_id: string; title: string;
    vault_node_id: string | null; unit_label: string;
    from: number; to: number; pace: number;
  } | null;
  lesson: {
    minutes?: number; material_id?: string; title?: string;
    url?: string | null; retention?: boolean; phase?: string;
    /** Forudsætningslæsning (added 2026-10-17): hvilke kapitler af kursets
     *  primære bog lektionens uge bygger på, mod den faktiske læseposition.
     *  null/absent = kunne ikke afgøres — der gættes aldrig. */
    required_reading?: {
      book_title: string; chapter_prefix: string;
      required_through: number; read_through: number; met: boolean;
    } | null;
  };
  review: { minutes: number; due_concepts: number | null };
  /** Daily course-path unit (added 2026-10-15): a random eligible path's
   *  FRONTIER unit. Optional — plan rows from before the field simply lack
   *  it, and an unknown block key is dropped, never fatal. */
  unit?: {
    minutes: number; course_id: number; course_title: string;
    unit_id: number; code: string; title: string | null;
  } | null;
}

export interface DailyPlan {
  plan_date: string;
  blocks: DailyPlanBlocks;
  brief_md: string;
  status: "ready" | "done";
  generated_at: string;
}

/** Today's plan or null. ⚠️ Null means "not generated yet" (the cron passes
 *  every 30 min), never "rest day" — the lr_daily_plan row is deliberately
 *  never seeded, same doctrine as lr_learn_state's missing verdict. */
export async function fetchDailyPlan(dateYmd: string): Promise<DailyPlan | null> {
  const { data, error } = await supabasePublic
    .from("lr_daily_plan")
    .select("plan_date, blocks, brief_md, status, generated_at")
    .eq("user_id", await nodeUserId())
    .eq("plan_date", dateYmd)
    .maybeSingle();
  if (error) throw new Error(`lr_daily_plan: ${error.message}`);
  return (data as DailyPlan | null) ?? null;
}

/** "Start næste bundt": slet dagens plan-række og bed learn-plan komponere
 *  en ny NU. Rotationen vælger næste lektion selv (servedThisWeek tæller den
 *  netop gennemførte med via lr_daily_lesson, som overlever sletningen), og
 *  læsningen fortsætter fra sidste reading-event. Kaster ved fejl — en
 *  halvt-slettet dag uden ny plan skal være synlig, ikke stille. */
export async function requestNextBundle(dateYmd: string): Promise<void> {
  const { error } = await supabasePublic
    .from("lr_daily_plan")
    .delete()
    .eq("user_id", await nodeUserId())
    .eq("plan_date", dateYmd);
  if (error) throw new Error(`lr_daily_plan: ${error.message}`);
  const res = await fetch(
    `${(import.meta.env.VITE_SUPABASE_URL as string).replace(/\/$/, "")}/functions/v1/learn-plan`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
      body: JSON.stringify({}),
    },
  );
  if (!res.ok) throw new Error(`learn-plan: ${res.status}`);
}

export async function markDailyPlanDone(dateYmd: string): Promise<void> {
  const { error } = await supabasePublic
    .from("lr_daily_plan")
    .update({ status: "done", completed_at: new Date().toISOString() })
    .eq("user_id", await nodeUserId())
    .eq("plan_date", dateYmd);
  if (error) throw new Error(`lr_daily_plan: ${error.message}`);
}

// ── MLA eksamenstræner (ExamPanel/ExamSession) ──────────────────────────────
//
// Samme `lr_item`-familie som Infinite exercises, men et andet hjørne af den:
// `format in ('multiple_choice','numeric')` under slug-præfikset `mla-mc-`,
// seedet fra kursets tre officielle "Sample Questions"-sæt (2026).
// Eksamensformatet er multiple choice med 0..n korrekte svar pr. spørgsmål og
// alt-eller-intet-pointgivning — derfor gemmer `ExamQuestion.correct` en
// mængde, og grading er mængde-lighed, aldrig delvis kredit.
//
// Forklaringer bor i `lr_item_render.solution_md`; numeriske "skriv selv"-
// spørgsmål har facit i `lr_written_item.solution` og en accept-liste som
// JSON i `lr_item_render.context_md` (feltet er ellers ubrugt for mcq-items).

export interface ExamQuestion {
  slug: string;
  section: string;
  sourceRef: string | null;
  kind: "mc" | "numeric";
  prompt: string;
  /** mc: options i indsættelsesrækkefølge (option_id stigende). */
  options: string[];
  /** mc: indeks i `options` der er korrekte (kan være tom eller alle). */
  correct: number[];
  /** numeric: normaliserede accepterede svar + facit til visning. */
  accept: string[];
  solution: string | null;
  explanation: string | null;
  /** REX-strukturen: hint 1 = det matematiske udtryk man kan svare med
   * (`intro_md`), hint 2 = teoretisk baggrund (`context_md`). For numeriske
   * spørgsmål er context_md JSON {accept, hint2} — accept-listen blev
   * oprindeligt gemt der alene, og formen er bevaret bagudkompatibelt. */
  hint1: string | null;
  hint2: string | null;
}

export async function fetchExamPool(slugPrefix: string = "mla-mc-"): Promise<ExamQuestion[]> {
  const { data: items, error } = await supabasePublic
    .from("lr_item")
    .select("item_id, slug, title, format, prompt, source_ref")
    .like("slug", `${slugPrefix}%`)
    .in("format", ["multiple_choice", "numeric"])
    .order("slug");
  if (error) throw new Error(`lr_item: ${error.message}`);
  const rows = (items ?? []) as Array<{
    item_id: number; slug: string; title: string; format: string; prompt: string; source_ref: string | null;
  }>;
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.item_id);
  const [opts, renders, written] = await Promise.all([
    supabasePublic.from("lr_mcq_option").select("option_id, item_id, body, is_correct").in("item_id", ids).order("option_id"),
    supabasePublic.from("lr_item_render").select("item_id, intro_md, solution_md, context_md").in("item_id", ids),
    supabasePublic.from("lr_written_item").select("item_id, solution").in("item_id", ids),
  ]);
  if (opts.error) throw new Error(`lr_mcq_option: ${opts.error.message}`);
  if (renders.error) throw new Error(`lr_item_render: ${renders.error.message}`);
  if (written.error) throw new Error(`lr_written_item: ${written.error.message}`);
  const optsBy = new Map<number, Array<{ body: string; is_correct: boolean }>>();
  for (const o of (opts.data ?? []) as Array<{ item_id: number; body: string; is_correct: boolean }>) {
    const list = optsBy.get(o.item_id) ?? [];
    list.push(o);
    optsBy.set(o.item_id, list);
  }
  const renderBy = new Map<number, { intro_md: string | null; solution_md: string | null; context_md: string | null }>();
  for (const r of (renders.data ?? []) as Array<{ item_id: number; intro_md: string | null; solution_md: string | null; context_md: string | null }>) {
    renderBy.set(r.item_id, r);
  }
  const solBy = new Map<number, string>();
  for (const w of (written.data ?? []) as Array<{ item_id: number; solution: string }>) {
    solBy.set(w.item_id, w.solution);
  }
  return rows.map((r) => {
    const o = optsBy.get(r.item_id) ?? [];
    const render = renderBy.get(r.item_id);
    let accept: string[] = [];
    let hint2: string | null = render?.context_md ?? null;
    if (r.format === "numeric" && render?.context_md) {
      // Numeriske rækker bærer {accept, hint2} som JSON i context_md —
      // accept-listen boede der alene før hint-strukturen kom til.
      try {
        const parsed = JSON.parse(render.context_md) as { accept?: string[]; hint2?: string };
        accept = parsed.accept ?? [];
        hint2 = parsed.hint2 ?? null;
      } catch { hint2 = render.context_md; }
    }
    return {
      slug: r.slug,
      section: r.title,
      sourceRef: r.source_ref,
      kind: r.format === "numeric" ? "numeric" as const : "mc" as const,
      prompt: r.prompt,
      options: o.map((x) => x.body),
      correct: o.map((x, i) => (x.is_correct ? i : -1)).filter((i) => i >= 0),
      accept,
      solution: solBy.get(r.item_id) ?? null,
      explanation: render?.solution_md ?? null,
      hint1: render?.intro_md || null,
      hint2: hint2 || null,
    };
  });
}

/** Seneste eksamensforsøg pr. spørgsmål (bruges af "svage & usete"-udvalget):
 * slug → seneste grade (0 = forkert, 3 = rigtig). */
export async function fetchExamAttemptIndex(slugPrefix: string = "mla-mc-"): Promise<Map<string, Grade>> {
  const { data, error } = await supabasePublic
    .from("lr_attempt_log")
    .select("item_ref, grade, at")
    .eq("user_id", await nodeUserId())
    .like("item_ref", `${slugPrefix}%`)
    .order("at", { ascending: true });
  if (error) throw new Error(`lr_attempt_log: ${error.message}`);
  const out = new Map<string, Grade>();
  for (const row of (data ?? []) as Array<{ item_ref: string; grade: Grade }>) {
    out.set(row.item_ref, row.grade); // stigende `at` → sidste skrivning vinder
  }
  return out;
}

/** Én afsluttet eksamenskørsel. Genbruger `lr_challenge_run` med scope
 * `"mla-exam"` (rounds-jsonb'ens scope-felt, samme mønster som kapitel-
 * checkpoints) — eksamenskørsler kolliderer derfor aldrig med Lynudfordringens
 * bedste-score pr. kapitel. `wrong` er de forkerte slugs, så panelet kan
 * tilbyde en målrettet genkørsel. */
export async function submitExamRun(row: {
  correct: number;
  total: number;
  durationSecs: number;
  label: string;
  wrong: string[];
  /** Pr.-spørgsmål-detalje (slug, udfald, antal brugte hints) — gemt i
   * rounds-jsonb'en som råstof til en senere "practice these
   * concepts"-funktion: sektionen kan altid slås op via sluggen. */
  results?: Array<{ slug: string; ok: boolean; hints: number }>;
}): Promise<void> {
  const { error } = await supabasePublic.from("lr_challenge_run").insert({
    user_id: await nodeUserId(),
    score: row.correct,
    correct: row.correct,
    total: row.total,
    best_streak: null,
    duration_secs: row.durationSecs,
    rounds: { scope: "mla-exam", label: row.label, wrong: row.wrong, results: row.results ?? [], rounds: [] },
  });
  if (error) throw new Error(`lr_challenge_run: ${error.message}`);
}

export interface ExamRun {
  correct: number;
  total: number;
  durationSecs: number | null;
  label: string;
  wrong: string[];
  at: string;
}

export async function fetchExamRuns(limit: number = 50): Promise<ExamRun[]> {
  const { data, error } = await supabasePublic
    .from("lr_challenge_run")
    .select("*")
    .eq("user_id", await nodeUserId())
    .order("at", { ascending: false })
    .limit(200);
  if (error) throw new Error(`lr_challenge_run: ${error.message}`);
  const out: ExamRun[] = [];
  for (const r of (data ?? []) as Array<LrChallengeRun & { rounds: { scope?: string | null; label?: string; wrong?: string[] } | null }>) {
    if ((r.rounds?.scope ?? null) !== "mla-exam") continue;
    out.push({
      correct: r.correct,
      total: r.total,
      durationSecs: r.duration_secs,
      label: r.rounds?.label ?? "Eksamen",
      wrong: r.rounds?.wrong ?? [],
      at: r.at ?? "",
    });
    if (out.length >= limit) break;
  }
  return out;
}
