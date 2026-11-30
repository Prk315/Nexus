/**
 * The observatory's plain geometry in two draw calls.
 *
 * react-force-graph gives every node a Mesh and every link (at linkWidth > 0)
 * a cylinder Mesh, so ~5.4k concepts + their prereqs were ~11k WebGL draws per
 * frame — measured ~25 fps with the layout already settled (2026-11-30). Here
 * every node sphere is one InstancedMesh and every untouched link one
 * LineSegments. react-force-graph keeps drawing only what is special: labels,
 * glows, the gold review halos (as node objects without a sphere) and the
 * selected node's links with their arrows.
 *
 * Positions are pinned (the layout runs in a worker), so geometry is rebuilt
 * only when a lens, the course filter, the highlight set or the layout changes.
 */
import * as THREE from "three";
import type { LearnNode } from "./data";

export interface Style {
  color: (n: LearnNode) => string;
  radius: (n: LearnNode) => number;
  visible: (n: LearnNode) => boolean;
  /** links drawn here (the rest — the selection — react-force-graph draws) */
  linkShown: (l: { source: unknown; target: unknown }) => boolean;
  linkColor: string;
  linkOpacity: number;
}

const idOf = (x: any): string => (typeof x === "object" && x !== null ? x.id : x);

export class MergedLayer {
  readonly group = new THREE.Group();
  private mesh: THREE.InstancedMesh;
  private lines: THREE.LineSegments;
  private byId: Map<string, LearnNode>;
  private m = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private v = new THREE.Vector3();
  private s = new THREE.Vector3();
  private c = new THREE.Color();

  constructor(private nodes: LearnNode[], private links: { source: unknown; target: unknown }[]) {
    this.byId = new Map(nodes.map((n) => [n.id, n]));
    this.mesh = new THREE.InstancedMesh(
      new THREE.SphereGeometry(1, 10, 8),
      new THREE.MeshLambertMaterial({ transparent: true, opacity: 0.92 }),
      nodes.length,
    );
    this.mesh.frustumCulled = false;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(links.length * 6), 3));
    this.lines = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ transparent: true, depthWrite: false }));
    this.lines.frustumCulled = false;
    this.group.add(this.lines, this.mesh);
  }

  /** Re-apply colour, size, visibility and positions (all cheap loops). */
  update(st: Style) {
    this.nodes.forEach((n: any, i) => {
      const r = st.visible(n) ? st.radius(n) : 0;
      this.m.compose(this.v.set(n.x ?? 0, n.y ?? 0, n.z ?? 0), this.q, this.s.set(r, r, r));
      this.mesh.setMatrixAt(i, this.m);
      this.mesh.setColorAt(i, this.c.set(st.color(n)));
    });
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;

    const pos = this.lines.geometry.getAttribute("position") as THREE.BufferAttribute;
    let k = 0;
    for (const l of this.links) {
      if (!st.linkShown(l)) continue;
      const a: any = this.byId.get(idOf(l.source)), b: any = this.byId.get(idOf(l.target));
      if (!a || !b) continue;
      pos.setXYZ(k++, a.x ?? 0, a.y ?? 0, a.z ?? 0);
      pos.setXYZ(k++, b.x ?? 0, b.y ?? 0, b.z ?? 0);
    }
    pos.needsUpdate = true;
    this.lines.geometry.setDrawRange(0, k);
    const mat = this.lines.material as THREE.LineBasicMaterial;
    mat.color.set(st.linkColor);
    mat.opacity = st.linkOpacity;
  }

  /** The visible node under a ray (hidden nodes have scale 0 and never hit). */
  pick(ray: THREE.Raycaster): LearnNode | null {
    const hit = ray.intersectObject(this.mesh, false)[0];
    return hit?.instanceId != null ? this.nodes[hit.instanceId] : null;
  }

  dispose() {
    this.mesh.geometry.dispose(); (this.mesh.material as THREE.Material).dispose();
    this.lines.geometry.dispose(); (this.lines.material as THREE.Material).dispose();
  }
}

/** "rgba(70,80,105,0.16)" → ["rgb(70,80,105)", 0.16] (three's Color has no alpha). */
export function splitRgba(css: string): [string, number] {
  const m = css.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+))?\s*\)/);
  if (!m) return [css, 1];
  return [`rgb(${m[1]},${m[2]},${m[3]})`, m[4] != null ? Number(m[4]) : 1];
}
