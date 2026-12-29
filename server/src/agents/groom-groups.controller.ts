import { Body, Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';

import { SameOriginPostGuard } from '../origin.guard';
import { GroomGroupsService } from './groom-groups.service';
import type { AgentDispatchResult, GroomFinishResult, GroomGroupRequest, GroomGroupsPayload, GroomStopResult } from '../../../shared/types';

/** The groom group routes, their own controller for `PrResolveController`'s reason. Every POST starts, stops or forgets one, so each carries the origin guard. */
@Controller('api/agents')
export class GroomGroupsController {
  constructor(private readonly groups: GroomGroupsService) {}

  @UseGuards(SameOriginPostGuard)
  @Post('dispatch-groom')
  @HttpCode(201)
  dispatch(@Body() body: unknown): Promise<AgentDispatchResult> {
    return this.groups.dispatch(body);
  }

  /** Polled by the board, and always a 200: a group whose items or dashboard cannot be read is answered as it was last known. */
  @Get('groom-groups')
  list(): Promise<GroomGroupsPayload> {
    return this.groups.list();
  }

  @UseGuards(SameOriginPostGuard)
  @Post('groom-stop')
  @HttpCode(200)
  stop(@Body() body: unknown): Promise<GroomStopResult> {
    return this.groups.stop(body);
  }

  @UseGuards(SameOriginPostGuard)
  @Post('groom-dismiss')
  @HttpCode(200)
  dismiss(@Body() body: unknown): GroomGroupRequest {
    return this.groups.dismiss(body);
  }

  @UseGuards(SameOriginPostGuard)
  @Post('groom-finish')
  @HttpCode(200)
  finish(@Body() body: unknown): Promise<GroomFinishResult> {
    return this.groups.finish(body);
  }
}
