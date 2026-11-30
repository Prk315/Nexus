// Learn mode — the Learn & Retain observatory (3D learning graph).
//
// The component itself lives in packages/nexus-core/src/learngraph/ since
// 2026-11-30, so NexusLocal's Review page renders the SAME graph rather than a
// drifting copy. This wrapper only supplies Vault's authenticated client;
// `App.tsx` lazy-loads it from this path exactly as before.
import { LearnObservatory } from "@nexus/core/learngraph";
import { supabase } from "../lib/supabase";

export interface LearnModeProps {
  /** True while appMode === "learn". Drives the map's pause/resume and gates
   *  the Escape keybinding so it can't fire while the user is back in Vault. */
  active: boolean;
}

export function LearnMode({ active }: LearnModeProps) {
  // HUD starts open as it always has; the toggle's choice sticks per device.
  return <LearnObservatory client={supabase} active={active} hudStorageKey="vault-learn-hud-open" />;
}
