/**
 * Off-main-thread force layout for the big learning-graph maps, plus a
 * one-entry-per-map localStorage cache so a later visit starts finished.
 *
 * Deep import only (`@nexus/core/graphlayout`): tiny, no three.js.
 */
import type { LayoutRequest } from "./types";
export type { LayoutRequest } from "./types";

/** Lays the graph out in a Web Worker; resolves with x,y,z per node in request order. */
export function layoutInWorker(req: LayoutRequest): { result: Promise<Float32Array>; cancel: () => void } {
  const w = new Worker(new URL("./layout.worker.ts", import.meta.url), { type: "module" });
  const result = new Promise<Float32Array>((resolve, reject) => {
    w.onmessage = (e: MessageEvent<Float32Array>) => { resolve(e.data); w.terminate(); };
    w.onerror = (e) => { reject(e); w.terminate(); };
  });
  w.postMessage(req);
  return { result, cancel: () => w.terminate() };
}

/** FNV-1a — a short, stable key for "this exact graph". */
export function graphKey(ids: readonly string[], linkCount: number, extra = ""): string {
  let h = 0x811c9dc5;
  const s = ids.join("|");
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return `${(h >>> 0).toString(36)}:${ids.length}:${linkCount}${extra ? `:${extra}` : ""}`;
}

/** One cached layout per map (`slot`); a different key (the graph changed) misses. */
export function readLayout(slot: string, key: string, n: number): Float32Array | null {
  try {
    const raw = localStorage.getItem(`graphlayout:${slot}`);
    if (!raw) return null;
    const v = JSON.parse(raw) as { key: string; pos: number[] };
    return v.key === key && v.pos.length === 3 * n ? Float32Array.from(v.pos) : null;
  } catch { return null; }
}

export function writeLayout(slot: string, key: string, pos: Float32Array): void {
  try {
    localStorage.setItem(`graphlayout:${slot}`,
      JSON.stringify({ key, pos: Array.from(pos, (v) => Math.round(v * 10) / 10) }));
  } catch { /* quota — the next visit just lays it out again */ }
}
