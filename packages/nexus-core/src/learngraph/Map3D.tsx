/**
 * Learn & Retain observatory — the living 3D map (P1, read-only).
 *
 * Renders the full 1,067-concept multi-course DAG as three constellations
 * (zero cross-course prereq edges exist — a per-course anchor force keeps the
 * disconnected components from escaping to infinity). Four lenses map memory
 * state onto colour + size; selection lights up the prereq/unlock
 * neighbourhood; course filtering hides via nodeVisibility so the simulation
 * is never restarted.
 *
 * Import pattern copied from Vault's ForceGraphView.tsx: `three` arrives
 * transitively and is pinned to ONE instance by Vault's vite.config.ts
 * resolve.dedupe; NexusLocal resolves the single hoisted copy at the repo root.
 *
 * `highlightIds` (added 2026-11-30 for NexusLocal's Review page) turns a set
 * of concepts gold with a pulsing halo, on top of whichever lens is active.
 * Omitted — as Vault omits it — the map renders exactly as before.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ForceGraph3D from "react-force-graph-3d";
import * as THREE from "three";
import SpriteText from "three-spritetext";
import { MIN_EVIDENCE, type LearnGraph, type LearnNode } from "./data";
import { LR, clamp01, courseHue, heatColor, mixHex, type Lens } from "./palette";
import { graphKey, layoutInWorker, readLayout, writeLayout } from "../graphlayout";
import { MergedLayer, splitRgba } from "./mergedLayer";

const NODE_REL_SIZE = 3;
/** Always-on labels above this importance → 60 nodes today (9 c1 + 38 c2 + 13 c3). */
const LABEL_IMPORTANCE_MIN = 0.25;

const ANCHOR_STRENGTH = 0.035;
// Equilateral triangle in the XZ plane, ~540 units on a side. Assigned by
// ascending c_id so the layout is stable across reloads.
const ANCHOR_POINTS = [
  { x:    0, y: 0, z: -360 },
  { x:  312, y: 0, z:  180 },
  { x: -312, y: 0, z:  180 },
];
// Courses beyond the third fall back to the origin (they'll pile up, which is
// the correct visible signal that ANCHOR_POINTS needs another entry).
const ANCHOR_FALLBACK = { x: 0, y: 0, z: 0 };

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

/** d3 replaces link endpoint strings with node objects after the first tick;
 *  code that assumes one form breaks after the sim warms up. */
function idOf(x: any): string {
  return typeof x === "object" && x !== null ? x.id : x;
}

function isTouching(l: any, selectedId: string | null): boolean {
  if (!selectedId) return false;
  return idOf(l.source) === selectedId || idOf(l.target) === selectedId;
}

// ── Per-lens node mapping (§B.3 of the build brief — exact) ─────────────────

function nodeValFor(n: LearnNode, lens: Lens): number {
  switch (lens) {
    // Size = durability (stability vs the 180-day cap), colour = recall now:
    // a big dim node is a strong memory going cold — exactly the card to review.
    case "retrievability": return 1 + 7 * clamp01((n.stabilityDays ?? 0) / 180);
    case "mastery":    return 1 + 7 * clamp01(((n.confidence ?? 0) - 2) / 18);
    case "heat":       return 1 + 5 * clamp01(n.heatNow);
    case "importance": return 1 + 26 * clamp01(n.importance); // linear on purpose; drama is the point
    case "retention":  return n.retained ? 5 : 1;
  }
}

function nodeColorFor(n: LearnNode, lens: Lens): string {
  switch (lens) {
    case "retrievability":
      // null = never reviewed — inert, never "cold": absent is not zero.
      return n.retrievability == null ? LR.inert : heatColor(n.retrievability);
    case "mastery":
      return n.mastery == null ? LR.inert : mixHex(LR.slate, courseHue(n.courseId), n.mastery);
    case "heat":
      return n.heatNow <= 0 ? LR.ash : heatColor(n.heatNow);
    case "importance":
      return courseHue(n.courseId); // constant per course; all signal is in mass
    case "retention":
      return n.retained ? courseHue(n.courseId) : LR.unretained;
  }
}

function glowTest(n: LearnNode, lens: Lens): boolean {
  switch (lens) {
    case "retrievability": return (n.retrievability ?? 0) >= 0.85;
    case "mastery":    return (n.mastery ?? 0) >= 0.8 && (n.confidence ?? 0) >= MIN_EVIDENCE;
    case "heat":       return n.heatNow >= 0.55;
    case "importance": return n.importance >= 0.5;
    case "retention":  return n.retained;
  }
}

/** A highlighted node never renders smaller than this val, so a gold node is
 *  findable even when its lens would draw it as a speck. */
const HIGHLIGHT_MIN_VAL = 12;

function valFor(n: LearnNode, lens: Lens, highlighted: boolean): number {
  const v = nodeValFor(n, lens);
  return highlighted ? Math.max(v, HIGHLIGHT_MIN_VAL) : v;
}

function radiusFor(n: LearnNode, lens: Lens, highlighted = false): number {
  // In 3D, sphere radius = cbrt(val) × nodeRelSize.
  return Math.cbrt(valFor(n, lens, highlighted)) * NODE_REL_SIZE;
}

// Halo pulse: opacity breathes between these over PULSE_MS. Slow on purpose —
// a fast blink across dozens of nodes reads as an alarm, not "due today".
const PULSE_MIN = 0.55;
const PULSE_MAX = 1;
const PULSE_MS = 2400;

// One shared glow texture: a 64×64 radial white gradient. Created once and
// lazily (module import must not touch the DOM); only the SpriteMaterial is
// per-node (needed for per-node colour) — ≤ ~200 materials at the §B.3/§B.4
// thresholds.
let glowTexture: THREE.CanvasTexture | null = null;
function getGlowTexture(): THREE.CanvasTexture {
  if (!glowTexture) {
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const ctx = c.getContext("2d")!;
    const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
    g.addColorStop(0, "rgba(255,255,255,1)");
    g.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 64, 64);
    glowTexture = new THREE.CanvasTexture(c);
  }
  return glowTexture;
}

// ── WebGL failure handling ──────────────────────────────────────────────────

/** Local copy — App.tsx's detectWebGL is module-private, and exporting it
 *  would churn App.tsx. ForceGraph3D throws SYNCHRONOUSLY on context-creation
 *  failure, which white-screens before a boundary can help, so this runs
 *  before the component is ever mounted. */
function detectWebGL(): boolean {
  try {
    const canvas = document.createElement("canvas");
    return !!(canvas.getContext("webgl2") || canvas.getContext("webgl"));
  } catch {
    return false;
  }
}

/** Copy of ForceGraphView's WebGLErrorBoundary, renamed. No 2D fallback here —
 *  the fallback is a dark message panel pointing at the old static map. */
class MapErrorBoundary extends React.Component<
  { fallback: React.ReactNode; children: React.ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(error: unknown) {
    console.warn("[learn] 3D map failed:", error);
  }
  render() {
    return this.state.hasError ? this.props.fallback : this.props.children;
  }
}

function FallbackPanel() {
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        textAlign: "center",
        padding: 32,
        color: LR.fgSoft,
        background: LR.void,
        fontSize: 14,
        lineHeight: 1.6,
      }}
    >
      <div>
        The 3D map couldn't start (WebGL unavailable).
        <br />
        The previous static map is still at <code>/conceptmap.html</code>.
      </div>
    </div>
  );
}

// ── Component ───────────────────────────────────────────────────────────────

export interface Map3DProps {
  graph: LearnGraph;
  lens: Lens;
  courseFilter: number | "all";
  selectedId: string | null;
  onSelect: (conceptId: string | null) => void;
  /** False while the Learn tab is hidden — pauses the render loop so at most
   *  one WebGL context is animating (the native replacement for the old
   *  iframe postMessage visibility handshake). */
  active: boolean;
  /** Concepts to light gold with a pulsing halo (NexusLocal: today's review
   *  queue). Keep the Set's identity stable between renders — a new Set
   *  regenerates every node object. Omit for the plain map. */
  highlightIds?: ReadonlySet<string> | null;
}

export function Map3D({
  graph, lens, courseFilter, selectedId, onSelect, active, highlightIds = null,
}: Map3DProps) {
  const fgRef = useRef<any>(undefined);
  const hostRef = useRef<HTMLDivElement>(null);
  const hoverRef = useRef<SpriteText | null>(null);

  const webglOk = useMemo(() => detectWebGL(), []);

  // Always points at the latest nodes so the anchor-force closure stays fresh.
  const nodesRef = useRef<LearnNode[]>(graph.nodes);
  nodesRef.current = graph.nodes;

  // Per-course anchor targets, assigned by ascending c_id.
  const anchors = useMemo(() => {
    const m = new Map<number, { x: number; y: number; z: number }>();
    const ids = graph.courses.map((c) => c.cId).sort((a, b) => a - b);
    ids.forEach((cId, i) => m.set(cId, ANCHOR_POINTS[i] ?? ANCHOR_FALLBACK));
    return m;
  }, [graph]);

  // ── Layout off the main thread (2026-11-30). The simulation over ~5.4k
  // concepts cost 40–200 ms per tick in the render loop: the page sat at
  // ~3 fps for 15 s+ after every load, after a multi-second freeze. Now the
  // same forces run in a worker (@nexus/core/graphlayout) and the map draws
  // every node PINNED (fx/fy/fz): first at seeds around its course anchor, then
  // at the worker's result, which is cached so the next visit starts finished.
  const layoutKey = useMemo(
    () => graphKey(graph.nodes.map((n) => n.id), graph.links.length, "obs"),
    [graph],
  );
  const pinned = useRef<{ graph: LearnGraph | null; final: boolean }>({ graph: null, final: false });
  const [layoutRev, setLayoutRev] = useState(0);

  // Keyed on LearnGraph identity ONLY — a fresh object literal every render
  // would rebuild every node object on every keystroke elsewhere.
  const graphData = useMemo(() => {
    const cached = readLayout("observatory", layoutKey, graph.nodes.length);
    const perCourse = new Map<number, number>();
    for (const n of graph.nodes) perCourse.set(n.courseId ?? -1, (perCourse.get(n.courseId ?? -1) ?? 0) + 1);
    graph.nodes.forEach((n: any, i) => {
      let x: number, y: number, z: number;
      if (cached) {
        x = cached[3 * i]; y = cached[3 * i + 1]; z = cached[3 * i + 2];
      } else {
        // seed: a ball around the course's anchor, sized to the course
        const a = anchors.get(n.courseId ?? -1) ?? ANCHOR_FALLBACK;
        const r = 24 * Math.cbrt(perCourse.get(n.courseId ?? -1) ?? 1) * Math.cbrt(Math.random());
        const u = Math.random() * 2 - 1, t = Math.random() * 2 * Math.PI, k = Math.sqrt(1 - u * u);
        x = a.x + r * k * Math.cos(t); y = a.y + r * u; z = a.z + r * k * Math.sin(t);
      }
      n.x = n.fx = x; n.y = n.fy = y; n.z = n.fz = z;
    });
    pinned.current = { graph, final: !!cached };
    return { nodes: graph.nodes, links: graph.links };
  }, [graph, layoutKey, anchors]);

  // No cached layout → the worker lays it out from the seeds, then the map
  // moves every node to its place in one pinned tick and frames it again.
  useEffect(() => {
    if (pinned.current.graph !== graph || pinned.current.final) return;
    const nodes = graph.nodes as any[];
    const anchorList = [...new Set(nodes.map((n) => n.courseId ?? -1))].map((c) => {
      const a = anchors.get(c) ?? ANCHOR_FALLBACK;
      return [c, a.x, a.y, a.z] as [number, number, number, number];
    });
    const job = layoutInWorker({
      nodes: nodes.map((n) => ({ id: n.id, group: n.courseId ?? -1, x: n.x, y: n.y, z: n.z })),
      links: graph.links.map((l: any) => ({ source: idOf(l.source), target: idOf(l.target) })),
      // the forces this map always used: charge −55, springs 34, anchor 0.035, decay 0.35
      charge: -55, linkDistance: 34, anchors: anchorList, anchorStrength: ANCHOR_STRENGTH,
      velocityDecay: 0.35, ticks: 200, alphaEnd: 0.005,
    });
    let alive = true;
    job.result.then((pos) => {
      if (!alive) return;
      nodes.forEach((n, i) => { n.x = n.fx = pos[3 * i]; n.y = n.fy = pos[3 * i + 1]; n.z = n.fz = pos[3 * i + 2]; });
      pinned.current.final = true;
      writeLayout("observatory", layoutKey, pos);
      fittedFor.current = null; // frame the real layout once it lands
      fgRef.current?.d3ReheatSimulation?.();
      setLayoutRev((r) => r + 1);
    }).catch((e) => console.error("[learn] map layout worker failed", e));
    return () => { alive = false; job.cancel(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graphData]);

  // ── Sizing: ForceGraph3D defaults to window dimensions, which overflows
  // below NexusHeader. Measure the container instead.
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => {
      const { width, height } = e.contentRect;
      // ⚠️ While the Learn host is display:none the observer reports 0×0.
      // Committing that would unmount ForceGraph3D and destroy the simulation —
      // exactly what keeping the component mounted is supposed to prevent.
      if (width > 1 && height > 1) setSize({ w: Math.round(width), h: Math.round(height) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const ready = webglOk && size.w > 1;

  // ── Pause/resume with tab visibility (at most one animating GL context).
  useEffect(() => {
    const fg = fgRef.current;
    if (!fg) return;
    if (active) fg.resumeAnimation?.();
    else fg.pauseAnimation?.();
  }, [active, ready]);

  // ── Forces. Deferred-applyForces pattern copied from ForceGraphView.tsx:
  // kapsule assigns state.layout on a 1ms debounce after comp(domEl); React's
  // useEffect fires earlier via MessageChannel, and calling
  // d3ReheatSimulation() first flips engineRunning=true against an undefined
  // layout → crash in layoutTick on the next frame. The 50ms re-poll pushes us
  // past the debounce.
  useEffect(() => {
    if (!webglOk) return;
    let retryId: ReturnType<typeof setTimeout>;

    function applyForces() {
      const fg = fgRef.current as any;
      if (!fg?.d3Force || nodesRef.current.length === 0) {
        retryId = setTimeout(applyForces, 50);
        return;
      }
      // Every node is pinned and the worker already ran charge + the course
      // anchors (the anchor force is load-bearing there: courses share no
      // prereq edges, so pure charge sends them to infinity). Here the charge
      // would only burn the main thread; the link force stays because it is
      // what resolves link ends to node objects.
      fg.d3Force("charge", null);
      fg.d3Force("center", null);
      fg.d3ReheatSimulation();
    }

    retryId = setTimeout(applyForces, 50);
    return () => clearTimeout(retryId);
  }, [graph, webglOk]);

  // ── Hover sprite teardown (shared by onNodeHover, lens change, unmount).
  const clearHoverSprite = useCallback(() => {
    const prev = hoverRef.current;
    if (prev) {
      prev.parent?.remove(prev);
      (prev.material as THREE.Material | undefined)?.dispose?.();
      hoverRef.current = null;
    }
  }, []);

  // A lens switch replaces every node's __threeObj and would orphan a live
  // hover sprite; the cleanup also runs on unmount.
  useEffect(() => {
    return () => {
      clearHoverSprite();
      document.body.style.cursor = "";
    };
  }, [lens, clearHoverSprite]);

  // ── Per-lens accessors. react-force-graph only re-reads an accessor when
  // its function identity changes, so these are keyed on [lens].
  const isHl = useCallback(
    (n: LearnNode) => highlightIds != null && highlightIds.has(n.id),
    [highlightIds],
  );
  const nodeVal = useCallback(
    (raw: any) => valFor(raw as LearnNode, lens, isHl(raw as LearnNode)),
    [lens, isHl],
  );
  const nodeColor = useCallback(
    (raw: any) => (isHl(raw as LearnNode) ? LR.reviewGold : nodeColorFor(raw as LearnNode, lens)),
    [lens, isHl],
  );

  // Gold halo materials, registered as nodeThreeObject builds them so the
  // pulse loop below touches only those (≤ the queue size), never all 1,067
  // nodes. Rebuilt whenever nodeThreeObject's identity changes — every node
  // object is regenerated then, so the old materials are orphaned.
  const pulseMats = useRef<Set<THREE.SpriteMaterial>>(new Set());

  // Always-on labels (importance ≥ 0.25 → 60 nodes) + per-lens glow halos.
  // nodeThreeObjectExtend means the returned group is added ALONGSIDE the
  // default sphere — nodeColor/nodeVal keep working. Return null for ordinary
  // nodes (plain sphere, nothing else).
  const nodeThreeObject = useMemo(() => {
    pulseMats.current = new Set();
    return (raw: any): THREE.Object3D | undefined => {
      const n = raw as LearnNode;
      const hl = isHl(n);
      const wantsLabel = n.importance >= LABEL_IMPORTANCE_MIN;
      const wantsGlow = !hl && glowTest(n, lens);
      // Always an object, never the default sphere: spheres are the merged
      // layer's (one InstancedMesh). An empty Group costs no draw call.
      const group = new THREE.Group();
      if (!wantsLabel && !wantsGlow && !hl) return group;
      const radius = radiusFor(n, lens, hl);

      if (hl) {
        // The review halo replaces the lens glow: one halo per node, and gold
        // must win — a lens-coloured glow under it would muddy the signal.
        const mat = new THREE.SpriteMaterial({
          map: getGlowTexture(),
          color: new THREE.Color(LR.reviewHalo),
          transparent: true,
          opacity: PULSE_MAX,
          blending: THREE.NormalBlending, // additive vanishes on white paper
          depthWrite: false,
        });
        const spr = new THREE.Sprite(mat);
        // ~2.3× the lens glow's reach: at whole-graph zoom (5k+ nodes) the gold
        // must read from across the map, over the red "in memory" glows.
        spr.scale.setScalar(radius * 14);
        group.add(spr);
        pulseMats.current.add(mat);
      }
      if (wantsGlow) {
        const spr = new THREE.Sprite(
          new THREE.SpriteMaterial({
            map: getGlowTexture(), // module-scope, built once
            color: new THREE.Color(nodeColorFor(n, lens)),
            transparent: true,
            // NormalBlending, not Additive: additive glow ADDS light to the
            // background, which on the soft-white field sums to ~white, i.e.
            // invisible. A translucent tinted halo reads like ink bleed on
            // paper instead.
            opacity: 0.3,
            blending: THREE.NormalBlending,
            depthWrite: false,
          }),
        );
        spr.scale.setScalar(radius * 6);
        group.add(spr);
      }
      if (wantsLabel) {
        const s = new SpriteText(truncate(n.title, 40));
        s.textHeight = 4;
        s.color = LR.fgSoft;
        s.material.depthWrite = false; // keep depthTest ON — 60 labels floating
        s.position.y = radius + 4;     // over the scene reads as noise
        group.add(s);
      }
      return group;
    };
  }, [lens, isHl]);

  // ── Review pulse. One rAF loop for every gold halo; idle when nothing is
  // highlighted or the map is paused, so Vault (no highlights) pays nothing.
  useEffect(() => {
    if (!active || !highlightIds || highlightIds.size === 0) return;
    // Reduced motion: the halos stay lit at full strength, they just don't breathe.
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    let raf = 0;
    const t0 = performance.now();
    const step = (t: number) => {
      const phase = (Math.sin(((t - t0) / PULSE_MS) * Math.PI * 2) + 1) / 2;
      const o = PULSE_MIN + (PULSE_MAX - PULSE_MIN) * phase;
      for (const m of pulseMats.current) m.opacity = o;
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [active, highlightIds, nodeThreeObject]);

  // Hover label, imperative — putting hoveredId in nodeThreeObject's deps
  // would regenerate every node object on every mouse move. The spheres are
  // the merged layer's, so the hit test is a raycast on its InstancedMesh.
  const hoveredId = useRef<string | null>(null);
  const onNodeHover = useCallback(
    (raw: any) => {
      if ((raw?.id ?? null) === hoveredId.current) return;
      hoveredId.current = raw?.id ?? null;
      // tear down the previous hover sprite first
      clearHoverSprite();
      if (!raw) {
        document.body.style.cursor = "";
        return;
      }
      document.body.style.cursor = "pointer";
      const host = fgRef.current?.scene?.() as THREE.Object3D | undefined;
      if (!host) return; // graceful: no label, no crash
      const s = new SpriteText(truncate(raw.title, 48));
      s.position.set(raw.x ?? 0, raw.y ?? 0, raw.z ?? 0);
      s.textHeight = 6;
      s.color = LR.fg;
      s.backgroundColor = "rgba(255,255,255,0.85)";
      s.padding = 2;
      s.borderRadius = 2;
      s.material.depthTest = false; // hover label always on top
      s.position.y += radiusFor(raw as LearnNode, lens, isHl(raw as LearnNode)) + 7;
      host.add(s);
      hoverRef.current = s;
    },
    [lens, isHl, clearHoverSprite],
  );

  // ── Links: near-invisible baseline; the selected node's neighbourhood is
  // the only thing that snaps into focus (blue = stands-on, green = unlocks).
  const linkColor = useCallback(
    (l: any) => {
      if (!selectedId) return LR.link;
      const s = idOf(l.source), t = idOf(l.target);
      if (t === selectedId) return LR.linkPrereq; // incoming: stands on
      if (s === selectedId) return LR.linkUnlock; // outgoing: unlocks
      return LR.link;
    },
    [selectedId],
  );
  const linkWidth = useCallback(
    (l: any) => (isTouching(l, selectedId) ? 2.2 : 0.5),
    [selectedId],
  );
  const linkArrowLength = useCallback(
    (l: any) => (isTouching(l, selectedId) ? 4 : 0),
    [selectedId],
  );

  // ── Course filter: hide, never rebuild graphData — a rebuild restarts the
  // 1067-node simulation and throws away every position. Hidden constellations
  // keep exerting their forces, so switching back is instantaneous.
  const nodeVisibility = useCallback(
    (n: any) => courseFilter === "all" || n.courseId === courseFilter,
    [courseFilter],
  );
  const linkInFilter = useCallback(
    (l: any) => {
      if (courseFilter === "all") return true;
      const s = typeof l.source === "object" && l.source !== null
        ? (l.source as LearnNode)
        : graph.byId.get(l.source);
      const t = typeof l.target === "object" && l.target !== null
        ? (l.target as LearnNode)
        : graph.byId.get(l.target);
      return s?.courseId === courseFilter && t?.courseId === courseFilter;
    },
    [courseFilter, graph],
  );
  // react-force-graph draws only the selected node's links (wide, coloured,
  // arrowed); every other link is a line in the merged layer.
  const linkVisibility = useCallback(
    (l: any) => isTouching(l, selectedId) && linkInFilter(l),
    [selectedId, linkInFilter],
  );

  // ── Merged layer: every sphere + every untouched link in two draw calls.
  const layer = useRef<MergedLayer | null>(null);
  useEffect(() => {
    const fg = fgRef.current;
    if (!ready || !fg?.scene) return;
    const m = new MergedLayer(graph.nodes, graph.links as any);
    fg.scene().add(m.group);
    layer.current = m;
    return () => { fg.scene().remove(m.group); m.dispose(); layer.current = null; };
  }, [graph, ready]);
  useEffect(() => {
    const [linkCol, linkAlpha] = splitRgba(LR.link);
    layer.current?.update({
      color: (n) => nodeColor(n),
      radius: (n) => radiusFor(n, lens, isHl(n)),
      visible: (n) => courseFilter === "all" || n.courseId === courseFilter,
      linkShown: (l) => !isTouching(l, selectedId) && linkInFilter(l),
      linkColor: linkCol,
      // a 1 px line reads heavier than the 0.5-unit cylinders it replaces
      linkOpacity: linkAlpha * 0.6,
    });
  }, [graph, ready, lens, isHl, nodeColor, courseFilter, selectedId, linkInFilter, layoutRev]);

  // Pointer → the merged spheres: hover label, click to select, background
  // click to clear. A drag (orbit) is not a click.
  const ray = useMemo(() => new THREE.Raycaster(), []);
  const pickAt = useCallback((clientX: number, clientY: number): LearnNode | null => {
    const fg = fgRef.current, el = hostRef.current, m = layer.current;
    if (!fg?.camera || !el || !m) return null;
    const r = el.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1), fg.camera());
    return m.pick(ray);
  }, [ray]);
  const hoverFrame = useRef(0);
  const down = useRef<{ x: number; y: number } | null>(null);
  const onPointerMove = (e: React.PointerEvent) => {
    if (hoverFrame.current || e.buttons) return;
    const { clientX, clientY } = e;
    hoverFrame.current = requestAnimationFrame(() => {
      hoverFrame.current = 0;
      onNodeHover(pickAt(clientX, clientY));
    });
  };
  const onPointerDown = (e: React.PointerEvent) => { down.current = { x: e.clientX, y: e.clientY }; };
  const onPointerUp = (e: React.PointerEvent) => {
    const d = down.current;
    down.current = null;
    if (!d || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5) return;
    const n = pickAt(e.clientX, e.clientY);
    onSelect(n ? n.id : null);
  };

  // ── Camera re-fit on filter change: hiding a constellation leaves the
  // camera parked where the FULL graph fit — a filtered subset can sit
  // entirely off-frame, which reads as "the map went dark" (it did, on
  // 2026-08-21, and looked exactly like a data bug). Fly to the visible
  // nodes instead; the 400 ms delay lets d3's reheat move them first.
  // Dev-only debug handle — lets a console probe read real node positions
  // and the camera without guessing. Stripped by the DEV gate in prod.
  useEffect(() => {
    if (import.meta.env.DEV) {
      (window as any).__learnFG = fgRef.current;
      (window as any).__learnNodes = nodesRef.current;
    }
  });

  useEffect(() => {
    const fly = () => {
      const fg = fgRef.current as any;
      if (!fg?.cameraPosition) return;
      try {
        // Manual centroid+radius flight, NOT zoomToFit: on a tight
        // constellation zoomToFit's fitted distance can land the camera
        // inside the cluster (every node behind the near plane — the
        // "still black" failure of the first fix attempt).
        const vis = nodesRef.current.filter(
          (n: any) =>
            (courseFilter === "all" || n.courseId === courseFilter) &&
            Number.isFinite(n.x) && Number.isFinite(n.y) && Number.isFinite(n.z),
        );
        if (vis.length === 0) return;
        let cx = 0, cy = 0, cz = 0;
        for (const n of vis as any[]) { cx += n.x; cy += n.y; cz += n.z; }
        cx /= vis.length; cy /= vis.length; cz /= vis.length;
        let r = 0;
        for (const n of vis as any[]) {
          const d = Math.hypot(n.x - cx, n.y - cy, n.z - cz);
          if (d > r) r = d;
        }
        const dist = Math.max(200, r * 2.2);
        fg.cameraPosition(
          { x: cx, y: cy, z: cz + dist },
          { x: cx, y: cy, z: cz },
          700,
        );
      } catch {
        // Camera travel is best-effort — a mid-unmount call must not throw.
      }
    };
    // Two passes: an immediate rough flight for responsiveness, then a
    // corrective one after the d3 reheat has largely cooled — the first
    // pass targets a centroid that is still drifting (observed: the
    // constellation framed half-behind the HUD).
    const t1 = window.setTimeout(fly, 400);
    const t2 = window.setTimeout(fly, 2200);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [courseFilter]);

  // ── Fit the camera ONCE per loaded graph, never on later engine stops.
  // Rebuilding the node objects (a lens switch, a highlight change) restarts
  // the engine, and when it stops the NEW objects have not been positioned
  // yet — they all sit at the origin, so getGraphBbox returns a single
  // node-sized box (±6.9) and zoomToFit flew the camera into the middle of
  // the graph (distance ~24 from ~5,500). Measured 2026-11-30. A manual
  // refresh yields a new LearnGraph, which re-arms the fit.
  const fittedFor = useRef<LearnGraph | null>(null);
  const handleEngineStop = useCallback(() => {
    if (fittedFor.current === graph) return;
    fittedFor.current = graph;
    fgRef.current?.zoomToFit(600, 90);
  }, [graph]);


  return (
    <div ref={hostRef} className="learn-map"
         onPointerMove={onPointerMove} onPointerDown={onPointerDown} onPointerUp={onPointerUp}
         onPointerLeave={() => onNodeHover(null)}>
      {!webglOk ? (
        <FallbackPanel />
      ) : size.w > 1 ? (
        <MapErrorBoundary fallback={<FallbackPanel />}>
          <ForceGraph3D
            ref={fgRef}
            graphData={graphData}
            width={size.w}
            height={size.h}
            // Transparent clear colour: the depth gradient lives on .learn-map
            // (learn.css), mirroring the outgoing conceptmap.html's radial
            // gradient with the values inverted for dark.
            backgroundColor="rgba(0,0,0,0)"
            showNavInfo={false}
            nodeLabel=""
            nodeRelSize={NODE_REL_SIZE}
            nodeOpacity={0.92}
            nodeVal={nodeVal}
            nodeColor={nodeColor}
            nodeThreeObject={nodeThreeObject as any}
            nodeThreeObjectExtend={false}
            nodeVisibility={nodeVisibility}
            linkVisibility={linkVisibility}
            linkColor={linkColor}
            linkWidth={linkWidth}
            linkOpacity={0.9} // per-link alpha lives in the colour
            linkDirectionalArrowLength={linkArrowLength}
            linkDirectionalArrowRelPos={0.9}
            linkDirectionalArrowColor={linkColor}
            warmupTicks={0}
            cooldownTicks={2} // pinned: a tick only moves objects to their fx/fy/fz
            d3VelocityDecay={0.35}
            enableNodeDrag={false} // read-only surface; dragging reheats a 1067-node sim
            onEngineStop={handleEngineStop}
          />
        </MapErrorBoundary>
      ) : null /* placeholder until the container reports a real size */}
    </div>
  );
}
