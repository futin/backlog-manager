import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';

import { SameOriginPostGuard } from '../origin.guard';
import { GroomGroupsService } from './groom-groups.service';
import type { AgentDispatchResult } from '../../../shared/types';

/** The groom group routes, their own controller for `PrResolveController`'s reason. The POST starts a session, so it carries the origin guard. */
@Controller('api/agents')
export class GroomGroupsController {
  constructor(private readonly groups: GroomGroupsService) {}

  @UseGuards(SameOriginPostGuard)
  @Post('dispatch-groom')
  @HttpCode(201)
  dispatch(@Body() body: unknown): Promise<AgentDispatchResult> {
    return this.groups.dispatch(body);
  }
}
