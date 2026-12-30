import { Body, Controller, Get, HttpCode, HttpException, Post, UseGuards } from '@nestjs/common';
import { isAbsolute } from 'node:path';

import { SameOriginPostGuard } from '../origin.guard';
import { TickFileUnreadable } from './tick-breaker.util';
import { TickService } from './tick.service';
import { POINTS, TICK_CONFIG_KEYS, TICK_USAGE_LIMITS, isPoints } from '../../../shared/types';
import type { TickConfigKey, TickConfigPatch, TickResetRequest, TicksPayload, Unchecked } from '../../../shared/types';

/**
 * The tick breaker's three routes (spec `2026-10-22-tick-breaker-design.md`, "Server"). `GET /api/ticks` is read-only and unguarded like every other GET;
 * both POSTs sit behind `SameOriginPostGuard` for the reason `watchdog/config` gives — they change what an unattended tick will do next, which a cross-origin
 * page must not reach. Each answers the FRESH `GET` payload, so the board draws the server's value rather than an optimistic one.
 *
 * Every body check lives here and not in `writeTickFile`, which clamps but does not validate: `config` takes any non-empty subset of `haltAfter`, `maxPlans`,
 * `maxPrs` (#378), the boolean `lowRiskAutoMerge`, `maxUsage` (an integer 1-100 or null) and `maxPoints` (a score or null), and a present number that is not an integer, or a present flag
 * that is not a boolean, is a 400 naming it BEFORE any clamping (the file reader's "non-integer reads as the default" is a rule for a hand-edited file, not an
 * excuse to accept `"7"` from a client); a body carrying none of the six is a 400 `nothing to set`, and an unknown key beside a known one is ignored.
 * The six keys are `TICK_CONFIG_KEYS` (`shared/types.ts`, #778), the one list the client's `TickConfigPatch` is built from too, and `KIND` below says how
 * each is checked — a `Record` over the key type, so a key added to the shared list is a compile error here until it is given a check.
 * `project` must be a string holding an absolute path before it is ever looked up. Status order: a malformed request is a 400, an unknown project a 404, an
 * unreadable `tick.json` a 409 naming the file.
 */

/**
 * How each settable key is checked, walked in `TICK_CONFIG_KEYS` order so the first bad key a body carries is the one its 400 names:
 * - `integer` — a number that is an integer, else `<key> must be an integer` (clamping into range is `writeTickFile`'s, after this);
 * - `flag` — a literal `true`/`false`, else `<key> must be a boolean` — never truthiness, so `"true"` and `1` are refused rather than stored;
 * - `usage` — an integer 1-100 or `null` (off), else a 400 naming the range — checked strictly here and never clamped, unlike the three integers: a cap
 *   bent to 100 would hold only at a full window, not at the figure the person typed;
 * - `points` — one of `POINTS` or `null` (no limit), else a 400 listing them — the file reader rounds a hand-edited `4` down, a request is told instead.
 */
const KIND: Record<TickConfigKey, 'integer' | 'flag' | 'usage' | 'points'> = {
  haltAfter: 'integer',
  maxPlans: 'integer',
  maxPrs: 'integer',
  lowRiskAutoMerge: 'flag',
  maxUsage: 'usage',
  maxPoints: 'points',
};

@Controller('api/ticks')
export class TickController {
  constructor(private readonly ticks: TickService) {}

  @Get()
  list(): TicksPayload {
    return this.ticks.payload();
  }

  @UseGuards(SameOriginPostGuard)
  @Post('config')
  @HttpCode(200)
  config(@Body() body: unknown): TicksPayload {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpException({ error: 'bad body' }, 400);
    const patch: TickConfigPatch = {};
    for (const key of TICK_CONFIG_KEYS) {
      if (!Object.hasOwn(body, key)) continue;
      const v = (body as Unchecked<TickConfigPatch>)[key];
      switch (KIND[key]) {
        case 'integer':
          if (typeof v !== 'number' || !Number.isInteger(v)) throw new HttpException({ error: `${key} must be an integer` }, 400);
          break;
        case 'flag':
          if (typeof v !== 'boolean') throw new HttpException({ error: `${key} must be a boolean` }, 400);
          break;
        case 'usage': {
          const ok = v === null || (typeof v === 'number' && Number.isInteger(v) && v >= TICK_USAGE_LIMITS.min && v <= TICK_USAGE_LIMITS.max);
          if (!ok) throw new HttpException({ error: `${key} must be an integer ${TICK_USAGE_LIMITS.min}–${TICK_USAGE_LIMITS.max} or null` }, 400);
          break;
        }
        case 'points':
          if (v !== null && !isPoints(v)) throw new HttpException({ error: `${key} must be one of ${POINTS.join(', ')} or null` }, 400);
          break;
      }
      // Each branch above proved `v` is the type `TickConfig[key]` holds; TypeScript cannot carry that proof across a `switch` on a lookup, so the one cast
      // is here rather than one per branch.
      (patch as Record<TickConfigKey, unknown>)[key] = v;
    }
    if (Object.keys(patch).length === 0) throw new HttpException({ error: 'nothing to set' }, 400);
    return this.guarded(() => this.ticks.setConfig(patch));
  }

  @UseGuards(SameOriginPostGuard)
  @Post('reset')
  @HttpCode(200)
  reset(@Body() body: unknown): TicksPayload {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpException({ error: 'bad body' }, 400);
    const { project } = body as Unchecked<TickResetRequest>;
    if (typeof project !== 'string' || !isAbsolute(project)) throw new HttpException({ error: 'project must be an absolute path' }, 400);
    if (!this.ticks.knows(project)) throw new HttpException({ error: 'no tick history for that project' }, 404);
    return this.guarded(() => this.ticks.reset(project));
  }

  /** `TickFileUnreadable` is a state of the file a person has to repair by hand: 409, naming it. Anything else (a failed write) stays the 500 it is. */
  private guarded(run: () => TicksPayload): TicksPayload {
    try {
      return run();
    } catch (e) {
      if (e instanceof TickFileUnreadable) throw new HttpException({ error: e.message }, 409);
      throw e;
    }
  }
}
