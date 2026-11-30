/**
 * Lays out the big learning graph off the main thread.
 *
 * The force simulation over ~5.4k concepts costs 40–200 ms per tick; run in
 * react-force-graph's render loop it held the whole Learn page at ~5 fps for
 * ~15 s after every load (measured 2026-11-30). Here it runs in a worker, and
 * ConceptMap3D draws the graph pinned — first at its seed positions, then at
 * the result, which it also caches so the next visit starts finished.
 *
 * Same forces the graph used in the render loop: weak charge, short springs,
 * and a pull toward each course's disc, with z flattened.
 */
import { forceLink, forceManyBody, forceSimulation } from "d3-force-3d";

export interface LayoutRequest {
  nodes: { id: string; group: number; x: number; y: number; z: number }[];
  links: { source: string; target: string }[];
  centers: [number, number, number][]; // [group, x, y]
  ticks: number;
}

type SimNode = LayoutRequest["nodes"][number] & { vx?: number; vy?: number; vz?: number };

self.onmessage = (e: MessageEvent<LayoutRequest>) => {
  const { nodes, links, centers, ticks } = e.data;
  const c = new Map(centers.map(([g, x, y]) => [g, { x, y }]));
  const ns: SimNode[] = nodes.map((n) => ({ ...n }));
  const ids = new Set(ns.map((n) => n.id));
  const ls = links.filter((l) => ids.has(l.source) && ids.has(l.target)).map((l) => ({ ...l }));
  let pullNodes: SimNode[] = [];
  const pull = Object.assign((alpha: number) => {
    for (const n of pullNodes) {
      const p = c.get(n.group);
      if (!p) continue;
      n.vx! += (p.x - n.x) * 0.12 * alpha;
      n.vy! += (p.y - n.y) * 0.12 * alpha;
      n.vz! += (0 - n.z) * 0.12 * alpha;
    }
  }, { initialize: (nn: SimNode[]) => { pullNodes = nn; } });

  const sim = forceSimulation(ns, 3)
    .force("link", forceLink(ls).id((d: SimNode) => d.id).distance(6))
    .force("charge", forceManyBody().strength(-6).distanceMax(40).theta(1.2))
    .force("cluster", pull)
    // the seeds already sit on their discs, so a shorter cool-down suffices:
    // alpha 1 → ~0.02 over `ticks` instead of d3's default 300
    .alphaDecay(1 - Math.pow(0.02, 1 / ticks))
    .stop();
  for (let i = 0; i < ticks; i++) sim.tick();

  const out = new Float32Array(ns.length * 3);
  ns.forEach((n, i) => { out[3 * i] = n.x; out[3 * i + 1] = n.y; out[3 * i + 2] = n.z; });
  (self as unknown as Worker).postMessage(out, [out.buffer]);
};
