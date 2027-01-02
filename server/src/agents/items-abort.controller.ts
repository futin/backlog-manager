import { Body, Controller, Post, UseGuards } from '@nestjs/common';

import { ItemsAbortService } from './items-abort.service';
import { SameOriginPostGuard } from '../origin.guard';
import { optional, required } from '../items/write-gate.util';
import type { ItemAbortRequest, ItemAbortResult, Unchecked } from '../../../shared/types';

/**
 * items-abort.controller.ts — the ninth item write route, `POST /api/items/abort` (#225), and the only one outside `items-write.controller.ts`: it calls the
 * dashboard, and `ItemsModule` never does (see `ItemsAbortService` for the why and for the two cases). Guarded exactly like the other eight, and listed
 * with them in `test/agents/agents-origin-guard.test.ts`.
 *
 * The body is `ItemAbortRequest`'s three fields, read through `Unchecked` so a rename there breaks this read at compile time (#824), and rebuilt by name — never
 * spread — so nothing a caller sends can reach the release's `authority`. A blank `ifSession` is a 400 and not "absent": dropped, it would skip the very check
 * its caller asked for.
 */
@Controller('api/items')
@UseGuards(SameOriginPostGuard)
export class ItemsAbortController {
  constructor(private readonly abortService: ItemsAbortService) {}

  @Post('abort')
  async abort(@Body() body: Unchecked<ItemAbortRequest> | undefined): Promise<ItemAbortResult> {
    const raw: Unchecked<ItemAbortRequest> = body ?? {};
    const project = required(raw.project, 'project');
    const id = required(raw.id, 'id');
    const ifSession = optional(raw.ifSession, 'ifSession');
    return this.abortService.abort(project, id, ifSession);
  }
}
