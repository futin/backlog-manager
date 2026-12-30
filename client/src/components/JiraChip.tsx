import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

import { ServiceHead } from './ServiceHead';
import { Glyph } from './ui/Glyphs';
import { Popover } from './ui/Popover';
import { StatusPill } from './ui/StatusPill';
import { useJiraContext } from '../hooks/JiraContext';
import { sweepJiraBoard, useJiraBoardSweeps } from '../hooks/useJiraBoardSweeps';
import { useJiraPage } from '../hooks/useJiraPage';
import { usePersistedState } from '../hooks/usePersistedState';
import { useNow } from '../hooks/useNow';
import { useSweep } from '../hooks/useSweep';
import { useTimeZone } from '../hooks/TimeZoneContext';
import { JIRA_BOARD_KEY, accessPhrase, boardsByName, pickBoard } from '../lib/jira-boards';
import { jiraUnreadLine, type JiraConfig, type JiraFacts } from '../lib/jira-config';
import { failurePhrase } from '../lib/jira-copy';
import { initialsOf } from '../lib/jira';
import { fastestInterval, jiraDown, jiraUnread, newestAge, serviceTone, serviceWord } from '../lib/service-status';
import { checkedAge, mentionsCheckGate } from '../lib/jira-mentions';
import { sweepJiraMentions } from '../lib/jira-api';
import { pollAge, polledPhrase } from '../lib/tracker';
import type { JiraPage } from '../lib/jira-page';
import type { Section } from '../lib/sections';
import { JIRA_MENTIONS_ISSUE_CAP, JIRA_MENTIONS_POLL_MS, type JiraBoardStatus } from '../../../shared/types';

/**
 * The Jira status pill (Shell mock, top right; spec §4.9) — `TrackerChip`'s sibling: a 28 px `StatusPill` (dot, `Jira`, the newest board's poll age) in a
 * button that names it `Jira: <on time|late|down>` or, on a grey pill, `sync off`, `nothing connected`, `settings unreadable` or `not polled yet`
 * (`serviceWord`; no age: it ticks every second under a minute, and a changing name is re-announced, #230), and a popover whose head is `ServiceHead` (the same
 * head, so the two cannot disagree about where focus lands or what `Sync now` does). It wears `TrackerChip`'s classes (`.tracker-chip*`, `.tracker-av`,
 * `.tracker-pop-*`, `.tracker-row*`): the look is one look. What differs is the testid, `.jira-setup-failure` for red copy (the Setup page's own class) and
 * `.jira-chip-board`/`-line`, the board row.
 *
 * **In the shell, from the shell's one `useJira`.** A configured Jira site is a property of the machine, as the GitHub token is, so `App` renders this once
 * beside `TrackerChip` — in the strip at desktop width, in the rail bar's `chipSlot` below 700 px, never both and never one hidden by CSS (two mounted chips
 * would be two one-second clocks and two popovers able to join the Escape stack). It is drawn only while `configured` is true.
 *
 * **Two writes, one of each kind.** `Sync now` is site-wide (`POST /api/jira/sweep`, through `useSweep`) and a 429 there reads `Jira asked to wait until
 * HH:MM`. A board's sync icon keeps #472's own callback, `POST /api/jira/boards/sweep { id }`, which is NOT refused in a 429 window or while the poller is
 * idle — a manual-only (`off`) board is the one an icon exists for — so a row stays enabled when `Sync now` is blocked. The link is `Jira setup` → Jira ›
 * Setup, handed down as `onOpenSetup` because only the shell sets a section and its page as one pair.
 *
 * **The in-flight board sweeps live in `useJiraBoardSweeps`, not here.** Closing the popover mid-sweep and opening it again must still say `syncing…`, and
 * the Board page's own `Sync now` presses the same sweep — so the set of boards out and each board's refusal sit in that one module store, which both read.
 * A refusal is drawn red in that board's row until its next sync.
 *
 * **The row you are looking at is marked.** On Jira › Mentions the Mentions row, on Jira › Board or Sessions the picked board's row (`pickBoard` over the
 * same stored pick those pages resolve), and nothing anywhere else: the mark says "this is the one this page shows", so it follows the page rather than
 * singling out one row for good. Read when the popover mounts, which is every open, so a pick made since is the one marked.
 */
export function JiraChip({ section, onOpenSetup }: { section: Section; onOpenSetup?: (page: JiraPage) => void }) {
  const { data, config, reload } = useJiraContext();
  const visible = data !== null && data.configured;
  // A one-second tick is what a seconds readout needs, and it runs only while Jira is configured.
  const now = useNow(visible, 1_000);
  const [open, setOpen] = useState(false);
  // The popover's anchor: a press on the pill is not "outside" it — the pill's own click toggles — so `Popover` is told which element that is.
  const button = useRef<HTMLButtonElement>(null);

  const { zone } = useTimeZone();
  const site = useSweep('jira', reload, zone, String(data?.armed));
  const [jiraPage] = useJiraPage();
  const { sweeping, refused } = useJiraBoardSweeps();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const sweep = useCallback((id: string): void => sweepJiraBoard(id, reload), [reload]);

  // The Mentions row's press, held here for the boards' reason: closing the popover mid-check and opening it again must still spin. The refusal carries
  // `retryAt` so a 429 reads `Jira asked to wait until HH:MM` even before the next status answer has stored the wait.
  //
  // It also carries the summary's `polledAt` as the press saw it, and is drawn only while the status still says that: a refused press (409, a network
  // failure) is about the cache as it stood then, and once a background check has stamped a newer `polledAt` the row reads `checked 10 s ago`, so a red
  // `Jira is not being polled` beside it would be a stale failure next to a fresh age. Compared by value rather than as instants: the stamp is the
  // server's clock and the press time would be this browser's, and skew between the two must not decide it. A failed check stamps too, and its own
  // `detail` then says what went wrong, so nothing is lost by stepping aside.
  const [mentionsOut, setMentionsOut] = useState(false);
  const [mentionsRefused, setMentionsRefused] = useState<MentionsRefusal | null>(null);
  const mentionsBusy = useRef(false);
  const polledAtNow = useRef<string | null>(null);
  polledAtNow.current = data?.mentions?.polledAt ?? null;
  const sweepMentions = useCallback((): void => {
    if (mentionsBusy.current) return;
    mentionsBusy.current = true;
    setMentionsOut(true);
    setMentionsRefused(null);
    void sweepJiraMentions().then((answer) => {
      mentionsBusy.current = false;
      if (!mounted.current) return;
      setMentionsOut(false);
      if (!answer.ok) setMentionsRefused({ message: answer.failure.message, retryAt: answer.failure.retryAt, polledAt: polledAtNow.current });
      reload();
    });
  }, [reload]);

  // The chip outlives every section; the popover has no reason to.
  useEffect(() => setOpen(false), [section]);

  if (!visible) return null;

  // Empty while unread, which `serviceTone` reads as grey; the WORD for that grey is `jiraUnread`'s, so no count of none is drawn from it.
  const boards = config.state === 'ready' ? config.boards : [];
  const tone = serviceTone({ down: jiraDown(data.access), rows: boards, limited: data.access === 'rate-limited' }, now);
  const age = newestAge(boards, now);
  const pressRefusal = mentionsRefused !== null && mentionsRefused.polledAt === (data.mentions?.polledAt ?? null) ? mentionsRefused : null;

  return (
    <div className="tracker-chip-root">
      <button
        ref={button}
        type="button"
        className="tracker-chip"
        data-testid="jira-chip"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Jira: ${serviceWord(tone, boards, jiraUnread(config))}`}
        onClick={() => setOpen((o) => !o)}
      >
        <StatusPill tone={tone} word="Jira" age={age} />
      </button>
      {open && (
        <JiraPopover
          data={data}
          config={config}
          boards={boards}
          tone={tone}
          now={now}
          anchor={button}
          site={site}
          sweeping={sweeping}
          refused={refused}
          onSweep={sweep}
          mentionsOut={mentionsOut}
          mentionsRefused={pressRefusal}
          onSweepMentions={sweepMentions}
          here={section === 'jira' ? jiraPage : null}
          onOpenSetup={
            onOpenSetup === undefined
              ? undefined
              : () => {
                  setOpen(false);
                  onOpenSetup('setup');
                }
          }
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

/** A refused Mentions press: the server's sentence, a 429's wait end, and the summary's `polledAt` when it was refused (see `sweepMentions`). */
interface MentionsRefusal {
  message: string;
  retryAt: string | null;
  polledAt: string | null;
}

/**
 * The popover's content, a component of its own so its `Popover` MOUNTS only while open — `TrackerPopover`'s shape and its reason: mounted last it is
 * topmost on the Escape stack, unmounted the key goes back to whatever is under it. Everything is read off the live payload on every render, so a board
 * deleted or a site that recovers while it is up changes on the next answer.
 */
function JiraPopover({
  data,
  config,
  boards,
  tone,
  now,
  anchor,
  site,
  sweeping,
  refused,
  onSweep,
  mentionsOut,
  mentionsRefused,
  onSweepMentions,
  here,
  onOpenSetup,
  onClose
}: {
  data: JiraFacts;
  config: JiraConfig;
  /** The boards as the chip read them: empty while `config` is not `ready`. */
  boards: readonly JiraBoardStatus[];
  tone: ReturnType<typeof serviceTone>;
  now: number;
  anchor: RefObject<HTMLElement | null>;
  site: ReturnType<typeof useSweep>;
  sweeping: ReadonlySet<string>;
  refused: ReadonlyMap<string, string>;
  onSweep: (id: string) => void;
  mentionsOut: boolean;
  mentionsRefused: MentionsRefusal | null;
  onSweepMentions: () => void;
  /** The Jira page on screen, `null` outside the Jira section — which row, if any, wears the "this page" mark. */
  here: JiraPage | null;
  onOpenSetup: (() => void) | undefined;
  onClose: () => void;
}) {
  const name = data.me?.name.trim() ?? '';
  const access = accessPhrase(data.access);
  const last = newestAge(boards, now);
  const every = fastestInterval(boards);
  // With the settings unreadable the board list is empty whatever it holds, so an age or an interval read off it would say `not yet · sync off` of boards that
  // may have been polled a minute ago. The figure says what is wrong instead, and the note under the head gives the server's reason, in the Jira pages' words.
  const unread = jiraUnread(config);
  const last429 = pollAge(data.calls.last429At, now);
  const { zone } = useTimeZone();
  const [storedBoard] = usePersistedState<unknown>(JIRA_BOARD_KEY, null);
  const hereBoard = here === 'board' || here === 'sessions' ? (pickBoard(storedBoard, boards)?.id ?? null) : null;
  // The Mentions row reads the status payload's own summary (`null` while unconfigured, so no row; absent from a body older than mentions, read the same)
  // and never `useJiraMentions`, whose GET poller the app-wide chip must not arm. Red text, in the order a person can act on it: the wait still ahead, Jira's
  // own detail, then a refused press. The icon is gated by `mentionsCheckGate`, the page's Sync now chip's own rule, so the two controls are off together —
  // during an open 429 wait and under a blocking access — with the same tooltip; a press there would only be refused.
  const m = data.mentions ?? null;
  const mentionsAge = m === null ? null : checkedAge(m.polledAt, now);
  const gate = mentionsCheckGate({ checking: mentionsOut, access: data.access, retryAts: [m?.retryAt ?? null, mentionsRefused?.retryAt ?? null], now, zone });
  const mentionsFail = m === null ? null : (gate.wait ?? m.detail ?? (mentionsRefused !== null && mentionsRefused.retryAt === null ? mentionsRefused.message : null));

  return (
    <Popover label="Jira" width={330} anchor={anchor} onClose={onClose}>
      <ServiceHead
        initial={initialsOf(name)}
        name={name === '' ? 'no identity' : name}
        tone={tone}
        status={`${tone === 'red' ? 'not connected' : 'connected'} · ${data.site ?? 'no site'}`}
        busy={site.pending !== null}
        disabledReason={site.blocked}
        notice={site.notice}
        onSync={() => site.run()}
        figures={[
          { label: 'Last sweep', value: unread ?? `${last === null ? 'not yet' : `${last} ago`} · ${!data.armed ? 'idle' : every === 'off' ? 'sync off' : `every ${every}`}` },
          { label: 'Calls', value: `${data.calls.sweep} · ${last429 === null ? 'no 429 since start' : `last 429 ${last429} ago`}` }
        ]}
      />
      {access !== null && (
        // A site-wide sweep that answered 200 with a failure inside it lands here: the poller records `access` and `detail`, and this is where they are read.
        <p className="tracker-pop-note">
          <span className="jira-setup-failure">{access}</span>
          {data.detail ? ` · ${data.detail}` : ''}
        </p>
      )}
      {config.state === 'unreadable' && (
        <p className="tracker-pop-note">
          <span className="jira-setup-failure">{jiraUnreadLine(config.reason)}</span>
        </p>
      )}
      {boardsByName(boards).map((board) => {
        const off = board.interval === 'off';
        const failure = failurePhrase(board.failures);
        const refusal = refused.get(board.id) ?? null;
        const busy = sweeping.has(board.id);
        return (
          <div className="tracker-row jira-chip-board" data-testid="jira-chip-board" data-here={board.id === hereBoard ? '' : undefined} key={board.id}>
            <span className="tracker-row-text">
              <span className="tracker-row-name">{board.name}</span>
              {/* `polled 12 s ago · every 5m`, then Jira's message and a refused sync in red. The sub-line WRAPS rather than truncating
                  (`.tracker-row-name` ellipsises, right for a name and wrong for a sentence), because the failure is the piece a person can act on. */}
              <span className="jira-chip-board-line">
                {busy ? 'syncing…' : polledPhrase(board.polledAt, now, off)} · {off ? 'sync off' : `every ${board.interval}`}
                {failure !== null && (
                  <>
                    {' · '}
                    <span className="jira-setup-failure">{failure}</span>
                  </>
                )}
                {refusal !== null && (
                  <>
                    {' · '}
                    <span className="jira-setup-failure">{refusal}</span>
                  </>
                )}
              </span>
            </span>
            <button type="button" className="tracker-sync" aria-label={`Sync ${board.name}`} title={`Sync ${board.name} now`} disabled={busy} onClick={() => onSweep(board.id)}>
              <Glyph name="refresh" />
            </button>
          </div>
        );
      })}
      {m !== null && (
        <div className="tracker-row jira-chip-board" data-testid="jira-chip-mentions" data-here={here === 'mentions' ? '' : undefined}>
          <span className="tracker-row-text">
            <span className="tracker-row-name">Mentions · {m.count === null ? '—' : m.count}</span>
            <span className="jira-chip-board-line">
              {mentionsOut ? 'checking…' : mentionsAge === null ? 'not checked yet' : `checked ${mentionsAge} ago`} · every {JIRA_MENTIONS_POLL_MS / 60_000}m
              {mentionsFail !== null && (
                <>
                  {' · '}
                  <span className="jira-setup-failure">{mentionsFail}</span>
                </>
              )}
              {/* The band's own tail (mentionsBand): the cap is on tickets the search matched, so `Mentions · 3` can sit beside a full 100. */}
              {m.truncated && ` · newest ${JIRA_MENTIONS_ISSUE_CAP} tickets checked`}
            </span>
          </span>
          <button type="button" className="tracker-sync" aria-label="Check mentions now" title={gate.title} disabled={gate.disabled} onClick={onSweepMentions}>
            <span className="jira-mentions-spin" data-on={mentionsOut ? '' : undefined}>
              <Glyph name="refresh" />
            </span>
          </button>
        </div>
      )}
      {onOpenSetup !== undefined && (
        <button type="button" className="tracker-link" onClick={onOpenSetup}>
          Jira setup
          <Glyph name="external" />
        </button>
      )}
    </Popover>
  );
}
