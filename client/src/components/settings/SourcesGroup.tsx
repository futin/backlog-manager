import { useRef, useState, type ReactNode } from 'react';

import { SettingsErrorRow, SettingsGroup, SettingsRow } from '../ui/SettingsRow';
import { StatusPill } from '../ui/StatusPill';
import { useGitlabContext } from '../../hooks/GitlabContext';
import { useJiraContext, type JiraReading } from '../../hooks/JiraContext';
import { useProjectsContext } from '../../hooks/ProjectsContext';
import { useTimeZone } from '../../hooks/TimeZoneContext';
import { useTrackersContext } from '../../hooks/TrackersContext';
import { useExpiringNotice } from '../../hooks/useExpiringNotice';
import type { JiraPage } from '../../lib/jira-page';
import type { GithubPage } from '../../lib/source-page';
import { githubDown, githubUnread, gitlabLines, gitlabTone, jiraDown, jiraUnread, serviceTone, serviceWord, TONE_WORD } from '../../lib/service-status';
import { projectsPerSource, sourceSectionOf } from '../../lib/sources';
import { postSweep, refusalsLine, refusalUntil, type SweepOutcome, type SweepService } from '../../lib/sweep';
import type { StateTone } from '../../lib/tones';
import { platformLine, pollAge, reachLines } from '../../lib/tracker';
import type { TrackerProjectRow } from '../../../../shared/types';

/**
 * Settings › General's `Sources · this machine` card (.claude/DESIGN.md §8.6's settings card, applied; source-sections spec, "Parts of the how") — what is
 * connected on this machine, and whether it works, in one card: one row per source in rail order, Files, GitHub, Jira. Adding a source later is adding a
 * row of this shape. First on the page because it is the page's answer to "what does this machine have", which every other card on General presumes.
 *
 * **Read-only, by the same design decision the Trackers card it replaces made.** There is no connections file: a project is connected by committing
 * `backlog/source.json`, which `backlog.mjs connect` writes, so the marker travels with the repo instead of being re-entered on each machine. A "Connect"
 * button here would be a second writer of that decision — the exact shape the registry's single-writer rule refuses — so the Files row offers the COMMAND,
 * as text to copy. The one setting that card did carry, each repo's sync interval, is GitHub › Settings' now (`GithubSyncGroup`).
 *
 * A machine card, not a browser one, because everything here is the host's: the token is in the server's environment, the poll state in its memory, each marker on
 * its disk, and Jira's configuration in its settings file. The token itself is never here — `hasToken` and `login` are what the payload carries.
 *
 * **The links are the shell's pair, never a switch of this card's own.** `onOpenGithubPage` and `onOpenJiraPage` are built once in `App` (page store first,
 * then `change`) and threaded down through `SettingsView`, the one allowance the rail's tree rule makes; without them the row names no destination. Each is
 * drawn only while the section it opens is drawn — GitHub while the rail draws its row (`useProjectsContext().drawn`), Jira while configured — because a link into a section
 * the rail does not draw would land on a page the shell immediately falls away from.
 *
 * It owns no fetch: the shell's `TrackersProvider`, `JiraProvider` and `ProjectsProvider` do, so this card, GitHub › Settings, the rail and the strip chips
 * read one answer each.
 */
export function SourcesGroup({
  onOpenFilesPage,
  onOpenGithubPage,
  onOpenJiraPage
}: {
  onOpenFilesPage?: () => void;
  onOpenGithubPage?: (p: GithubPage) => void;
  onOpenJiraPage?: (p: JiraPage) => void;
}) {
  const { zone } = useTimeZone();
  const trackers = useTrackersContext();
  const { data, loading, error } = trackers;
  const jira = useJiraContext();
  const gitlab = useGitlabContext();
  // The rail's own answer (`GET /api/projects`), read for the GitHub link's gate alone — see the comment on the link.
  const projects = useProjectsContext();
  const drawn = projects.drawn;
  // Each provider stamps its own answer when it lands (`useAnsweredAt`, #588) — never this card, which mounts when the page opens and so would stamp a
  // five-minute-old answer as `0 s ago`. The oldest of the four latest answers is the moment since which ALL answered; a source that has not answered at
  // all does not hold the foot back.
  const answers = [projects.answeredAt, trackers.answeredAt, jira.answeredAt, gitlab.answeredAt].filter((t): t is number => typeof t === 'number');
  const answeredAt = answers.length === 0 ? null : Math.min(...answers);
  const [reading, setReading] = useState(false);
  const { notice: readNotice, show: showReadNotice, clear: clearReadNotice } = useExpiringNotice();
  const inFlight = useRef(false);
  // One instant for the whole card, read here and passed down, because `lib/tracker.ts` reads no clock: every age on one surface is aged against one moment.
  // The card has no ticking clock of its own — it re-renders when the shell's `useTrackers` answers — so "now" is the moment it rendered.
  const now = Date.now();
  const pending = loading ? 'checking…' : 'unavailable';

  const counts = data === null ? null : projectsPerSource(data.projects);
  const platform = data?.platforms.find((p) => p.kind === 'github');

  // The three pills. Each reads its source's own answer through the same predicates the shell's strip chips use (`serviceTone`, `githubDown`, `jiraDown`), so
  // a card and a chip cannot disagree about "down" or "late". Files has no age and no poll: it is green the moment the registry answered.
  const githubRows = data?.projects.filter((p) => p.source === 'github') ?? [];
  const githubTone: StateTone | null =
    data === null
      ? null
      : serviceTone(
          { down: githubDown(platform?.hasToken === true, githubRows.map((r) => r.access)), rows: githubRows, limited: githubRows.some((r) => r.access === 'rate-limited') },
          now
        );
  // Empty while unread; `jiraUnread` and `jiraLine` say so, and nothing counts it.
  const jiraBoards = jira.config.state === 'ready' ? jira.config.boards : [];
  const jiraTone: StateTone | null =
    jira.data === null || !jira.data.configured
      ? null
      : serviceTone({ down: jiraDown(jira.data.access), rows: jiraBoards, limited: jira.data.access === 'rate-limited' }, now);

  // GitLab: before its first answer the pill says `checking…`, and `unavailable` when that read failed. Otherwise the word is `CARD_WORD`'s for the tone, bar
  // the two grey states that have a word of their own (`not configured`, `checking…`) — `not polled yet` is only the idle state's.
  const gitlabStatus = gitlab.data?.status ?? null;
  const gitlabHint: string[] = gitlabStatus === null ? [gitlab.error === null ? 'checking…' : 'unavailable'] : gitlabLines(gitlabStatus, now);
  const gitlabPill: { tone: StateTone; word: string } =
    gitlabStatus === null
      ? { tone: 'grey', word: gitlab.error === null ? 'checking…' : 'unavailable' }
      : gitlabStatus.state === 'unconfigured'
        ? { tone: 'grey', word: 'not configured' }
        : gitlabStatus.state === 'checking'
          ? { tone: 'grey', word: 'checking…' }
          : { tone: gitlabTone(gitlabStatus, now), word: CARD_WORD[gitlabTone(gitlabStatus, now)] };

  // Read again: all three sweeps, then every context re-reads. A sweep's 409 means nothing is armed to sweep — Jira unconfigured or `unsupported` (a
  // configured Jira always keeps a chain now, for its mentions, even with every board `off`, so "idle" is no longer a 409), GitLab unconfigured or idle, or no
  // github repo — which is not an error on a card whose job is to say what the machine has; anything else is a sentence under the foot that names the service
  // it is about (`refusalsLine`), and leaves by itself once every wait it names is over (`refusalUntil`). A ref guards the double click `reading` cannot.
  const readAgain = async (): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    setReading(true);
    clearReadNotice();
    const [github, jiraOutcome, gitlabOutcome] = await Promise.all([postSweep('github'), postSweep('jira'), postSweep('gitlab')]);
    const outcomes: [SweepService, SweepOutcome][] = [
      ['github', github],
      ['jira', jiraOutcome],
      ['gitlab', gitlabOutcome]
    ];
    projects.reload();
    trackers.reload();
    jira.reload();
    void gitlab.refresh();
    const refused = outcomes.flatMap(([service, outcome]) => (outcome.ok || outcome.status === 409 ? [] : [{ service, outcome }]));
    if (refused.length > 0) showReadNotice(refusalsLine(refused, zone), refusalUntil(refused.map((r) => r.outcome)));
    inFlight.current = false;
    setReading(false);
  };

  // The per-project lines — a files project's connect command, a repo's reach — sit behind each row's `ⓘ more` (spec §4.10: text longer than a line). Ten
  // repos drew ten hint lines on this machine, which pushed the card a screen tall where the mock draws one line per source (ui-verify 2026-11-05).
  const fileLines = data === null ? [] : data.projects.filter((p) => sourceSectionOf(p.source) === 'files').flatMap(filesLine);
  const repoLines = data === null ? [] : reachLines(data.projects, now).map((r) => r.line);

  return (
    <SettingsGroup title="Sources" pill="this machine">
      <SettingsRow
        name="Files"
        hint={data === null || counts === null ? <Lines lines={[pending]} /> : <Lines lines={['backlog/ folders in the registry']} />}
        more={fileLines.length > 0 ? <Lines lines={fileLines} /> : undefined}
      >
        <StatusPill tone={counts === null ? 'grey' : 'green'} word={counts === null ? pending : projectCount(counts.files)} />
        {drawn?.files === true && onOpenFilesPage && (
          <button type="button" className="set-link" onClick={onOpenFilesPage}>
            Open
          </button>
        )}
      </SettingsRow>

      <SettingsRow
        name="GitHub"
        hint={
          data === null || counts === null ? (
            <Lines lines={[pending]} />
          ) : (
            <Lines lines={[...(platform === undefined ? [] : [platformLine(platform, zone)]), projectCount(counts.github)]} />
          )
        }
        more={repoLines.length > 0 ? <Lines lines={repoLines} /> : undefined}
      >
        <StatusPill
          tone={githubTone ?? 'grey'}
          word={githubTone === null ? pending : serviceWord(githubTone, githubRows, githubUnread(data?.projects ?? []), CARD_WORD)}
        />
        {/* Gated on the rail's `drawn`, never on `counts`: the counts read `/api/trackers` and the rail reads `/api/projects`, two separate fetches that can be
            out of step. "Drawn only while the section it opens is drawn" is the rail's fact, so it is read where the rail reads it; unknown (`null`) draws no
            link, as the rail draws no row on a guess. */}
        {drawn?.github === true && onOpenGithubPage && (
          // A button, not an anchor: the destination is the shell's own state, not an href (the watchdog card's `Runs › Watchdog ↗` is the precedent).
          <button type="button" className="set-link" onClick={() => onOpenGithubPage('settings')}>
            GitHub page
          </button>
        )}
      </SettingsRow>

      <SettingsRow name="Jira" hint={<Lines lines={[jiraLine(jira)]} />}>
        <StatusPill
          tone={jiraTone ?? 'grey'}
          word={
            jiraTone !== null && jira.data !== null
              ? serviceWord(jiraTone, jiraBoards, jiraUnread(jira.config), CARD_WORD)
              : jira.data === null
                ? jira.loading
                  ? 'checking…'
                  : 'unavailable'
                : 'not configured'
          }
        />
        {jira.data?.configured === true && onOpenJiraPage && (
          <button type="button" className="set-link" onClick={() => onOpenJiraPage('setup')}>
            Jira setup
          </button>
        )}
      </SettingsRow>

      {/* Read-only like the rest, and with no `.set-link`: GitLab has no page of its own here, and what it polls is set in Jira › Setup › Repositories. */}
      <SettingsRow name="GitLab" hint={<Lines lines={gitlabHint} />}>
        <StatusPill tone={gitlabPill.tone} word={gitlabPill.word} />
      </SettingsRow>

      {error && data !== null && <SettingsRow name="Last read" hint="the last read failed — showing the previous answer" />}

      {readNotice !== null && (
        <SettingsErrorRow>{readNotice}</SettingsErrorRow>
      )}

      {/* The card's foot: when all four sources last answered (client time, stamped by each provider as its answer landed — none of the payloads carries a
          read time) and the one control that asks them again. Never a ticking clock: the age is as of this render, like every other age on the card. */}
      <div className="set-foot">
        <span>{answeredAt === null ? 'Not read yet' : `Last read ${pollAge(new Date(answeredAt).toISOString(), now)} ago`}</span>
        <button type="button" className="set-link set-foot-action" disabled={reading} onClick={() => void readAgain()}>
          Read again
        </button>
      </div>
    </SettingsGroup>
  );
}

/** The word on a source's pill for each tone: the strip chips' own `TONE_WORD`, except that a card says "connected" where their accessible name says "on time". */
const CARD_WORD: Record<StateTone, string> = { ...TONE_WORD, green: 'connected' };

/** A hint of several lines, each its own block (`.set-hint-line`), so one line is one reading and no reader — or test — sees two run together. */
function Lines({ lines }: { lines: ReactNode[] }) {
  return (
    <>
      {lines.map((line, i) => (
        <span key={i} className="set-hint-line">
          {line}
        </span>
      ))}
    </>
  );
}

function projectCount(n: number): string {
  return `${n} ${n === 1 ? 'project' : 'projects'}`;
}

/**
 * What a Files-row project has to say, or nothing: a files project's `backlog.mjs connect` command when its `origin` is on GitHub, an unsupported marker's
 * pointer to the board's warnings, a lost store. A files project with nothing to connect adds no line — the count already says it is there.
 */
function filesLine(project: TrackerProjectRow): ReactNode[] {
  if (project.source === 'unsupported') return [`${project.name} · a source marker this build cannot read — see the board’s warnings`];
  if (project.source === null) return [`${project.name} · no backlog/ store`];
  if (project.connect === null) return [];
  return [
    <>
      {project.name} · {/* The command, not a button: connecting writes a marker that has to be COMMITTED, so the act belongs in the repo where someone can
          review and push it. A bare `code`, because `.set-hint code` already carries this card's inline-code look (`styles.css`). */}
      <code>{project.connect}</code>
    </>
  ];
}

/**
 * `configured · acme.atlassian.net · 2 boards`, `not configured`, or the read's own state before Jira has answered. With the settings unreadable the server's
 * reason stands where the count would: the list is empty then whatever it holds, so `0 boards` would be a guess.
 */
function jiraLine({ data, config, loading }: JiraReading): string {
  if (data === null) return loading ? 'checking…' : 'unavailable';
  if (!data.configured) return 'not configured';
  if (config.state === 'unreadable') return `configured · ${data.site ?? '—'} · settings cannot be read — ${config.reason}`;
  if (config.state === 'loading') return 'checking…';
  const n = config.boards.length;
  return `configured · ${data.site ?? '—'} · ${n} ${n === 1 ? 'board' : 'boards'}`;
}
