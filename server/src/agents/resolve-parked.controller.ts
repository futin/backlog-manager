import { Body, Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';

import { SameOriginPostGuard } from '../origin.guard';
import { ResolveParkedService } from './resolve-parked.service';
import type { AgentDispatchResult, ResolveParkedPayload } from '../../../shared/types';

/**
 * The Resolve parked routes (#251), their own controller for `PrResolveController`'s reason: a separate seam with its own service and its own live map, and the
 * same `@Controller` prefix gives the paths `docs/subsystems/api.md` names without growing the dispatch controller.
 *
 * The POST starts a session, so it carries the origin guard like every write. Its body names a run and nothing else: which items are still parked, what is wrong
 * with each and what the session is told are all read on this machine. The GET is unguarded like the other list reads and always answers 200.
 */
@Controller('api/agents')
export class ResolveParkedController {
  constructor(private readonly resolves: ResolveParkedService) {}

  @UseGuards(SameOriginPostGuard)
  @Post('dispatch-resolve-parked')
  @HttpCode(201)
  dispatch(@Body() body: unknown): Promise<AgentDispatchResult> {
    return this.resolves.dispatch(body);
  }

  @Get('resolve-parked')
  list(): Promise<ResolveParkedPayload> {
    return this.resolves.list();
  }
}
