import defaults from '../tuning.json';
import type { Tuning } from '../sim';

/**
 * The live tuning object. The sim holds a reference to this same object, so
 * mutating it (debug panel sliders, HMR) takes effect on the next tick.
 */
export const tuning: Tuning = structuredClone(defaults);

type Listener = () => void;
const listeners: Listener[] = [];
export function onTuningReloaded(fn: Listener): void {
  listeners.push(fn);
}

/** Deep-copy numeric leaves from `src` into `dst`, keeping object identity. */
export function assignTuning(dst: Record<string, unknown>, src: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(src)) {
    const cur = dst[k];
    if (v && typeof v === 'object' && cur && typeof cur === 'object') {
      assignTuning(cur as Record<string, unknown>, v as Record<string, unknown>);
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      dst[k] = v;
    }
  }
}

if (import.meta.hot) {
  // Editing src/tuning.json (by hand or via the panel's Save) hot-swaps values
  // without reloading the page or resetting the scene.
  import.meta.hot.accept('../tuning.json', (mod) => {
    const next = (mod as { default?: Tuning } | undefined)?.default;
    if (!next) return;
    assignTuning(tuning as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>);
    for (const fn of listeners) fn();
    console.info('[tuning] hot-reloaded tuning.json');
  });
}
