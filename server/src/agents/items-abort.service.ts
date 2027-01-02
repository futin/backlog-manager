import { HttpException, Injectable } from '@nestjs/common';

import { ItemsService } from '../items/items.service';
import { DispatchRecordsService } from '../items/dispatch-records.service';
import { answer } from '../items/write-answer.util';
import { writable } from '../items/write-gate.util';
import { isLive } from '../tracker/claim';
import { TrackerPollerService } from '../tracker/poller.service';
import { readAgentsConfig, type AgentsConfig } from './config.util';
import { dashboardSessionStatus, staleClaimProbe } from './dashboard-sessions.util';
import { stopDashboardSession } from './session-stop.util';
import { HOME_ID } from './dashboards/dashboards-file.util';
import { DashboardsService, type Machine } from './dashboards/dashboards.service';
import type { ItemAbortResult } from '../../../shared/types';

/**
 * items-abort.service.ts — `POST /api/items/abort` (#225): the board's way to let go of a tracker claim whose session was stopped, or died, without
 * running its own closing `stop` — and, since #227, of one whose heartbeat has gone stale.
 *
 * ## Why this is in `agents/`, when the route is under `/api/items`
 *
 * Because it calls the dashboard, and `agents/`, `tracker/`, `jira/` and `gitlab/` are this server's only outbound-calling modules (and the dashboard is
 * `agents/`'s alone). `ItemsModule` knows nothing about the dashboard and must not start to. The release itself still goes through the `ItemWriter` seam like
 * every other item write — `writable` (`items/write-gate.util.ts`) and `answer` (`items/write-answer.util.ts`) are the same two functions the item write routes
 * gate and map with, imported rather than copied — so "what can write to an issue" is still answered by reading `github.source.ts`.
 *
 * ## The two cases, and why each proof is the one it is
 *
 * The holder is the claim `readClaim` answers. No unreleased claim, or one a RUN holds, live or stale, is refused before the dashboard is asked anything: a
 * run owns its items for the whole item, and a stale run claim is a crashed run, which the watchdog and `--resume` own.
 *
 * Nor is a holder the caller did not mean (#1142). The request names the session its confirm was about (`ifSession`), and the claim may have moved since that
 * confirm was drawn, so a different holder is refused here too, live or stale: nobody agreed to stop that one.
 *
 * - **Case A — this server dispatched the holding session.** The board started it, so the board may stop it: ask the dashboard to stop the session, then
 *   release. A 200 (`stopped` or `stopping`) proceeds, and so does a 404 that says `no live session` — the process is already gone, which for a
 *   board-dispatched `claude -p` also means "between turns". Any other answer, including the dashboard's OTHER 404 (`remote answers disabled`, which says
 *   nothing about the session), or no answer at all, is a 502 and no release: the session may still be running, and releasing under a running session is
 *   the double-work this protocol exists to prevent.
 * - **Case B — no record** (a session started at a terminal, or before this server's last restart). Nothing here can stop it, so the release needs proof it
 *   is not running: the claim's `host` equals this server's `BM_MACHINE_NAME` (both non-empty — absence never matches, the `sameHost` rule), and the
 *   dashboard's row for the holder (`refuseUnlessNotRunning`) reads neither `working` nor `question`. A session the dashboard does not know is refused too: not
 *   found is not the same as not running. What this cannot see is a board-dispatched `claude -p` between turns on a record this server lost — it reads `idle`
 *   like a finished session — which is why the client's confirm for this case says so.
 *
 * ## Which machine (multi-dashboard task 7)
 *
 * The card may have been dispatched to a REMOTE dashboard, whose session this machine's dashboard has never heard of — so the stop has to go to the dashboard
 * the session runs on, before the claim is released. The ladder, in order:
 *
 * 1. **A dispatch record** names its machine (`DispatchRecord.machine`): stop on it. A name the machine file no longer holds is a 409 and the claim stays —
 *    the session may still be running on a machine this server can no longer reach, and guessing "home" would answer "no live session" for a process that is
 *    alive. A record stays this case A on any machine: the board started the session, so the board may stop it, wherever it runs.
 * 2. **No record** and the claim's `host` is a configured remote's `host` (exact match): that remote's dashboard is where the session is, so the stop goes
 *    there, and a 200 releases. A `no live session` does not (#862): this server may have restarted and lost the record, but the session may as well have been
 *    started at that machine's terminal, which its dashboard cannot signal and answers the same 404 for while it works. So that dashboard is asked case B's
 *    question about the session's row, and a session it reports `working` or `question`, or does not know, is a 409. A failed stop or an unreadable row is a
 *    502; the claim is untouched either way, and once its heartbeat goes stale the branch below lets it go. Review Focus 4.
 *
 *    **Several dashboards carry that `host`** (two on one computer, #877): the claim cannot say which one runs the session, and one dashboard's `no live
 *    session` says nothing about the other's process. So every one of them is asked to stop it, and one that did releases. When none did, each has to show
 *    that the session is not running, by the same question; one that cannot be reached, or does not know the session, keeps the claim, which goes stale
 *    fifteen minutes after its last heartbeat and is let go then. Home is one of them when that `host` is this server's own `BM_MACHINE_NAME`: a dashboard at
 *    another port of this computer is a remote here (`isThisMachine`) and runs under the same name, so its 404 must not speak for a session of Home's.
 * 3. **Otherwise** case B exactly as before: the `BM_MACHINE_NAME` and host-equality refusals, then the home dashboard's row for it. A host that matches no
 *    machine at all keeps today's `held on <host>, not this one` refusal.
 *
 * The remote's `cfg` carries its own URL and token, and its stop keeps `STOP_TIMEOUT_MS` and its 502s — one stop function and one session-row check, each
 * taking the `cfg` to ask.
 *
 * The release is `reason: 'aborted'`, `by: 'board'`, and carries `authority: 'board'` — the release rule's fifth clause, which no HTTP body can set.
 *
 * ## A stale claim (#227)
 *
 * Before #227 a claim past its heartbeat window was refused here as `not claimed`, on the reasoning that the protocol retires it at the next `start`. But
 * the board went on showing it as held, and the item modal offered no way to let go of it — so an item nobody was on read as worked, on every machine,
 * until somebody happened to dispatch it. A stale claim is forfeit by protocol: any `start`, anywhere, retires it with no confirm. The board releasing it
 * behind a confirm naming the heartbeat age and host adds no authority the protocol does not already grant.
 *
 * - **Dispatched by this server** — case A, unchanged: a `claude -p` waiting on a reply sends no heartbeat, so its age says nothing, and the stop is what
 *   makes the release safe.
 * - **Anything else** — `staleClaimProbe`, which refuses only when the claim was taken on this machine and the dashboard positively reports the holder
 *   `working` or `question`. Every unknown proceeds, including agents off, which is why this branch runs before the agents-off 409 below. Released as
 *   `reason: 'stale'`, `by: 'board'`, the word `claim`'s own retire loop writes, and with no `authority`: `release` refuses only a LIVE claim held by
 *   somebody else, so it needs none.
 */
@Injectable()
export class ItemsAbortService {
  constructor(
    private readonly items: ItemsService,
    private readonly dispatches: DispatchRecordsService,
    /** For `syncOffBlock` alone (#17) — see the first check in `abort`. */
    private readonly poller: TrackerPollerService,
    /** Which machine's dashboard a stop is sent to (multi-dashboard task 7) — see "Which machine" above. Reads the stored machine list per call, nothing cached; with the store down it reads as home alone (Stop and release proceed). */
    private readonly dashboards: DashboardsService
  ) {}

  async abort(project: string, id: string, ifSession?: string): Promise<ItemAbortResult> {
    const w = writable(this.items.writerFor(project));
    // Sync off refuses the release (`GithubSource.writeChain`), so it must refuse here, FIRST: this route's other half is a dashboard stop, and a stop
    // followed by a refused release is a killed session with its claim still live and an error on the screen (#17, final review M2).
    const syncOff = await this.poller.syncOffBlock(project);
    if (syncOff !== null) throw new HttpException({ error: syncOff }, 409);
    const claim = answer(await w.writer.readClaim(w.project, w.marker, id));
    if (claim === null || claim.record.released !== undefined) {
      throw new HttpException({ error: `${id} is not claimed` }, 409);
    }
    const holder = claim.record;
    if (holder.run !== undefined) {
      throw new HttpException({ error: `${id} is held by orchestrator run ${holder.run.runId} — stop the run, not the item` }, 409);
    }
    if (ifSession !== undefined && holder.session !== ifSession) {
      const [now, meant] = [holder.session, ifSession].map((s) => s.slice(0, 8));
      throw new HttpException({ error: `${id} is now held by session ${now}, not ${meant} — look again before releasing it` }, 409);
    }

    if (!isLive(holder, Date.now()) && this.dispatches.get(holder.session) === null) {
      const refusal = await staleClaimProbe(holder);
      if (refusal !== null) throw new HttpException({ error: refusal }, 409);
      answer(await w.writer.release(w.project, w.marker, { project, id, commentId: claim.commentId, session: 'board', reason: 'stale' }));
      return { id, released: true, stopped: false };
    }

    const cfg = readAgentsConfig();
    if (!cfg.enabled) {
      throw new HttpException({ error: 'agents are off on this machine, so nothing here can stop the holding session or show it is not running' }, 409);
    }

    let stopped = false;
    const record = this.dispatches.get(holder.session);
    let targets: Machine[];
    if (record !== null) {
      const target = await this.dashboards.machine(record.machine, process.env, { homeAloneWhileDown: true });
      if (target === null) {
        throw new HttpException({ error: `${id} was dispatched to ${record.machine}, which is no longer configured` }, 409);
      }
      targets = [target];
    } else {
      targets = await this.dashboards.byHost(holder.host, process.env, { homeAloneWhileDown: true });
      // A remote under this server's own name is another dashboard on this computer, so the session may just as well be Home's. With no such remote, Home
      // alone is the last branch below, which stops nothing: case B.
      if (targets.length > 0 && holder.host === (process.env.BM_MACHINE_NAME ?? '').trim()) {
        const home = await this.dashboards.machine(HOME_ID, process.env, { homeAloneWhileDown: true });
        if (home !== null) targets = [home, ...targets];
      }
    }
    if (targets.length === 1) {
      stopped = await stopDashboardSession(targets[0].cfg, holder.session, 'the claim is untouched');
      // `no live session` is about a process of ours only when a record says we started it; without one it can mean "never one of mine" (#862).
      if (!stopped && record === null) await this.refuseUnlessNotRunning(targets[0].cfg, holder.session, targets[0].label);
    } else if (targets.length > 1) {
      stopped = await this.stopOnEach(targets, holder.session);
    } else {
      const machine = (process.env.BM_MACHINE_NAME ?? '').trim();
      if (machine === '') {
        throw new HttpException({ error: `this server has no BM_MACHINE_NAME, so it cannot tell a claim taken on this machine from one taken elsewhere` }, 409);
      }
      if (typeof holder.host !== 'string' || holder.host.length === 0 || holder.host !== machine) {
        throw new HttpException({ error: `${id} is held on ${holder.host ?? 'a machine the claim did not record'}, not this one (${machine})` }, 409);
      }
      await this.refuseUnlessNotRunning(cfg, holder.session, null);
    }

    answer(await w.writer.release(w.project, w.marker, { project, id, commentId: claim.commentId, session: 'board', reason: 'aborted', authority: 'board' }));
    // Forgotten only now: a release GitHub refused leaves the claim live, and the retry must still find the session was ours.
    this.dispatches.forget(holder.session);
    return { id, released: true, stopped };
  }

  /**
   * Point 2's second half: the session is on one of `machines` and nobody can say which. `true` when one of them stopped it; `false` when none did and every
   * one of them showed it is not running; otherwise throws, and the claim stays. `allSettled`, because a dashboard that is down must not hide the answer of
   * the one that did stop the session — a session runs in one place, so that answer settles it.
   */
  private async stopOnEach(machines: Machine[], session: string): Promise<boolean> {
    const stops = await Promise.allSettled(machines.map((m) => stopDashboardSession(m.cfg, session, 'the claim is untouched')));
    if (stops.some((s) => s.status === 'fulfilled' && s.value)) return true;
    const failed = stops.find((s) => s.status === 'rejected');
    if (failed !== undefined) throw failed.reason;
    for (const m of machines) await this.refuseUnlessNotRunning(m.cfg, session, m.label);
    return false;
  }

  /**
   * The proof for a session no dispatch record names: the dashboard at `cfg` must know it, as neither `working` nor `question`. A 409 otherwise, and a 502 when
   * its row cannot be read. `remote` is the label of the machine asked, for the sentences, and `null` when only home was ever in question.
   */
  private async refuseUnlessNotRunning(cfg: AgentsConfig, session: string, remote: string | null): Promise<void> {
    const status = await dashboardSessionStatus(cfg, session);
    if (status === null) {
      const dashboard = remote === null ? 'the dashboard' : `the dashboard on ${remote}`;
      throw new HttpException({ error: `${dashboard} does not know session ${session}, so nothing shows it is not running` }, 409);
    }
    if (status === 'working' || status === 'question') {
      const what = remote === null ? `${status} — stop it` : `${status} on ${remote} — stop it there`;
      throw new HttpException({ error: `session ${session} is ${what} before releasing its claim` }, 409);
    }
  }
}
