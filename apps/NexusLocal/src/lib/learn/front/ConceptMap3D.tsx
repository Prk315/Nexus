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
import type { LayoutRequest } from "./layout.worker";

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

function fnv(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36);
}

/** One cached layout per device: the graph changes rarely, and a key built
 *  from its node ids, link count and card aspect drops a stale one. */
const LAYOUT_KEY = "nl-cm-layout";
function readLayout(key: string, n: number): Float32Array | null {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { key: string; pos: number[] };
    return v.key === key && v.pos.length === 3 * n ? Float32Array.from(v.pos) : null;
  } catch { return null; }
}
function writeLayout(key: string, pos: Float32Array) {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify({ key, pos: Array.from(pos, (v) => Math.round(v * 10) / 10) }));
  } catch { /* quota: next visit just lays it out again */ }
}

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

/** The big graph in two draw calls instead of ~15 000. react-force-graph gives
 *  every node a Mesh and every link a Line, so 5.4k concepts + their prereqs
 *  meant one WebGL draw per object per frame — measured 3–5 fps, 350 ms
 *  frames, even after the layout had settled. Plain nodes become ONE
 *  InstancedMesh and all links ONE LineSegments, moved along on each engine
 *  tick; only nodes that carry a ring or a label keep their own object. */
class Merged {
  readonly group = new THREE.Group();
  private mesh: THREE.InstancedMesh;
  private lines: THREE.LineSegments;
  private m = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private v = new THREE.Vector3();
  private sc = new THREE.Vector3();
  constructor(readonly nodes: GNode[], readonly links: { source: unknown; target: unknown }[], private base: number) {
    this.mesh = new THREE.InstancedMesh(
      new THREE.SphereGeometry(1, 8, 6),
      new THREE.MeshLambertMaterial({ transparent: true, opacity: 0.95 }),
      nodes.length,
    );
    const col = new THREE.Color();
    nodes.forEach((n, i) => this.mesh.setColorAt(i, col.set(SPHERE[n.state])));
    this.mesh.frustumCulled = false;
    const pos = new Float32Array(links.length * 6);
    const colors = new Float32Array(links.length * 6);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    this.lines = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.5 }));
    this.lines.frustumCulled = false;
    this.group.add(this.lines, this.mesh);
  }
  /** colours depend on the link's ends, which the simulation resolves to objects */
  private coloured = false;
  sync() {
    this.nodes.forEach((n, i) => {
      const r = relSize(n, this.base);
      this.m.compose(this.v.set(n.x ?? 0, n.y ?? 0, n.z ?? 0), this.q, this.sc.set(r, r, r));
      this.mesh.setMatrixAt(i, this.m);
    });
    this.mesh.instanceMatrix.needsUpdate = true;
    const pos = this.lines.geometry.getAttribute("position") as THREE.BufferAttribute;
    const colAttr = this.lines.geometry.getAttribute("color") as THREE.BufferAttribute;
    const c = new THREE.Color();
    this.links.forEach((l, i) => {
      const a = l.source as GNode, b = l.target as GNode;
      if (typeof a !== "object" || typeof b !== "object") return;
      pos.setXYZ(2 * i, a.x ?? 0, a.y ?? 0, a.z ?? 0);
      pos.setXYZ(2 * i + 1, b.x ?? 0, b.y ?? 0, b.z ?? 0);
      if (!this.coloured) {
        c.set(heatCol(Math.max(a.heat ?? 0, b.heat ?? 0)));
        colAttr.setXYZ(2 * i, c.r, c.g, c.b); colAttr.setXYZ(2 * i + 1, c.r, c.g, c.b);
      }
    });
    if (!this.coloured && this.links.every((l) => typeof l.source === "object")) {
      this.coloured = true; colAttr.needsUpdate = true;
    }
    pos.needsUpdate = true;
  }
  /** the plain node under a ray, for the hover title */
  pick(ray: THREE.Raycaster): GNode | null {
    const hit = ray.intersectObject(this.mesh, false)[0];
    return hit?.instanceId != null ? this.nodes[hit.instanceId] : null;
  }
  dispose() {
    this.mesh.geometry.dispose(); (this.mesh.material as THREE.Material).dispose();
    this.lines.geometry.dispose(); (this.lines.material as THREE.Material).dispose();
  }
}

export default function ConceptMap3D({ nodes, links, labels = [], clustered = false, onNodeClick, ariaLabel }: Props) {
  const [box, size] = useSize<HTMLDivElement>();
  const fg = useRef<ForceGraphMethods<GNode> | undefined>(undefined);
  const settled = useRef(false);
  const ticks = useRef(0);
  const merged = useRef<Merged | null>(null);
  const [hover, setHover] = useState<{ x: number; y: number; title: string } | null>(null);
  const big = nodes.length > 400;
  const base = big ? 1.6 : 3.2;

  // the card's aspect in coarse steps — a new step re-packs the clusters
  const aspect = clustered && size.w && size.h ? Math.round((size.w / size.h) * 4) / 4 : 1;
  // the big clustered graph is laid out in a worker and drawn pinned (layout.worker.ts)
  const offload = big && clustered;

  const seed = useMemo(() => {
    const centers = clustered
      ? packCenters([...new Set(nodes.map((n) => n.group ?? 0))].map((id) => ({
          id, n: nodes.filter((n) => (n.group ?? 0) === id).length,
          first: labels.some((l) => l.group === id && l.strong),
        })), aspect)
      : null;
    // seeds spread evenly over each course's disc, so the graph already reads
    // as its clusters while the worker refines the layout
    const pos = nodes.map((n) => {
      const c = centers?.get(n.group ?? 0);
      if (!c) { const j = () => (Math.random() - 0.5) * 40; return [j(), j(), j()] as const; }
      const r = 0.8 * c.r * Math.sqrt(Math.random()), t = Math.random() * 2 * Math.PI;
      return [c.x + r * Math.cos(t), c.y + r * Math.sin(t), (Math.random() - 0.5) * 0.3 * c.r] as const;
    });
    return { centers, pos };
  }, [nodes, labels, clustered, aspect]);

  const layoutKey = useMemo(
    () => (offload ? `${fnv(nodes.map((n) => n.id).join("|"))}:${links.length}:${aspect}` : ""),
    [offload, nodes, links, aspect],
  );
  const [layout, setLayout] = useState<{ key: string; pos: Float32Array } | null>(null);
  const done = layout?.key === layoutKey ? layout.pos : null;

  // cached layout, else lay it out in a worker (from the seed positions)
  useEffect(() => {
    if (!offload || done) return;
    const cached = readLayout(layoutKey, nodes.length);
    if (cached) { setLayout({ key: layoutKey, pos: cached }); return; }
    const w = new Worker(new URL("./layout.worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (e: MessageEvent<Float32Array>) => {
      setLayout({ key: layoutKey, pos: e.data });
      writeLayout(layoutKey, e.data);
      w.terminate();
    };
    w.onerror = (e) => { console.error("[learn] graph layout worker failed", e); w.terminate(); };
    const req: LayoutRequest = {
      nodes: nodes.map((n, i) => ({ id: n.id, group: n.group ?? 0, x: seed.pos[i][0], y: seed.pos[i][1], z: seed.pos[i][2] })),
      links,
      centers: [...(seed.centers?.values() ?? [])].map((c) => [c.id, c.x, c.y]),
      ticks: 120,
    };
    w.postMessage(req);
    return () => w.terminate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offload, layoutKey, seed]);

  const { data, centers } = useMemo(() => {
    settled.current = false;
    ticks.current = 0;
    const { centers } = seed;
    const gnodes: GNode[] = nodes.map((n, i) => {
      const x = done ? done[3 * i] : seed.pos[i][0];
      const y = done ? done[3 * i + 1] : seed.pos[i][1];
      const z = done ? done[3 * i + 2] : seed.pos[i][2];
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
      // pinned: the worker already ran these forces; the link force stays only
      // because it is what resolves link ends to node objects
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
  const onStop = () => { merged.current?.sync(); settled.current = true; fit(); };
  // frame while it settles too — with four WebGL cards the cool-down takes
  // seconds, and the default camera starts far out
  const onTick = () => {
    merged.current?.sync();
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

  // big graph: plain nodes + all links as two merged objects (see Merged)
  const plain = (n: GNode) => !n.isLabel && !n.ring && !n.label;
  useEffect(() => {
    const g = fg.current;
    if (!big || !g || !size.w) return;
    const m = new Merged(data.nodes.filter(plain), data.links, base);
    m.sync();
    g.scene().add(m.group);
    merged.current = m;
    return () => { g.scene().remove(m.group); m.dispose(); merged.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, big, base, size.w > 0]);

  // a card scrolled out of view stops drawing
  useEffect(() => {
    const el = box.current, g = fg.current;
    if (!el || !g) return;
    const io = new IntersectionObserver(([e]) => {
      if (e.isIntersecting) g.resumeAnimation(); else g.pauseAnimation();
    });
    io.observe(el);
    return () => io.disconnect();
  }, [size.w > 0]); // eslint-disable-line react-hooks/exhaustive-deps

  // hover title for the merged nodes (react-force-graph only knows its own objects)
  const ray = useMemo(() => new THREE.Raycaster(), []);
  const frame = useRef(0);
  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!merged.current || frame.current) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const g = fg.current, m = merged.current;
      if (!g || !m) return;
      ray.setFromCamera(new THREE.Vector2((x / rect.width) * 2 - 1, -(y / rect.height) * 2 + 1), g.camera());
      const n = m.pick(ray);
      setHover(n ? { x, y, title: n.title } : null);
    });
  };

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
    <div ref={box} role="img" aria-label={ariaLabel} className="absolute inset-0"
         onPointerMove={big ? onMove : undefined} onPointerLeave={() => setHover(null)}>
      {hover && (
        <div className="pointer-events-none absolute z-10 max-w-[260px] -translate-x-1/2 -translate-y-[calc(100%+10px)] rounded-md bg-[#1A1A24]/90 px-2 py-1 text-[11px] font-medium text-white"
             style={{ left: hover.x, top: hover.y }}>{hover.title}</div>
      )}
      {size.w > 0 && (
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
          nodeVisibility={(n: GNode) => !big || !plain(n)}
          linkVisibility={!big}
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
