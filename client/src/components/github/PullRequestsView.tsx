import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { MergeLogButton } from './MergeLogButton';
import { MergeLogModal } from './MergeLogModal';
import { PrBandSub } from './PrBandSub';
import { PrCards } from './PrCards';
import { PrList } from './PrList';
import type { PrLayoutProps } from './pr-layout-props';
import { Band } from '../ui/Band';
import { Chip } from '../ui/Chip';
import { Glyph } from '../ui/Glyphs';
import { Segmented } from '../ui/Segmented';
import { useAgents } from '../../hooks/useAgents';
import { useBoard } from '../../hooks/useBoard';
import { useDashboards } from '../../hooks/useDashboards';
import { useNow } from '../../hooks/useNow';
import { useOrchestratorRunsContext } from '../../hooks/OrchestratorRunsContext';
import { usePersistedState } from '../../hooks/usePersistedState';
import { usePullRequestsContext } from '../../hooks/PullRequestsContext';
import { useTrackersContext } from '../../hooks/TrackersContext';
import { byRepoName, emptyRepoNote, openPrCount, parseLayout, prGroup, PR_LAYOUT_KEY, PR_LAYOUT_OPTIONS, splitReach, type PrGroup, type PrLayout } from '../../lib/pr-layouts';
import { FOLD_MIN_HOLD_MS, lastLanding, MERGE_ANSWER_CAP_MS, receiptsBlock, recordRepos, shouldFold, type MergeRecord } from '../../lib/pr-merge-flow';
import { resolveGateFor, resolveIndex } from '../../lib/pr-resolve';
import type { PrRunContext } from '../../lib/pr-run';
import { applyUpdateOutcome, outcomeLine, prKey, updateTransition, UPDATING_MS, type PrOutcome, type UpdateMark } from '../../lib/prs';
import { dispatchPrResolve, mergePr } from '../../lib/prs-api';
import { postSweep } from '../../lib/sweep';
import type { MergeMethod, PrRepoView, PrWriteResult, PullRequestRow } from '../../../../shared/types';

/** The page's own words for the token-less server — an instruction, because the only fix is on the host. */
const NO_TOKEN = 'no token — set BM_GITHUB_TOKEN in .env and restart';

/** What a merge row says once `MERGE_ANSWER_CAP_MS` has passed with no answer (spec §4.3, edge 5): the POST is not aborted, so the truth is the next read's. */
const NO_ANSWER = 'no answer from GitHub yet — the next read shows whether it merged';

/** How often the run-in-progress warning's clock moves. A live claim goes stale in minutes, so a quarter-minute is ample, and the run poll re-renders anyway. */
const WARNING_CLOCK_MS = 15_000;

/**
 * GitHub › PRs (.claude/DESIGN.md §8.11; source-sections spec, Goal 2 and "Left to the builder"): the open pull requests of every registered GitHub repo,
 * with merge, auto-merge and update branch — grouped by repo in Cards, grouped by next move across repos in the List.
 *
 * **Reads.** `usePullRequestsContext` is the shell's one read of `GET /api/prs` (spec §4.9a; `PullRequestsProvider`), shared with GitHub › Settings' `Access` card
 * — the shell reads while a GitHub project is registered, because the rail counts open PRs on every page. The run-in-progress warning (`prRunWarning`) is derived from
 * what the Board already polls: `useBoard`'s items and projects and the shell's one runs poll (`useOrchestratorRunsContext`): runs, remote runs and remote
 * launches — no request of its own.
 *
 * **Order.** Repos by full name (`byRepoName`), page-wide, so a repo whose last PR merged keeps its slot through the hold and the fold (spec
 * 2026-12-02-prs-track-redesign-design.md §4.5); every row oldest first (`byCreated`) — Cards' inside a repo, the List's inside a group — so a PR that
 * updates does not move. The payload's own order is never what is drawn.
 *
 * **Layouts and reach.** Two layouts — the List (the default; `PrList`, which replaced Inbox and Matrix, spec 2026-12-02-prs-track-redesign-design.md §4.6)
 * and Cards — behind a `Segmented` in the band's trailing slot (`PR_LAYOUT_OPTIONS`, both at every width), the choice stored per device (`PR_LAYOUT_KEY`, read
 * through `parseLayout`, so a hand-edited value or a retired `inbox` / `matrix` is the List). A repo the token cannot read (`splitReach`: `forbidden`, `not-found`) is never handed to a layout, never counted in `N open in M repos`, and is named
 * only by the toolbar's `N repos hidden — no access · GitHub › Settings`, the link being `onOpenSettings` (threaded from `App` like the Sources card's, so the
 * rail's tree stays the only switch); the toolbar holds nothing but these notes and is not drawn without one. The band's sub-line is `PrBandSub`'s `N open in M
 * repos · polled <age>`. In Cards the toolbar also counts the repos it does not draw because they were read and hold nothing (`emptyRepoNote`).
 * Empty states, in order: the PAYLOAD has no repo → `no GitHub repo registered`; it has repos but none is shown → `no repo this token can read`; otherwise the
 * layout, which says `no open pull requests` itself, once.
 *
 * **Repo heading (Cards).** The repo, `polled N s ago`, a `sync off` pill beside the server's full sentence (`repo.syncOff`, `syncOffBlock`'s one home — never
 * a client copy) when the repo's sync is off, and `showing <n> of <total>` when GitHub had more than one page. Each repo is a `Sheet`, Settings' card ground, so
 * two repos never read as one list. The List says the same things once — the sync-off sentences above its table, `showing n of total` below it, in
 * `PrRepoNotes` — and carries the `sync off` pill on the repo's chip; every layout says a repo it could not read in `PrRepoNotes`.
 *
 * **Refresh** (spec §4.7). The band's `Refresh` chip, before the layout switch, presses the shell's one coalesced read with no repo named (`press(null)`,
 * the server's forced re-read of every shown repo); each repo's own control — Cards' head icon, the List's repo chip — presses that repo. All of them read
 * their spin, disabled state and words from the shell's one `pressing` slot and keep no busy flag of their own: the band chip says `Refreshing…` only for an
 * unnamed press, and the band sub-line's age reads `refreshing…` for the same press (`PrBandSub`), while every repo control treats an unnamed press as its
 * own. A refused press lands in the context's `error`, which is the page's existing `refresh failed — <error>` line — no second error surface.
 *
 * **Merge log** (`.claude/DESIGN.md` §8.11). The band's chip left of Refresh, from the provider's `merge` — the status read on the PR poll's own tick. Opening
 * it marks the newest log entry seen. The page keeps the number it opened with, for splitting the log into new and earlier entries.
 *
 * **Writes and their outcomes.** A row asks the page to run a write (`write`); the page records the one-line outcome under `<repo>#<number>` — the server's
 * own word through `outcomeLine`, or a refusal's sentence verbatim (`prs-api`'s `errorOf`) — then re-reads, after success AND failure, because a refusal
 * such as a moved head is exactly when the row is out of date. The outcome lives here and not in the row because a write's re-read can take the PR off the
 * open list (a refusal on a PR closed elsewhere): the repo keeps the line for a PR that left it. A PR's line is cleared the moment its next write leaves, and
 * a repo shows only its newest `DEPARTED_KEEP` departed lines, so a page left mounted through many writes does not pile them up (#396). A merge that lands
 * records no outcome at all — its record says it (see "Merge at once, hold, fold").
 *
 * **A merge syncs its repo (#505).** A write answered `merged` or `already-merged` posts the same GitHub sweep a repo's sync icon does
 * (`postSweep('github', repo)`, the repo handed in by the layout rather than parsed back out of the key) before the page's re-read, and on `ok` reloads the
 * shell's trackers. Some registered repos require up-to-date branches, so a merge leaves the repo's other PRs behind, and the closed issues are the tracker's;
 * without this the page showed both only after a manual Sync. The sweep names its repo, which makes the server re-read that repo's PR list inside its TTL,
 * so the re-read below sees the new state. No other outcome posts one — an update, an auto-merge arm or disarm, a refusal — and a merge GitHub made elsewhere
 * is the timed sync's. A refused sweep (409, 429, 404, unreachable) is silent: the merge succeeded and its line stays `merged`, a rate-limit sleep is already
 * on the tracker pill, and the next 60 s read catches up. It is not `useSweep`, whose state is `TrackerChip`'s, so the pill's spinner does not turn for it.
 * GitHub recomputes the other PRs' merge state asynchronously, so this read can still show the old `canUpdateBranch` for a few seconds; the next regular read
 * settles it, and no delayed second read is added for it.
 *
 * **`updating…`.** GitHub answers update-branch with 202 and merges later, so the page marks the PR at the head SHA it asked from (`UpdateMark`), and the row
 * says `updating…` for as long as the mark is PRESENT — no clock of its own, so a render can never free `Update` before a read has judged the update. Any read
 * that shows the head moved drops the mark and says `branch updated`; one that no longer lists the PR drops the mark alone. After `UPDATING_MS` the mark's
 * timer re-reads once and judges THAT answer: a new head is `branch updated`, the same head (or a failed read) drops the mark and the `updating…` line, so a
 * slow update does not leave the row waiting forever. What each read means is `updateTransition`'s (`lib/prs.ts`), the rule's one home; this page only acts on
 * the answer. The timer's verdict lands only while the page is mounted. Marks, outcomes and timers are this page's, not a layout's, so switching layout
 * mid-update keeps the mark. The List's Show filter is the page's for the same reason, for as long as the page is mounted and no longer.
 *
 * **Merge at once, hold, fold** (spec 2026-12-02-prs-track-redesign-design.md §4.3, §4.6; `lib/pr-merge-flow.ts`). A row's `Merge` (or a menu's method
 * row) calls `onMerge` with the method it names, and the merge leaves at once — no Confirm, since the only question the Confirm asked was the method. The key
 * joins `merging` before the POST and leaves it the moment the answer lands, on a thrown error, or at `MERGE_ANSWER_CAP_MS`, whichever is first; `inFlight`
 * keeps holding through the sweep and re-read, so a row whose answer is in still cannot be pressed twice. At the cap the row says `NO_ANSWER` in red and
 * stays in flight (the POST is not aborted), and a late answer is still honoured. A `merged` or `already-merged` answer stores a `MergeRecord` built from
 * the row as it was when Merge was pressed — the group too, read with `prGroup` then, so a re-read that would re-classify the PR cannot move it (§4.6) — and
 * the row draws merged in place from that record, from its snapshot once the payload drops the PR. The held rows fold together into `receipts` when
 * `shouldFold` says so: nothing in `merging`, no held row's key still in `inFlight` (its sweep and the page's re-read not yet back, so the payload is the
 * pre-merge one and still lists the PR), and the newest landing on screen `FOLD_MIN_HOLD_MS`. A timer aimed at that moment re-checks, and the effect that
 * owns it re-runs whenever `merging`, `inFlight` or the held list changes, so the last answer (or a cap) starting the hold, or the last re-read landing, is
 * what lets the fold run. After the fold a PR a re-read still lists — GitHub not caught up — draws as an open row again: the read is the truth.
 *
 * **In flight.** A strip's own busy state dies when the strip unmounts — a Show filter that hides its group, a layout switch — and a key that came back while its
 * write still ran would send a head SHA the write may already have moved. So `write` also holds `<repo>#<number>` in `inFlight` from before the call until the
 * re-read after it has settled (success AND failure), and every layout hands it to `PrActions` as `busy`.
 *
 * **Resolve conflicts** (spec 2026-11-17-pr-conflict-resolve-design.md, "The board"). The page reads the agents status itself (`useAgents`) and hands each
 * layout `gateFor`, the repo's dispatch gate from `resolveGateFor` — `null` until the status lands, `hidden` when agents are off or no registered project maps
 * the repo, so `PrActions` draws the row only where a session could ever start. The resolve states are the PR provider's (`resolves`, read on the PR poll's
 * own tick), indexed once here by `<repo>#<number>`. `resolve` is `write`'s sibling for the one write that is not a GitHub call: the same `inFlight` hold and
 * the same cleared outcome before it leaves, a refusal's sentence recorded as an error outcome, and the same re-read after — but a success records NOTHING,
 * because what a started session has to say is the status line under the PR (`PrResolveLine`, `resolving…`), which the re-read's resolves answer draws.
 *
 * No Escape handler here (the one dialog, the merge log, is `ui/Modal`'s) and no page switch (the rail's GitHub tree is the only one). The page scrolls in the well
 * like Settings and reserves no height, so it reads no strip token at all.
 *
 * Default export, because `App` loads it lazily like every other page.
 */
export default function PullRequestsView({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const { data, error, refresh, resolves, merge, press, pressing } = usePullRequestsContext();
  const { status } = useAgents();
  const { reload: reloadTrackers } = useTrackersContext();
  const { items, projects } = useBoard();
  const { runs, starting, remote, remoteStarting } = useOrchestratorRunsContext();
  const now = useNow(true, WARNING_CLOCK_MS);
  // The seen number as it was when the log was opened, `null` while it is closed. The modal hangs off this and not off the chip, so a switch turned off
  // elsewhere takes the chip and leaves an open log. A log read as empty has been seen up to 0 (`usePrMergeStatus`), so whatever arrives while it is open is
  // new. One that could not be read leaves `null`, which draws nothing as new: repairing the file would otherwise draw every old entry so.
  const [logOpened, setLogOpened] = useState<{ seen: number | null } | null>(null);
  const openLog = (): void => {
    // The chip keeps the keyboard's focus behind the scrim, so a second Enter arrives here: the open log keeps the number it opened with.
    if (logOpened !== null) return;
    setLogOpened({ seen: merge.seen });
    const newest = merge.payload?.newest ?? null;
    if (newest !== null) merge.markSeen(newest);
  };

  const [outcomes, setOutcomes] = useState<Record<string, PrOutcome>>({});
  const [marks, setMarks] = useState<Record<string, UpdateMark>>({});
  const [inFlight, setInFlight] = useState<ReadonlySet<string>>(() => new Set());
  const [merging, setMerging] = useState<ReadonlySet<string>>(() => new Set());
  // Held and folded records move together in one state, so a fold is one update and no render ever shows a record in both or in neither.
  const [flow, setFlow] = useState<{ held: readonly MergeRecord[]; receipts: readonly MergeRecord[] }>({ held: [], receipts: [] });
  // Bumped by a fold timer that fired too early to fold, which re-arms the effect below without a change of its own inputs.
  const [recheck, setRecheck] = useState(0);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const mergeCaps = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const mountedRef = useRef(true);

  const dropMark = useCallback((key: string) => {
    const timer = timers.current.get(key);
    if (timer !== undefined) clearTimeout(timer);
    timers.current.delete(key);
    setMarks((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const markUpdating = useCallback(
    (key: string, sha: string) => {
      const existing = timers.current.get(key);
      if (existing !== undefined) clearTimeout(existing);
      timers.current.set(
        key,
        setTimeout(() => {
          timers.current.delete(key);
          // The mark stays until this read is in: dropping it first would free `Update` on a head the update may be moving that very moment.
          void refresh().then((payload) => {
            if (!mountedRef.current) return;
            const verdict = updateTransition(payload === null ? null : payload.repos, key, sha, true);
            if (verdict.dropMark) dropMark(key);
            setOutcomes((prev) => applyUpdateOutcome(prev, key, verdict.outcome));
          });
        }, UPDATING_MS)
      );
      setMarks((prev) => ({ ...prev, [key]: { sha } }));
    },
    [dropMark, refresh]
  );

  // Every pending timer goes with the page: a re-read for a page nobody is on is the one read this page must never make. `mountedRef` covers the one a timer
  // already started, whose answer may land after the page has gone.
  useEffect(() => {
    const pending = timers.current;
    const caps = mergeCaps.current;
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const timer of [...pending.values(), ...caps.values()]) clearTimeout(timer);
      pending.clear();
      caps.clear();
    };
  }, []);

  // Every read judges every mark (`updateTransition`), and this one may end a mark early, timer and all; one still on the marked head keeps it.
  useEffect(() => {
    if (data === null) return;
    for (const [key, mark] of Object.entries(marks)) {
      const verdict = updateTransition(data.repos, key, mark.sha, false);
      if (verdict.dropMark) dropMark(key);
      setOutcomes((prev) => applyUpdateOutcome(prev, key, verdict.outcome));
    }
  }, [data, marks, dropMark]);

  // The fold: one timer aimed at the moment `shouldFold` could first say yes, re-armed whenever what it reads changes. It is never armed while a merge is
  // in flight — the answer (or its cap) changes `merging`, which re-runs this — nor while a held row's own sweep and re-read are (its key leaving `inFlight`
  // re-runs this), and `shouldFold` is asked again when it fires rather than trusted, so a timer that fired early re-checks instead of folding before the
  // hold is up.
  useEffect(() => {
    if (flow.held.length === 0 || merging.size > 0 || flow.held.some((r) => inFlight.has(r.key))) return;
    const newest = lastLanding(flow.held);
    const timer = setTimeout(
      () => {
        if (!shouldFold(merging, inFlight, flow.held, Date.now())) {
          setRecheck((n) => n + 1);
          return;
        }
        setFlow((prev) => ({ held: [], receipts: receiptsBlock([...prev.receipts, ...prev.held]) }));
      },
      Math.max(0, newest + FOLD_MIN_HOLD_MS - Date.now())
    );
    return () => clearTimeout(timer);
  }, [flow.held, merging, inFlight, recheck]);

  const dropMerging = useCallback((key: string) => {
    const cap = mergeCaps.current.get(key);
    if (cap !== undefined) clearTimeout(cap);
    mergeCaps.current.delete(key);
    setMerging((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, []);

  /**
   * `write`, plus what a merge needs: `pending` is the record a landed merge leaves, built when Merge was pressed (everything but `landedAt`). For a merge the
   * answer — or a throw — first takes the key out of `merging`; a landed one then stores its record in place of an outcome line, and anything else records
   * its outcome as every write does.
   */
  const runWrite = useCallback(
    async (key: string, repo: string, sha: string, call: () => Promise<PrWriteResult>, pending: Omit<MergeRecord, 'landedAt'> | null): Promise<void> => {
      setInFlight((prev) => new Set(prev).add(key));
      // The last outcome answered the last write; a new one is leaving, so the old line goes now rather than standing beside a write it says nothing about
      // (the Jira modal clears its error the same way). Dropping the key also makes the re-add below land last, which is the order `departedOutcomes` caps by.
      setOutcomes((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      try {
        let outcome: PrOutcome;
        let merged = false;
        let method: MergeMethod | null = null;
        try {
          const result = await call();
          outcome = { text: outcomeLine(result), kind: result.outcome === 'update-requested' ? 'updating' : 'ok' };
          // Only while the page is there: the unmount has already cleared every timer, so one set now would read the list for nobody (#1142).
          if (result.outcome === 'update-requested' && mountedRef.current) markUpdating(key, sha);
          merged = result.outcome === 'merged' || result.outcome === 'already-merged';
          // `already-merged`: someone merged it elsewhere, with a method nobody here chose, so the record names none (spec §4.3).
          method = result.outcome === 'merged' && pending !== null ? pending.method : null;
        } catch (e) {
          outcome = { text: e instanceof Error ? e.message : String(e), kind: 'error' };
        }
        if (pending !== null) dropMerging(key);
        if (pending !== null && merged) {
          const record: MergeRecord = { ...pending, method, landedAt: Date.now() };
          setFlow((prev) => ({ ...prev, held: [...prev.held.filter((r) => r.key !== key), record] }));
          // A cap that fired first left its red line; the answer that did come replaces it with merged in place.
          setOutcomes((prev) => {
            if (!(key in prev)) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
        } else {
          setOutcomes((prev) => ({ ...prev, [key]: outcome }));
        }
        // A refused sweep says nothing here: the merge itself succeeded, and its line already says so (see the file's doc).
        if (merged && (await postSweep('github', repo)).ok) reloadTrackers();
        await refresh();
      } finally {
        setInFlight((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [dropMerging, markUpdating, refresh, reloadTrackers]
  );

  const write = useCallback(
    (key: string, repo: string, sha: string, call: () => Promise<PrWriteResult>): Promise<void> => runWrite(key, repo, sha, call, null),
    [runWrite]
  );

  const onMerge = useCallback(
    (repo: PrRepoView, pr: PullRequestRow, method: MergeMethod): void => {
      const key = prKey(repo.repo, pr.number);
      const pending: Omit<MergeRecord, 'landedAt'> = {
        key,
        repo: repo.repo,
        number: pr.number,
        title: pr.title,
        base: pr.base,
        method,
        // The group the row sits in NOW, as the person pressed Merge: the answer's re-read may already re-classify it, and a held row keeps its group (§4.6).
        group: prGroup(pr, repo, { updating: marks[key] !== undefined }),
        snapshot: { repo, pr }
      };
      setMerging((prev) => new Set(prev).add(key));
      const existing = mergeCaps.current.get(key);
      if (existing !== undefined) clearTimeout(existing);
      mergeCaps.current.set(
        key,
        setTimeout(() => {
          mergeCaps.current.delete(key);
          setMerging((prev) => {
            const next = new Set(prev);
            next.delete(key);
            return next;
          });
          setOutcomes((prev) => ({ ...prev, [key]: { text: NO_ANSWER, kind: 'error' } }));
        }, MERGE_ANSWER_CAP_MS)
      );
      void runWrite(key, repo.repo, pr.headSha, () => mergePr({ repo: repo.repo, number: pr.number, method, headSha: pr.headSha }), pending);
    },
    [marks, runWrite]
  );

  const resolve = useCallback(
    async (key: string, repo: string, number: number): Promise<void> => {
      setInFlight((prev) => new Set(prev).add(key));
      // As in `write`: a new attempt is leaving, so the line that answered the last one goes now.
      setOutcomes((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      try {
        try {
          await dispatchPrResolve({ repo, number });
        } catch (e) {
          const outcome: PrOutcome = { text: e instanceof Error ? e.message : String(e), kind: 'error' };
          setOutcomes((prev) => ({ ...prev, [key]: outcome }));
        }
        // After success AND refusal: a 409 such as "already resolving" or "no conflicts" is exactly when the row is out of date.
        await refresh();
      } finally {
        setInFlight((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [refresh]
  );
  const resolveMap = useMemo(() => resolveIndex(resolves), [resolves]);
  const gateFor = useCallback((repo: string) => resolveGateFor(status, repo, projects ?? []), [status, projects]);

  const ctx: PrRunContext = useMemo(
    () => ({ projects: projects ?? [], items: items?.items ?? [], runs, remote, remoteStarting }),
    [projects, items, runs, remote, remoteStarting]
  );
  // By full name, page-wide (spec §4.5): Cards' cards, the per-repo notes and every later layout's repo chips all read this one order, so no card or chip
  // jumps when a PR updates or a held row's PR leaves the payload. The PRs inside a repo keep the payload's order here; each layout sorts its own rows.
  const { shown, hidden } = useMemo(() => splitReach(data === null ? [] : [...data.repos].sort(byRepoName)), [data]);
  const open = openPrCount(data);

  const [stored, setStored] = usePersistedState<PrLayout>(PR_LAYOUT_KEY, 'list');
  // The List's Show filter, held here because a switch to Cards unmounts the List (#1043). Not stored beside the layout on purpose, as the Board's `Awaiting
  // review` is not (#387): a filter remembered from the last visit would hide what became ready since.
  const [group, setGroup] = useState<PrGroup | null>(null);
  const layout = parseLayout(stored);
  // A repo with a held row or a receipt is a card, not an empty repo (edge 23), so the count never names a repo the cards still draw.
  const kept = useMemo(() => recordRepos(flow.held, flow.receipts), [flow]);
  const emptyNote = layout === 'cards' ? emptyRepoNote(shown, outcomes, kept) : null;
  // The band draws the switch and the count whenever the payload names a repo; the toolbar is only what is left over — the notes — and is not drawn without one.
  const counted = data !== null && data.token && data.repos.length > 0;
  const toolbarNotes = hidden.length > 0 || emptyNote !== null;
  const held = useMemo(() => new Map(flow.held.map((r) => [r.key, r])), [flow.held]);
  const bandBusy = pressing !== null && pressing.repo === null;
  // Only resolves a PR's origin session to a dashboard; a failed read leaves `view` null and the rows draw the plain id, so nothing here gates the list.
  const { view: dashboards } = useDashboards();
  const props: PrLayoutProps = {
    repos: shown,
    outcomes,
    marks,
    now,
    ctx,
    write,
    inFlight,
    merging,
    held,
    receipts: flow.receipts,
    pressing,
    press,
    onMerge,
    resolves: resolveMap,
    gateFor,
    resolve,
    dashboards
  };

  return (
    <div className="prs">
      {/* One head for both layouts (restyle fixes I5): the sub-line counts and dates the page, and the band's Refresh chip and the layout switch sit in the
          trailing slot — all only once there is a repo to count, the state the toolbar's switch was drawn in. `prs-band` is this page's layout hook for the
          phone, where the slot wraps under the title at full width. */}
      <Band
        className="prs-band"
        title="Pull requests"
        sub={counted ? <PrBandSub shown={shown} open={open} refreshing={bandBusy} /> : "open pull requests on this machine's GitHub repos"}
      >
        {counted && (
          <div className="prs-switch">
            <MergeLogButton payload={merge.payload} now={now} onOpen={openLog} />
            {/* The band's Refresh (spec §4.7, mock `B-Track.dc.html` `.ph` chips): busy only for its own, unnamed press — a repo's press re-reads one repo
                and leaves this chip enabled. The arc turns in `.prs-spin`, which stops under reduced motion. */}
            <Chip
              size={28}
              data-testid="pr-band-refresh"
              disabled={bandBusy}
              onClick={() => void press(null)}
              icon={
                <span className={bandBusy ? 'prs-spin' : 'prs-refresh-glyph'}>
                  <Glyph name="refresh" />
                </span>
              }
            >
              {bandBusy ? 'Refreshing…' : 'Refresh'}
            </Chip>
            <Segmented<PrLayout> label="Layout" value={layout} options={PR_LAYOUT_OPTIONS} onChange={setStored} skin="track" />
          </div>
        )}
      </Band>
      {data === null ? (
        <p className="prs-status" role={error === null ? undefined : 'alert'}>
          {error === null ? 'loading…' : `pull requests unavailable — ${error}`}
        </p>
      ) : !data.token ? (
        <p className="prs-status">{NO_TOKEN}</p>
      ) : (
        <>
          {error !== null && (
            <p className="prs-status prs-status-error" role="alert">
              {`refresh failed — ${error}`}
            </p>
          )}
          {data.repos.length === 0 ? (
            <p className="prs-status">no GitHub repo registered</p>
          ) : (
            <>
              {toolbarNotes && (
                <div className="prs-toolbar" data-testid="pr-toolbar">
                  {hidden.length > 0 && (
                    <p className="prs-toolbar-note">
                      {`${hidden.length} ${hidden.length === 1 ? 'repo' : 'repos'} hidden — no access`}
                      {onOpenSettings !== undefined && (
                        <>
                          {' · '}
                          {/* A button, not an anchor: the destination is the shell's own state (the Sources card's `GitHub › Settings ↗` is the
                              precedent). `prs-textlink`, not `set-link`: that is §8.6's bordered row control and reads as a button inside a sentence. */}
                          <button type="button" className="prs-textlink" onClick={onOpenSettings}>
                            GitHub › Settings
                          </button>
                        </>
                      )}
                    </p>
                  )}
                  {emptyNote !== null && <span className="prs-toolbar-note">{emptyNote}</span>}
                </div>
              )}
              {shown.length === 0 ? (
                <p className="prs-status">no repo this token can read</p>
              ) : layout === 'list' ? (
                <PrList {...props} filter={group} onFilter={setGroup} />
              ) : (
                <PrCards {...props} />
              )}
            </>
          )}
        </>
      )}
      {logOpened !== null && (
        <MergeLogModal openedSeen={logOpened.seen} markSeen={merge.markSeen} now={now} onClose={() => setLogOpened(null)} />
      )}
    </div>
  );
}
