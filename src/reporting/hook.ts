/**
 * Tiny, dependency-free bridge so the pipeline can say "something changed" without importing the reporter. A no-op unless
 * a reporter registered itself (see index.ts), so the factory behaves exactly as before when reporting is not configured.
 */
let listener: (() => void) | undefined;

export function setFloorListener(fn: (() => void) | undefined): void {
  listener = fn;
}

/** Called by the orchestrator after every transition and before every stage. Never throws, never waits. */
export function floorNotify(): void {
  try {
    listener?.();
  } catch {
    /* reporting never breaks the factory */
  }
}
