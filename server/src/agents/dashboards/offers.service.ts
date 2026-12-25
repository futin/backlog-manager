import { Injectable } from '@nestjs/common';

import { projectDispatchGate } from '../../../../shared/agent';
import type { AgentsStatus, MachineOffer, MachineUsage, PermissionMode, ProjectOffers } from '../../../../shared/types';
import { ItemsService } from '../../items/items.service';
import { isRepo } from '../../tracker/github.client';
import { DashboardStatusService, type StatusBudget } from '../dashboard-status.service';
import { DashboardsService, type Machine } from './dashboards.service';
import { remoteProject } from './remote-board.util';
import { suggest } from './suggest.util';
import { UsageService } from './usage.service';

/** Every read the offers make of a REMOTE machine is a new outbound read, and every new outbound read gets 5 s (global constraints). A remote launch's own
 *  other read (its project map, `AgentsService`) goes out under the same budget, for the same reason. */
export const OFFERS_TIMEOUT_MS = 5_000;
export const REMOTE_BUDGET: StatusBudget = { healthMs: OFFERS_TIMEOUT_MS, managementMs: OFFERS_TIMEOUT_MS };

/** One machine's verdict, and its own permission ceiling when it is offered — read off the status the verdict was made from, so no second request asks. */
type Judged = { reason: string | null; maxPermission: PermissionMode | null };

/** What a remote launch needs of the machine it goes to, or why the machine is not offered. `status` is the reading `path` was judged against. */
export type RemoteJudgement = { path: string; status: AgentsStatus } | { reason: string };

/**
 * Which machines one project can run on (spec 2026-10-22-multi-dashboard-design.md, "Which machines are offered for a project" and "What 'offered' checks on a
 * remote machine"), each with the reason it is not and, when it is, its usage — plus the suggestion among the offered ones. `GET /api/dashboards/offers`
 * answers `offers`; a remote launch calls `judge` for the one machine it goes to, because a picker's answer is minutes old by the time Start is clicked.
 *
 * Two shapes of answer, and the first is the home-only promise (Review Focus 1): a setup whose only candidate is Home — a files project with no second
 * entry of this machine, or any project with nothing but Home configured — gets HOME ALONE — judged by the same gate a launch already applies, suggested as the default when offered, and with no usage fetched at all,
 * because there is nothing to choose between and the account/profile routes are a cost the home-only board never paid. A files project cannot run remotely
 * at all (a remote session writes its items through the remote's own backlog-manager, which only a tracker project has), so it never sees a remote — but it
 * does see a second entry of this machine (its url is Home's), which runs it in the same checkout on another account.
 *
 * Otherwise every configured machine is judged AT ONCE (`Promise.all`): the usage reader and the board read each cost up to 5 s when their peer hangs, and the
 * usage reader does not remember a failed refetch, so judging in sequence would add one hung machine's timeout to every machine after it (Review Focus 2).
 * Within one machine the dashboard and the board are read side by side too, and the reason is chosen afterwards in the fixed order — so with both down the
 * reason is the dashboard's, whichever answered first. Usage is read only for a machine that came out offered: a not-offered card draws no gauge, and a
 * dashboard that is down would only spend another timeout saying so.
 *
 * Nothing here throws for a peer's failure; every failure is a reason string. No token reaches the answer: `MachineOffer` is built field by field from the
 * machine, and a machine's `cfg` (which holds the token) is never spread into it (Review Focus 3).
 */
@Injectable()
export class OffersService {
  constructor(
    private readonly dashboards: DashboardsService,
    private readonly status: DashboardStatusService,
    private readonly usage: UsageService,
    private readonly items: ItemsService
  ) {}

  async offers(project: string, nowMs: number = Date.now()): Promise<ProjectOffers> {
    const { machines, settings } = await this.dashboards.machinesAndSettings();
    const { order, strategy, threshold } = settings;
    const repo = this.repoOf(project);
    // The machines that can run it: every machine for a tracker project; for a files project only this machine's — Home and each entry at Home's own address, which
    // run the project in the same checkout with a different account. A remote is never one: its session writes items through its own board.
    // One switched off in Settings is no runner either, and goes before anything is asked: a single machine that never answers holds the whole sheet for the
    // full timeout, which is what the switch is for.
    const on = machines.filter((m) => !m.off);
    const runners = repo === null ? on.filter((m) => m.home) : on;

    if (runners.length === 1) {
      const home = runners[0];
      const offer = toOffer(home, await this.judgeHome(project, home), null, null);
      // `suggest` with no usage anywhere is exactly the default pick, worded by its one home rather than by a second copy of the sentence here.
      const candidates = [{ machine: home.id, label: home.label, usage: null }];
      const suggestion = offer.offered ? suggest({ candidates, order, strategy, threshold, homeOffered: true }) : null;
      return { project, machines: [offer], suggestion };
    }

    const judged = await Promise.all(
      runners.map(async (m) => {
        // `repo` is non-null whenever a remote is a runner: a files project's runners are all `home`.
        const verdict = m.home ? await this.judgeHome(project, m) : judgedOf(await this.judgeRemote(project, repo as string, m));
        const read = verdict.reason === null ? await this.usage.read(m, nowMs) : { usage: null, ageMs: null };
        return toOffer(m, verdict, read.usage, read.ageMs);
      })
    );
    // `settings().order` is complete (the reader appends every configured machine it lacks), so the fallback rank only guards a machine added between reads.
    const rank = (id: string): number => {
      const i = order.indexOf(id);
      return i === -1 ? order.length : i;
    };
    const ordered = [...judged].sort((a, b) => rank(a.machine) - rank(b.machine));
    const offered = ordered.filter((o) => o.offered);
    const suggestion = suggest({
      candidates: offered.map((o) => ({ machine: o.machine, label: o.label, usage: o.usage })),
      order,
      strategy,
      threshold,
      homeOffered: offered.some((o) => o.home)
    });
    return { project, machines: ordered, suggestion };
  }

  /**
   * One REMOTE machine, judged now: the project's path there and the status it was judged from, or the reason it is not offered — the same ladder, in the same
   * words, as that machine's row in `offers`. For a launch (#877), which needs neither the other machines nor anybody's usage and so asks for neither, and
   * which must not read the status a second time: a launch judged by one reading and clamped by another could go out under a ceiling nobody checked.
   * A project with no GitHub repo has no identity another machine could know it by.
   */
  async judge(project: string, m: Machine): Promise<RemoteJudgement> {
    const repo = this.repoOf(project);
    return repo === null ? { reason: filesBackedReason(m.label, project) } : this.judgeRemote(project, repo, m);
  }

  /** Rungs 1 and 5 — home has no board. Home's dashboard is read with home's own budgets and cache, the same reads `GET /api/agents/status` makes. */
  private async judgeHome(project: string, home: Machine): Promise<Judged> {
    const status = await this.status.statusOf(home.cfg);
    const reason = gateReason(status, home.label, project);
    return { reason, maxPermission: reason === null ? status.spawnMaxPermission : null };
  }

  private async judgeRemote(project: string, repo: string, m: Machine): Promise<RemoteJudgement> {
    // `remoteStatusOf`, not `statusOf`: a remote whose project list cannot be read is unreachable (rung 1), never "does not list" (rung 5) — see there.
    // `BM_AGENTS` off is the whole feature's off switch, remotes included: no egress at all, so the board is not asked either.
    const [status, board] = await Promise.all([
      this.status.remoteStatusOf(m.cfg, REMOTE_BUDGET),
      m.cfg.enabled ? remoteProject(m.bmUrl as string, repo) : Promise.resolve(null)
    ]);
    // Neither can pass the gate, whatever path it is asked about, so the board's answer is not looked at.
    const down = !status.enabled || !status.reachable;
    const there = down ? { path: project } : fromBoard(board, repo, m.label);
    if ('reason' in there) return there;
    const reason = gateReason(status, m.label, there.path);
    return reason === null ? { path: there.path, status } : { reason };
  }

  /**
   * The project's `owner/name`, or `null` when it is not a GitHub tracker project — the marker's `repo`, through the same per-request resolution
   * `ProjectSummary.repo` and every item write read (`ItemsService.sourceOf` / `writerFor`), and only when it is a well-formed repo, as the GitHub adapter
   * requires before it reports one.
   */
  private repoOf(project: string): string | null {
    if (this.items.sourceOf(project) !== 'github') return null;
    const lookup = this.items.writerFor(project);
    if (lookup.kind !== 'writer') return null;
    return isRepo(lookup.marker.repo) ? lookup.marker.repo : null;
  }
}

/** Why a remote cannot run `project` at all — its one home, shared by `judge` and the dispatch route's 400 (multi-dashboard task 5). */
export function filesBackedReason(label: string, project: string): string {
  return `${label} runs tracker projects only — ${project} is files-backed`;
}

/** Rungs 2–4 of the ladder, from a `remoteProject` answer: the first that applies, or the remote path when none does. */
function fromBoard(board: Awaited<ReturnType<typeof remoteProject>>, repo: string, label: string): { path: string } | { reason: string } {
  if (board !== null && 'error' in board) return { reason: `board unreachable — ${board.error}` };
  if (board === null) return { reason: `${repo} is not registered on ${label}` };
  if (board.interval === null || board.interval === 'off') return { reason: `sync is off for ${repo} on ${label}` };
  return { path: board.path };
}

/**
 * Rung 1 and rung 5 — the existing per-dashboard gate (`projectDispatchGate`), against `path` as THAT dashboard knows it. Its unreachable line is reworded
 * to the offers' copy and its project-visibility line names the machine; its other environment lines (agents off, no `CLAUDE_BIN`, remote answers off) are
 * kept word for word, because a reader acts on each of them differently and the gate is their one home.
 */
function gateReason(status: AgentsStatus, label: string, path: string): string | null {
  if (status.enabled && !status.reachable) return `dashboard unreachable — ${status.error ?? 'no answer'}`;
  const gate = projectDispatchGate(status, path);
  if (gate.control === 'enabled') return null;
  if (gate.control === 'disabled') return `${label}'s dashboard does not list ${path}`;
  return gate.reason;
}

function judgedOf(judged: RemoteJudgement): Judged {
  return 'reason' in judged ? { reason: judged.reason, maxPermission: null } : { reason: null, maxPermission: judged.status.spawnMaxPermission };
}

function toOffer(m: Machine, { reason, maxPermission }: Judged, usage: MachineUsage | null, usageAgeMs: number | null): MachineOffer {
  return {
    machine: m.id,
    label: m.label,
    home: m.home,
    // Home's own agents URL is Docker-internal, so it is not an address to hand a browser; a remote's is, and `GET /api/dashboards` already sends it.
    url: m.home ? null : m.cfg.url,
    account: m.account,
    offered: reason === null,
    reason,
    usage,
    usageAgeMs,
    maxPermission,
    models: m.models,
    efforts: m.efforts
  };
}
