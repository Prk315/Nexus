/**
 * A concept graph drawn the way the Learn & Retain concept map in Vault draws
 * one (web/generated/dag_forcegraph3d.html): lit spheres on a soft grey ground,
 * thin edges tinted by review heat, dark labels on a 60 %-white pill, an
 * orbit camera that drifts until you touch it.
 *
 * Generic over the Overblik's two uses — the whole learning graph (clustered
 * per course, course names as labels) and the small pensum graphs (concept
 * labels on the best-connected nodes). Sphere colour = performance state;
 * a ring marks a node as "this week" (ink) or "due for review" (orange).
 *
 * Loaded lazily: three.js is heavy and only the Overblik needs it.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import ForceGraph3D, { type ForceGraphMethods } from "react-force-graph-3d";
import SpriteText from "three-spritetext";
import * as THREE from "three";
import type { PerfState } from "../pensum/pensumData";
import { graphKey, layoutInWorker, readLayout, writeLayout } from "@nexus/core/graphlayout";

export interface CMNode {
  id: string;
  state: PerfState;
  /** 0..1 — sphere size, as importance does in the concept map. */
  weight: number;
  title: string;
  group?: number;
  ring?: "week" | "due";
  heat?: number;
}

export interface CMLabel { id: string; text: string; strong?: boolean; group?: number; }

interface Props {
  nodes: CMNode[];
  links: { source: string; target: string }[];
  /** Labels on nodes (small graphs) or, with `group`, floating above a cluster (big graph). */
  labels?: CMLabel[];
  clustered?: boolean;
  onNodeClick?: (id: string) => void;
  ariaLabel: string;
}

export const SPHERE: Record<PerfState, string> = {
  good: "#0ca30c", mixed: "#fab219", lacking: "#d03b3b", unknown: "#8b8b93",
};
const RING: Record<NonNullable<CMNode["ring"]>, string> = { week: "#1A1A24", due: "#C2410C" };

function heatCol(h: number): string {
  const t = Math.max(0, Math.min(1, h));
  const c = [150, 152, 160], hot = [232, 84, 22];
  return `rgb(${c.map((v, i) => Math.round(v + (hot[i] - v) * t)).join(",")})`;
}

type GNode = CMNode & { x?: number; y?: number; z?: number; vx?: number; vy?: number; vz?: number;
                        fx?: number; fy?: number; fz?: number; isLabel?: boolean; label?: CMLabel };

/** Greedy spiral packing of the course discs, pensum first in the middle —
 *  the same arrangement the canvas mockup was drawn with. The spiral is
 *  stretched to the card's aspect, so a wide card gets a wide cloud. */
function packCenters(groups: { id: number; n: number; first: boolean }[], aspect: number) {
  const ax = 1.4 * Math.sqrt(aspect), ay = 1.4 / Math.sqrt(aspect);
  const placed: { id: number; x: number; y: number; r: number }[] = [];
  for (const g of [...groups].sort((a, b) => Number(b.first) - Number(a.first) || b.n - a.n)) {
    const r = 10 + 3.1 * Math.sqrt(g.n);
    let t = 0, x = 0, y = 0;
    for (;;) {
      x = ax * t * Math.cos(t); y = ay * t * Math.sin(t);
      if (placed.every((p) => Math.hypot(x - p.x, y - p.y) > r + p.r + 14)) break;
      t += 0.05;
    }
    placed.push({ id: g.id, x, y, r });
  }
  return new Map(placed.map((p) => [p.id, p]));
}

/** v2: the first worker layout (2026-11-30, tuned for speed) came out dense
 *  and flat — a new slot so no device keeps showing it from cache. */
const LAYOUT_SLOT = "overblik-v2";

let ringTexture: THREE.Texture | null = null;
function ringSprite(color: string, size: number): THREE.Sprite {
  if (!ringTexture) {
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const g = c.getContext("2d")!;
    g.strokeStyle = "#fff"; g.lineWidth = 6;
    g.beginPath(); g.arc(32, 32, 27, 0, Math.PI * 2); g.stroke();
    ringTexture = new THREE.CanvasTexture(c);
  }
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: ringTexture, color, transparent: true, depthWrite: false }));
  s.scale.set(size, size, 1);
  return s;
}

function pill(text: string, strong: boolean, height: number): SpriteText {
  const s = new SpriteText(text);
  s.color = "#2f2f38";
  s.backgroundColor = "rgba(249,249,251,0.62)";
  s.padding = 1.2;
  s.borderRadius = 2;
  s.textHeight = height;
  s.fontWeight = strong ? "700" : "500";
  s.fontFace = "-apple-system, BlinkMacSystemFont, Helvetica, Arial, sans-serif";
  (s.material as THREE.SpriteMaterial).depthWrite = false;
  return s;
}

function useSize<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ w: Math.floor(e.contentRect.width), h: Math.floor(e.contentRect.height) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size] as const;
}

const relSize = (n: GNode, base: number) => Math.cbrt(0.6 + 1.6 * n.weight) * base;

export default function ConceptMap3D({ nodes, links, labels = [], clustered = false, onNodeClick, ariaLabel }: Props) {
  const [box, size] = useSize<HTMLDivElement>();
  const fg = useRef<ForceGraphMethods<GNode> | undefined>(undefined);
  const settled = useRef(false);
  const ticks = useRef(0);
  const big = nodes.length > 400;
  const base = big ? 1.6 : 3.2;

  // the card's aspect in coarse steps — a new step re-packs the clusters
  const aspect = clustered && size.w && size.h ? Math.round((size.w / size.h) * 4) / 4 : 1;

  // The big clustered graph's simulation runs in a worker (@nexus/core/graphlayout)
  // and the map draws it pinned: in the render loop it cost 40–200 ms a tick and
  // held the page at ~5 fps for ~15 s. The worker runs the SAME start, forces
  // and tick count, so the map looks as it did; the result is cached per device.
  const offload = big && clustered;

  const seed = useMemo(() => {
    const centers = clustered
      ? packCenters([...new Set(nodes.map((n) => n.group ?? 0))].map((id) => ({
          id, n: nodes.filter((n) => (n.group ?? 0) === id).length,
          first: labels.some((l) => l.group === id && l.strong),
        })), aspect)
      : null;
    const pos = nodes.map((n) => {
      const c = centers?.get(n.group ?? 0);
      const j = () => (Math.random() - 0.5) * (c ? c.r : 40);
      return [(c?.x ?? 0) + j(), (c?.y ?? 0) + j(), j()] as const;
    });
    return { centers, pos };
  }, [nodes, labels, clustered, aspect]);

  const layoutKey = useMemo(
    () => (offload ? graphKey(nodes.map((n) => n.id), links.length, String(aspect)) : ""),
    [offload, nodes, links, aspect],
  );
  const [layout, setLayout] = useState<{ key: string; pos: Float32Array } | null>(null);
  const done = layout?.key === layoutKey ? layout.pos : null;

  useEffect(() => {
    if (!offload || done) return;
    const cached = readLayout(LAYOUT_SLOT, layoutKey, nodes.length);
    if (cached) { setLayout({ key: layoutKey, pos: cached }); return; }
    const job = layoutInWorker({
      nodes: nodes.map((n, i) => ({ id: n.id, group: n.group ?? 0, x: seed.pos[i][0], y: seed.pos[i][1], z: seed.pos[i][2] })),
      links,
      // exactly the render loop's forces: charge −6 (max 40), springs 6, pull 0.12 to (cx, cy, 0)
      charge: -6, distanceMax: 40, linkDistance: 6,
      anchors: [...(seed.centers?.values() ?? [])].map((c) => [c.id, c.x, c.y, 0]),
      anchorStrength: 0.12,
      // warm-up 40 + the ~80 cool-down ticks the render loop reached in its
      // 15 s cooldownTime on this Mac — the layout he was used to
      ticks: 120,
    });
    job.result
      .then((pos) => { setLayout({ key: layoutKey, pos }); writeLayout(LAYOUT_SLOT, layoutKey, pos); })
      .catch((e) => console.error("[learn] graph layout worker failed", e));
    return job.cancel;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offload, layoutKey, seed]);

  const { data, centers } = useMemo(() => {
    settled.current = false;
    ticks.current = 0;
    const { centers } = seed;
    const gnodes: GNode[] = nodes.map((n, i) => {
      const [x, y, z] = done ? [done[3 * i], done[3 * i + 1], done[3 * i + 2]] : seed.pos[i];
      return offload ? { ...n, x, y, z, fx: x, fy: y, fz: z } : { ...n, x, y, z };
    });
    const byId = new Map(gnodes.map((n) => [n.id, n]));
    for (const l of labels) {
      if (l.group != null && centers) {
        const c = centers.get(l.group);
        if (c) gnodes.push({ id: `label:${l.group}`, state: "unknown", weight: 0, title: l.text, isLabel: true, label: l,
                             fx: c.x, fy: c.y + c.r + 6, fz: 0 });
      } else {
        const n = byId.get(l.id);
        if (n) n.label = l;
      }
    }
    return { data: { nodes: gnodes, links: links.map((l) => ({ ...l })) }, centers };
  }, [seed, done, offload, nodes, links, labels]);

  // forces: weak charge, short springs, and (big graph) a pull toward each course's disc
  useEffect(() => {
    const g = fg.current;
    if (!g) return;
    if (offload) {
      // pinned — the worker ran these; the link force stays only because it is
      // what resolves link ends to node objects
      g.d3Force("charge", null);
      g.d3Force("center", null);
      return;
    }
    const charge = g.d3Force("charge");
    charge?.strength?.((n: GNode) => (n.isLabel ? 0 : big ? -6 : -22));
    charge?.distanceMax?.(big ? 40 : 120);
    g.d3Force("link")?.distance?.(big ? 6 : 12);
    if (centers) {
      g.d3Force("center", null);
      let ns: GNode[] = [];
      const pull = Object.assign((alpha: number) => {
        for (const n of ns) {
          if (n.isLabel) continue;
          const c = centers.get(n.group ?? 0);
          if (!c) continue;
          n.vx! += (c.x - n.x!) * 0.12 * alpha;
          n.vy! += (c.y - n.y!) * 0.12 * alpha;
          n.vz! += (0 - n.z!) * 0.12 * alpha;
        }
      }, { initialize: (nodes: unknown[]) => { ns = nodes as GNode[]; } });
      g.d3Force("cluster", pull);
    }
  }, [data, centers, big, offload, size.w > 0]);

  // zoomToFit frames a box the orbit can swing through, so it lands loose.
  // Frame the settled nodes head-on instead: centre on their box, back off
  // just far enough for both the card's width and height.
  const fit = () => {
    const g = fg.current;
    if (!g || !size.w) return;
    const ns = data.nodes.filter((n) => n.x != null);
    if (!ns.length) return;
    const lo = { x: Infinity, y: Infinity, z: Infinity }, hi = { x: -Infinity, y: -Infinity, z: -Infinity };
    for (const n of ns) for (const k of ["x", "y", "z"] as const) {
      lo[k] = Math.min(lo[k], n[k]!); hi[k] = Math.max(hi[k], n[k]!);
    }
    const c = { x: (lo.x + hi.x) / 2, y: (lo.y + hi.y) / 2, z: (lo.z + hi.z) / 2 };
    const cam = g.camera() as THREE.PerspectiveCamera;
    const t = Math.tan((cam.fov * Math.PI) / 360);
    const dist = (big ? 1.12 : 1.18) * Math.max((hi.y - lo.y) / 2 / t, (hi.x - lo.x) / 2 / (t * (size.w / size.h)))
      + (hi.z - lo.z) * 0.5;
    g.cameraPosition({ x: c.x, y: c.y, z: c.z + dist }, c, 500);
  };
  const onStop = () => { settled.current = true; fit(); };
  // frame while it settles too — with four WebGL cards the cool-down takes
  // seconds, and the default camera starts far out
  const onTick = () => {
    if (settled.current) return;
    const t = ++ticks.current;
    if (t === 1 || t % 25 === 0) fit(); // tick 1 = right after the warm-up ticks
  };

  // the card changes size with the window: frame it again once the layout has settled
  useEffect(() => {
    if (!settled.current) return;
    const t = setTimeout(fit, 150);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [size.w, size.h]);

  // the concept map drifts until touched
  useEffect(() => {
    const g = fg.current;
    if (!g || !size.w) return;
    const ctl = g.controls() as { autoRotate: boolean; autoRotateSpeed: number; enableZoom: boolean;
                                  addEventListener: (e: string, f: () => void) => void };
    // The wheel scrolls the page. With zoom on, scrolling past a graph zoomed
    // whichever one sat under the cursor and left it badly framed.
    ctl.enableZoom = false;
    ctl.autoRotate = true;
    ctl.autoRotateSpeed = big ? 0.25 : 0.5;
    ctl.addEventListener("start", () => { ctl.autoRotate = false; });
  }, [size.w, big]);

  return (
    <div ref={box} role="img" aria-label={ariaLabel} className="absolute inset-0">
      {/* The big map is drawn only once its real layout is there: the seeds
          it starts from looked like a different, uglier graph for the 10–30 s
          the worker takes on a device's first load. */}
      {offload && !done && (
        <div className="absolute inset-0 flex items-center justify-center text-[11.5px] text-[#85858F]">Lægger grafen ud…</div>
      )}
      {size.w > 0 && (!offload || done) && (
        <ForceGraph3D
          ref={fg}
          width={size.w}
          height={size.h}
          graphData={data}
          backgroundColor="rgba(0,0,0,0)"
          rendererConfig={{ alpha: true, antialias: true }}
          showNavInfo={false}
          controlType="orbit"
          nodeRelSize={base}
          nodeVal={(n: GNode) => (n.isLabel ? 0.0001 : 0.6 + 1.6 * n.weight)}
          nodeColor={(n: GNode) => SPHERE[n.state]}
          nodeOpacity={0.95}
          nodeResolution={big ? 6 : 14}
          nodeLabel={(n: GNode) => (n.isLabel ? "" : n.title)}
          nodeThreeObjectExtend={(n: GNode) => !n.isLabel}
          nodeThreeObject={(n: GNode) => {
            if (n.isLabel && n.label) return pill(n.label.text, !!n.label.strong, n.label.strong ? 15 : 11);
            if (!n.ring && !n.label) return null as unknown as THREE.Object3D;
            const g = new THREE.Group();
            const r = relSize(n, base);
            if (n.ring) g.add(ringSprite(RING[n.ring], r * 3.1));
            if (n.label) {
              const s = pill(n.label.text, !!n.label.strong, big ? 3 : 9);
              s.position.set(0, r + 6, 0);
              g.add(s);
            }
            return g;
          }}
          linkColor={(l: { source: GNode | string; target: GNode | string }) => {
            const a = l.source as GNode, b = l.target as GNode;
            return heatCol(Math.max(a.heat ?? 0, b.heat ?? 0));
          }}
          linkOpacity={big ? 0.5 : 0.7}
          linkWidth={0}
          enableNodeDrag={false}
          warmupTicks={offload ? 0 : 60}
          cooldownTicks={offload ? 1 : 200}
          onEngineStop={onStop}
          onEngineTick={onTick}
          onNodeClick={(n: GNode) => { if (!n.isLabel) onNodeClick?.(n.id); }}
        />
      )}
    </div>
  );
}
