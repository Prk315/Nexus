/**
 * Review — the whole page is the learning graph, with today's queue lit gold.
 *
 * The graph is Vault's Learn-mode observatory itself (`@nexus/core/learngraph`,
 * moved out of Vault 2026-11-30), NOT `front/ConceptMap3D.tsx` — that one is
 * NexusLocal's own drawing for the Overblik and was explicitly not wanted
 * here. Same lenses, HUD, inspector and course filter as in Vault.
 *
 * What glows is exactly what "Start review" drills: `fetchReviewQueue()` is
 * fetched ONCE and the same list both lights the nodes and is handed to
 * `ReviewSession` as its `source`. Two separate fetches would usually agree
 * (the queue is deterministic per day) but "usually" is how a glowing node
 * that never comes up in the session happens.
 *
 * Absent is never zero (the `blocking_state` doctrine, ReviewPanel §4.2): a
 * missing verdict (`null`) or a failed read lights nothing but keeps the
 * button live — the session renders its own "Ingen dom endnu" card — and
 * never claims "alt klaret". Only an empty queue from a real verdict does.
 *
 * Lazy-loaded from index.tsx: this pulls three.js + react-force-graph-3d.
 */
import { useEffect, useMemo, useState } from "react";
import { LearnObservatory } from "@nexus/core/learngraph";
import { supabasePublic } from "../../supabase";
import { fetchReviewQueue, type ReviewQueueItem } from "../api";
import { ReviewSession } from "../ReviewSession";

/** undefined = loading · null = no verdict yet · "error" = read failed. */
type QueueState = ReviewQueueItem[] | null | undefined | "error";

export default function ReviewGraphPage() {
  const [queue, setQueue] = useState<QueueState>(undefined);
  const [sessionOpen, setSessionOpen] = useState(false);
  // Bumped when a session closes, so reviewed concepts stop glowing.
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    // No reset to `undefined` on a re-fetch: the previous queue keeps glowing
    // until the new one lands, instead of every halo blinking out and back
    // (each change of the Set rebuilds all node objects).
    fetchReviewQueue()
      .then((q) => { if (!cancelled) setQueue(q); })
      .catch((e) => {
        console.error("[learn] review queue failed", e);
        if (!cancelled) setQueue("error");
      });
    return () => { cancelled = true; };
  }, [tick]);

  const items = Array.isArray(queue) ? queue : null;

  // One Set per fetched queue — its identity is what Map3D keys the node
  // objects on, so it must not be rebuilt on unrelated renders.
  const highlightIds = useMemo(
    () => (items && items.length > 0 ? new Set(items.map((i) => i.conceptId)) : null),
    [items],
  );
  const conceptCount = highlightIds?.size ?? 0;

  const highlightLabel =
    conceptCount > 0
      ? `${conceptCount} ${conceptCount === 1 ? "koncept" : "koncepter"} på review i dag`
      : undefined;

  return (
    <div className="flex h-[max(520px,calc(100dvh-var(--nl-chrome,0px)-84px))] overflow-hidden rounded-2xl border border-[#E3E2DC]">
      <LearnObservatory
        client={supabasePublic}
        active={!sessionOpen}
        highlightIds={highlightIds}
        highlightLabel={highlightLabel}
        // The graph is the page: the HUD (chips · lenses · legend) starts
        // hidden behind a "Controls" pill, and the choice sticks per device.
        hudDefaultOpen={false}
        hudStorageKey="nl-review-hud-open"
        footer={<StartReview queue={queue} onStart={() => setSessionOpen(true)} />}
      />
      {sessionOpen && (
        <ReviewSession
          onClose={() => { setSessionOpen(false); setTick((t) => t + 1); }}
          // The exact list that is glowing; null/error → let the session
          // fetch (and explain a missing verdict) itself.
          {...(items ? { source: () => Promise.resolve(items) } : {})}
        />
      )}
    </div>
  );
}

function StartReview({ queue, onStart }: { queue: QueueState; onStart: () => void }) {
  const base =
    "flex min-h-[48px] w-full items-center justify-center gap-2.5 rounded-xl px-5 py-3 text-[15px] font-semibold shadow-[0_8px_28px_rgba(26,26,36,0.18)] transition-transform";

  if (queue === undefined) {
    return (
      <button type="button" disabled className={`${base} bg-white/90 text-[#1A1A24]/50 backdrop-blur`}>
        Henter dagens kø…
      </button>
    );
  }

  if (Array.isArray(queue) && queue.length === 0) {
    return (
      <button type="button" disabled className={`${base} bg-white/90 text-[#1A1A24]/60 backdrop-blur`}>
        Alt klaret i dag ✓
      </button>
    );
  }

  const n = Array.isArray(queue) ? queue.length : 0;
  return (
    <div className="flex flex-col items-center gap-1.5">
      <button
        type="button"
        onClick={onStart}
        className={`${base} bg-[#1A1A24] text-white hover:bg-[#2C2C38] active:scale-[0.985]`}
      >
        {n > 0 && <span className="learn-legend-dot learn-review-dot" aria-hidden />}
        {n > 0 ? `Start review · ${n}` : "Start review"}
      </button>
      {queue === null && (
        <span className="rounded-md bg-white/85 px-2 py-0.5 text-[11px] text-[#6E6E78] backdrop-blur">
          Ingen dom endnu — det betyder ikke at intet er due
        </span>
      )}
      {queue === "error" && (
        <span className="rounded-md bg-white/85 px-2 py-0.5 text-[11px] text-[#6E6E78] backdrop-blur">
          Kunne ikke hente køen — sessionen prøver igen
        </span>
      )}
    </div>
  );
}
