import { isAbsolute } from 'node:path';
import { Body, Controller, Get, HttpCode, HttpException, Post, Query, UseGuards } from '@nestjs/common';

import type { DashboardsView, HomeAccounts, HomeUsageReading, MachinesStatus, ProjectOffers } from '../../../../shared/types';
import { SameOriginPostGuard } from '../../origin.guard';
import { isAccountId } from '../../settings/home-account.util';
import { DashboardsService } from './dashboards.service';
import { HomeAccountsService } from './home-accounts.service';
import { MachinesService } from './machines.service';
import { OffersService } from './offers.service';
import { UsageHoldService } from './usage-hold.service';

/**
 * The machine list's settings routes (spec 2026-10-22-multi-dashboard-design.md, "Settings"; the page that calls them is
 * 2026-10-23-dashboards-settings-page-design.md's Settings › Dashboards). `GET /api/dashboards` is read-only and unguarded like every
 * other GET; the five POSTs sit behind `SameOriginPostGuard` because what they edit decides which machine a launch may be sent to — an entry's URL is where this
 * server will later POST a prompt that starts a Claude Code session, which a cross-origin page must never be able to point somewhere. Each answers the FRESH
 * `DashboardsView`, so the card draws the server's value rather than an optimistic one.
 *
 * The view carries each entry's URLs and never a token (`DashboardsService.view`). Body validation lives in the service next to the file rules it shares with
 * the reader; this controller owns nothing of it — a malformed request is a 400 and an unknown entry a 404 (both thrown by the service), a store that is
 * unavailable a 503 and a save that lost its race twice a 409 (both from the global filters).
 */
@Controller('api/dashboards')
export class DashboardsController {
  constructor(
    private readonly dashboards: DashboardsService,
    private readonly offersService: OffersService,
    private readonly machinesService: MachinesService,
    private readonly usageHold: UsageHoldService,
    private readonly homeAccounts: HomeAccountsService
  ) {}

  @Get()
  list(): Promise<DashboardsView> {
    return this.dashboards.view();
  }

  /**
   * Which machines `project` can run on, and the suggestion (multi-dashboard task 4, `OffersService`). Read-only and unguarded like every GET; always a 200
   * once the query is well formed, because a machine that cannot be reached is an answer (not offered, with its reason), never an error (an unavailable store
   * is still a 503). The path is the project's registry path, compared raw like every membership check here — an unregistered path is simply a project no
   * remote can know.
   */
  @Get('offers')
  offers(@Query('project') project: unknown): Promise<ProjectOffers> {
    if (typeof project !== 'string' || !isAbsolute(project)) throw new HttpException({ error: 'project must be an absolute path' }, 400);
    return this.offersService.offers(project);
  }

  /**
   * Every machine's health and usage, for the Settings › Dashboards page (`MachinesService`). Read-only and unguarded like every GET, and an unreachable
   * machine is an answer (`reachable: false` with its error), never an error, while an unavailable store is a 503. A distinct path segment, so it cannot
   * collide with `@Get()` or `offers`.
   */
  @Get('machines')
  machines(): Promise<MachinesStatus> {
    return this.machinesService.read(Date.now());
  }

  /**
   * The home dashboard's Claude accounts, for the Home sheet's select (`HomeAccountsService`). Read-only and unguarded like every GET, and always a 200: a
   * dashboard that is off, down or too old for the route is `accounts: null`, which the sheet draws as its text field.
   */
  @Get('accounts')
  accounts(): Promise<HomeAccounts> {
    return this.homeAccounts.list();
  }

  /**
   * The HOME dashboard's five-hour usage reading, for `tick.mjs decide`'s usage cap (`UsageHoldService.homeFiveHour`). Read-only and unguarded like `machines`,
   * and always a 200: no trustworthy reading is `{ usage: null }`. The body is wrapped because Nest sends a bare `null` as an empty body, which a client cannot
   * tell from a failed request.
   *
   * `?account=<id>` asks about one Claude account, the one the calling tick runs on; without it the answer is the dashboard's default, never this board's pick.
   * A value that is no account id — malformed, empty, or the parameter repeated — is no reading rather than the default's: a caller that named an account must
   * not be told another one's figure.
   */
  @Get('usage')
  async usage(@Query('account') account?: unknown): Promise<{ usage: HomeUsageReading | null }> {
    if (account === undefined) return { usage: await this.usageHold.homeFiveHour(Date.now()) };
    return { usage: isAccountId(account) ? await this.usageHold.homeFiveHour(Date.now(), account) : null };
  }

  @UseGuards(SameOriginPostGuard)
  @Post('entries')
  @HttpCode(200)
  upsert(@Body() body: unknown): Promise<DashboardsView> {
    return this.dashboards.upsertEntry(body);
  }

  @UseGuards(SameOriginPostGuard)
  @Post('entries/delete')
  @HttpCode(200)
  remove(@Body() body: unknown): Promise<DashboardsView> {
    return this.dashboards.deleteEntry(body);
  }

  @UseGuards(SameOriginPostGuard)
  @Post('entries/enabled')
  @HttpCode(200)
  enable(@Body() body: unknown): Promise<DashboardsView> {
    return this.dashboards.setEntryEnabled(body);
  }

  @UseGuards(SameOriginPostGuard)
  @Post('home')
  @HttpCode(200)
  home(@Body() body: unknown): Promise<DashboardsView> {
    return this.dashboards.setHome(body);
  }

  @UseGuards(SameOriginPostGuard)
  @Post('settings')
  @HttpCode(200)
  settings(@Body() body: unknown): Promise<DashboardsView> {
    return this.dashboards.setSettings(body);
  }
}
