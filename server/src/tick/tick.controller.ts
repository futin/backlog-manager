import { Body, Controller, Get, HttpCode, HttpException, Post, UseGuards } from '@nestjs/common';
import { isAbsolute } from 'node:path';

import { SameOriginPostGuard } from '../origin.guard';
import { TickFileUnreadable } from './tick-breaker.util';
import { TickService, type TickConfigPatch } from './tick.service';
import { TICK_USAGE_LIMITS } from '../../../shared/types';
import type { TicksPayload } from '../../../shared/types';

/**
 * The tick breaker's three routes (spec `2026-10-22-tick-breaker-design.md`, "Server"). `GET /api/ticks` is read-only and unguarded like every other GET;
 * both POSTs sit behind `SameOriginPostGuard` for the reason `watchdog/config` gives — they change what an unattended tick will do next, which a cross-origin
 * page must not reach. Each answers the FRESH `GET` payload, so the board draws the server's value rather than an optimistic one.
 *
 * Every body check lives here and not in `writeTickFile`, which clamps but does not validate: `config` takes any non-empty subset of `haltAfter`,
 * `maxPlans`, `maxPrs` (#378), the boolean `lowRiskAutoMerge` and `maxUsage` (an integer 1-100 or null), and a present number that is not an integer, or a present flag that is not a
 * boolean, is a 400 naming it BEFORE any clamping (the file reader's "non-integer reads as the default" is a rule for a hand-edited file, not an
 * excuse to accept `"7"` from a client); a body carrying none of the five is a 400 `nothing to set`, and an unknown key beside a known one is
 * ignored. `project` must be a string holding an absolute path before it is ever looked up. Status order: a malformed request is
 * a 400, an unknown project a 404, an unreadable `tick.json` a 409 naming the file.
 */

/** The keys `POST /api/ticks/config` sets, in the order a 400 checks them. */
const CONFIG_KEYS = ['haltAfter', 'maxPlans', 'maxPrs'] as const;
/** The one boolean key: a literal `true`/`false` or a 400 — never truthiness, so `"true"` and `1` are refused rather than stored. */
const FLAG_KEY = 'lowRiskAutoMerge' as const;
/** The usage cap: an integer 1-100 or `null` (off), else a 400 — checked strictly here, never clamped, like the three integers. */
const USAGE_KEY = 'maxUsage' as const;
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
    for (const key of CONFIG_KEYS) {
      if (!Object.hasOwn(body, key)) continue;
      const v = (body as Record<string, unknown>)[key];
      if (typeof v !== 'number' || !Number.isInteger(v)) throw new HttpException({ error: `${key} must be an integer` }, 400);
      patch[key] = v;
    }
    if (Object.hasOwn(body, FLAG_KEY)) {
      const v = (body as Record<string, unknown>)[FLAG_KEY];
      if (typeof v !== 'boolean') throw new HttpException({ error: `${FLAG_KEY} must be a boolean` }, 400);
      patch[FLAG_KEY] = v;
    }
    if (Object.hasOwn(body, USAGE_KEY)) {
      const v = (body as Record<string, unknown>)[USAGE_KEY];
      const ok = v === null || (typeof v === 'number' && Number.isInteger(v) && v >= TICK_USAGE_LIMITS.min && v <= TICK_USAGE_LIMITS.max);
      if (!ok) throw new HttpException({ error: `${USAGE_KEY} must be an integer ${TICK_USAGE_LIMITS.min}–${TICK_USAGE_LIMITS.max} or null` }, 400);
      patch[USAGE_KEY] = v as number | null;
    }
    if (Object.keys(patch).length === 0) throw new HttpException({ error: 'nothing to set' }, 400);
    return this.guarded(() => this.ticks.setConfig(patch));
  }

  @UseGuards(SameOriginPostGuard)
  @Post('reset')
  @HttpCode(200)
  reset(@Body() body: unknown): TicksPayload {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpException({ error: 'bad body' }, 400);
    const { project } = body as { project?: unknown };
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
