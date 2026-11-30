export interface LayoutRequest {
  /** Start positions — omit x/y/z to let d3 seed the node itself (its 3D
   *  phyllotaxis), exactly as a render-loop simulation would. The result comes
   *  back in this order. */
  nodes: { id: string; group: number; x?: number; y?: number; z?: number }[];
  links: { source: string; target: string }[];
  charge: number;
  distanceMax?: number;
  theta?: number;
  linkDistance: number;
  /** [group, x, y, z] — every node is pulled toward its group's point. */
  anchors: [number, number, number, number][];
  anchorStrength: number;
  velocityDecay?: number;
  /** Run exactly the ticks the map used to run in its render loop
   *  (warmupTicks + cooldownTicks), at d3's default alpha decay — so the
   *  layout comes out the same as before it moved into a worker. */
  ticks: number;
}
