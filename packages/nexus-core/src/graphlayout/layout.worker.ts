/// <reference path="./d3-force-3d.d.ts" />
/**
 * Runs a 3D force layout off the main thread.
 *
 * A force simulation over the ~5.4k-concept learning graph costs 40–200 ms per
 * tick. In react-force-graph's render loop that held the page at 3–5 fps for
 * 15 s+ after every load (measured 2026-11-30, both the Overblik map and the
 * Review/Vault observatory). Here it runs in a worker; the caller draws the
 * graph pinned at the result (see ./index.ts).
 *
 * Forces, start positions and tick count are parameters and each map passes
 * exactly what its render loop used (same d3 defaults otherwise), so the map
 * looks as it did — only the work moved. (A first version tuned ticks/theta
 * and flattened the seeds for speed; the graphs came out denser and flat.)
 */
import { forceLink, forceManyBody, forceSimulation } from "d3-force-3d";
import type { LayoutRequest } from "./types";

type SimNode = LayoutRequest["nodes"][number] & { vx?: number; vy?: number; vz?: number };

self.onmessage = (e: MessageEvent<LayoutRequest>) => {
  const r = e.data;
  const anchors = new Map(r.anchors.map(([g, x, y, z]) => [g, { x, y, z }]));
  const ns: SimNode[] = r.nodes.map((n) => ({ ...n }));
  const ids = new Set(ns.map((n) => n.id));
  const ls = r.links.filter((l) => ids.has(l.source) && ids.has(l.target)).map((l) => ({ ...l }));

  let pulled: SimNode[] = [];
  const anchor = Object.assign((alpha: number) => {
    const k = r.anchorStrength * alpha;
    for (const n of pulled) {
      const a = anchors.get(n.group);
      if (!a) continue;
      n.vx! += (a.x - n.x!) * k;
      n.vy! += (a.y - n.y!) * k;
      n.vz! += (a.z - n.z!) * k;
    }
  }, { initialize: (nn: SimNode[]) => { pulled = nn; } });

  const charge = forceManyBody().strength(r.charge).theta(r.theta ?? 0.9);
  if (r.distanceMax != null) charge.distanceMax(r.distanceMax);
  const sim = forceSimulation(ns, 3)
    .force("link", forceLink(ls).id((d: SimNode) => d.id).distance(r.linkDistance))
    .force("charge", charge)
    .force("anchor", anchor)
    .velocityDecay(r.velocityDecay ?? 0.4)
    .stop();
  for (let i = 0; i < r.ticks; i++) sim.tick();

  const out = new Float32Array(ns.length * 3);
  ns.forEach((n, i) => { out[3 * i] = n.x!; out[3 * i + 1] = n.y!; out[3 * i + 2] = n.z!; });
  (self as unknown as Worker).postMessage(out, [out.buffer]);
};
