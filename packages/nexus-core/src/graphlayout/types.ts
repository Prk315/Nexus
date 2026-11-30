export interface LayoutRequest {
  /** Seed positions; the result comes back in this order. */
  nodes: { id: string; group: number; x: number; y: number; z: number }[];
  links: { source: string; target: string }[];
  charge: number;
  distanceMax?: number;
  theta?: number;
  linkDistance: number;
  /** [group, x, y, z] — every node is pulled toward its group's point. */
  anchors: [number, number, number, number][];
  anchorStrength: number;
  velocityDecay?: number;
  ticks: number;
  /** alpha reached after `ticks` (default 0.01). */
  alphaEnd?: number;
}
