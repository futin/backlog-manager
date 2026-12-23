import type { UsageHold } from '../../../shared/types';

/**
 * One answer from two: the later `until` wins, because work may start again only when BOTH sources have let go. A tie keeps the first.
 *
 * In a file of its own because `WatchdogStateService` needs it: `usage-hold.util.ts` reads `orchHome()` from `orchestrator.service.ts`, whose constructor takes
 * that very service, and an import cycle through a decorated class leaves Nest an undefined constructor parameter.
 */
export function combineHolds(a: UsageHold | null, b: UsageHold | null): UsageHold | null {
  if (a === null) return b;
  if (b === null) return a;
  return Date.parse(b.until) > Date.parse(a.until) ? b : a;
}
