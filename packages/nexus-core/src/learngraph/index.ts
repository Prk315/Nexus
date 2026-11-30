/**
 * The Learn & Retain observatory — the 3D learning graph Vault shows in Learn
 * mode, shared so other apps render the SAME graph rather than a copy.
 *
 * Import via the deep alias `@nexus/core/learngraph`, never the `@nexus/core`
 * barrel: this pulls in three.js + react-force-graph-3d, which every other
 * consumer of the barrel must not pay for. Lazy-load the importing page.
 */
export { LearnObservatory } from "./LearnObservatory";
export type { LearnObservatoryProps } from "./LearnObservatory";
export { loadLearnGraph, LEARN_USER_ID } from "./data";
export type { LearnGraph, LearnGraphClient, LearnNode, LearnLink, LearnCourse } from "./data";
