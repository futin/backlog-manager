import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

import { useJiraContext } from '../../hooks/JiraContext';
import { useJiraSessionsContext } from '../../hooks/JiraSessionsContext';
import { useParentRead } from '../../hooks/useParentRead';
import { useNow } from '../../hooks/useNow';
import { runBlockTitle, runChipState, skillCommand, runStatus, type RunStatus } from '../../lib/jira-actions';
import { jiraUnreadLine } from '../../lib/jira-config';
import { pollAge } from '../../lib/tracker';
import { JIRA_BUILTIN_LABELS } from '../../../../shared/types';
import type { JiraAction, JiraIssue, JiraSessionsPayload, JiraSkill } from '../../../../shared/types';
import { stopCardPress } from '../ui/CardPress';
import { Glyph, type GlyphName } from '../ui/Glyphs';
import { Chevron } from '../ui/Chevron';
import { Popover } from '../ui/Popover';

/**
 * JiraRunMenu — `Run ▾`, the control that starts a session on a Jira issue (Jira phase 5, spec §7; restyle spec §4.1; picked mock
 * `RunButton.dc.html`, column A; DESIGN.md §8.9.1 on the card, §8.9.2 in the modal). One component for both homes — the card's marker row and the modal's
 * controls row — because two copies would be two places to decide what "no repository" or "a session is running" looks like.
 *
 * **One button, one job.** Run opens the `Run menu` and nothing else: every route to a session goes through a row, and a row opens the launch sheet — where
 * the skill's own model and effort are preselected. It was a split once, its left half running a default action
 * straight away (the former default action, a per-browser setting); that setting and the half are gone, because the people who run different skills on different tickets had no one
 * action to default to, and a Run that skips the sheet also skips the model and effort it now shows. The pill is `.ui-split`'s one-button form (the same shape
 * `Review ▾`'s ghost draws) with the `Chevron` mark after the label, named `Run <KEY>`.
 *
 * **It decides nothing itself.** `runChipState` (`lib/jira-actions.ts`) is the one answer, read from the shell's status through `useJiraContext()` and the sessions
 * payload through `useJiraSessionsContext()` (the Run gate is a live `run` link that is not quiet, never any live session — that function's header says what
 * each source adds):
 * - `no-repo` — the primitive's `dashed` look and the button disabled, titled `no repository mapped for <PROJECT> — Jira › Setup › Repositories`: there is
 *   nowhere to run, and the title says where to fix that.
 * - `unread` (#916) — the same `dashed` look and the button disabled, titled `Jira settings cannot be read — <reason>`: whether the project is mapped is not
 *   known, so the title does not send anybody to Setup to map it again. Dashed because the ink skin has no `:disabled` look: a disabled ink Run draws like one
 *   that works, and the title that says otherwise never shows on a phone.
 * - `live` — the button disabled, titled by `runBlockTitle` (`a Run on <KEY> is still working`, `… waiting on you`, `… not quiet yet`, `… not seen by the
 *   dashboard`, `… starting` — the server's 409 ends in the same words), the label reading `Running · <age>` behind a steady green dot. The age is the
 *   status entry's `startedAt` when there is one, else the newest open `run` link's — the same two sources `runChipState` reads. The strip beside it carries
 *   the session and Detail's Stop. A quiet Run on the key the dashboard still sees no longer makes it `live` (spec 2026-11-17-jira-quiet-run-gate-design.md):
 *   the chip reads `Run` and the next Run starts beside it.
 * - `ready` — the menu: `Built in` (the two built-ins), then `Skills on this machine · N` (omitted at zero), then a footer saying every choice opens the launch
 *   sheet first. A pick calls `onPick(target, action)`, closes the menu and hands focus back to the button; the sheet itself belongs to the page (`JiraView`), because it
 *   has to mount ABOVE an open modal.
 *
 * **Never hidden for agents' sake.** With agents off the control still draws and the menu still opens: the launch sheet's own `Copy prompt` needs no
 * dashboard, so hiding it would take away the one half of the feature that works without one. The sheet is what hides `Start` (spec §7).
 *
 * **On a card, the control stops the card.** The wrapper swallows the click and Enter/Space — the card's own key handler `preventDefault()`s both, which would
 * cancel a button's activation, and the click would open the issue modal under the menu. Only those two keys: stopping every key broke Escape for
 * `DispatchButton`'s identical wrapper (the dialog stack's one `window` listener never saw it), and Escape here is what closes the panel. The button stops
 * them itself (`stopCardPress`); the wrapper also covers the panel, which renders inside it.
 *
 * `jira-run-open` is a page class, not a look: the card clips its content (`overflow: hidden`, for the radius), and an absolute panel under the control would
 * be clipped with it, so the stylesheet lets the card overflow while this class is on a descendant.
 *
 * **`Run on` — a sub-task's parent** (spec `2026-11-11-jira-run-on-parent-design.md` §4.2; mock `run-on-toggle.png`). The user's team assigns sub-tasks but
 * the parent story owns the branch, and that parent is usually on no board, so its own Run is out of reach. On an issue with `type.subtask` and a parent
 * (and nowhere else — a story's epic is not its branch owner) the panel opens with a two-segment toggle, `<SUB-TASK-KEY>` / `this sub-task` and
 * `<PARENT-KEY>` / `parent <type>`. The sub-task segment is today's menu exactly; with the parent picked every row's pick carries the PARENT's `JiraIssue`, so
 * the launch sheet opens as the parent's (its title, repos, `{key}-{slug}` default and link) — which is why `onPick` takes the issue as well as the action, and
 * why the four callers pass `onRun` straight through instead of closing over their own issue. The parent's rows wait on the shared parent read
 * (`hooks/useParentRead.ts`) and gate on the parent's own `runChipState`, read from the read parent's own `project` (a parent may sit in an unmapped one).
 * The toggle and the read live in the OPEN panel (`RunPanel`), not the chip: the toggle resets to the sub-task on every open because the panel remounts, and
 * a board of sub-task cards reads nothing until a person picks a parent segment, and closing releases the held parent. The toggle exists only inside the menu. The segments are this file's own markup (`jira-run-target*`), not `ui/Segmented`, whose label
 * is one string and cannot draw a key over a sub-line.
 *
 * **In the modal the panel hangs from the chip itself**, 300 px wide in every home: since Jira detail tabs the chip sits at the right end of the Detail
 * frame's head (`.jira-detail-acts`), so `.jira-run` is the positioning parent there as on a card, the panel's right edge the chip's. The panel can still
 * reach past the visible part of the dialog — the head is short and the body scrolls under it — so it is scrolled into view (`block: 'nearest'`, which
 * moves a scroller only as far as it must) on open.
 *
 * **The skills scroll inside the panel; the panel never scrolls the dialog.** A machine's run skills are the one part of the panel that grows, so they sit in
 * their own scroller (`.jira-run-skills`) under their head, with `Run on`, `Built in` and the foot note fixed around it, and `useFitSkills` caps it to the
 * room left above the modal's (else the viewport's) foot — nine skills made a 564 px panel in a 552 px dialog, its foot cut off. And `.ui-modal` is
 * `overflow: clip`, not `hidden`, because `hidden` let the `scrollIntoView` above scroll the dialog box itself, which slid its head off the top.
 */
const MENU_WIDTH = 300;

interface MenuRow {
  id: string;
  action: JiraAction;
  label: string;
  sub: string;
  glyph: GlyphName;
}

export function JiraRunMenu({
  issue,
  onPick,
  home = 'card'
}: {
  issue: JiraIssue;
  /** The issue the pick acts on — this one, or its parent through `Run on` — and the action. */
  onPick: (issue: JiraIssue, action: JiraAction) => void;
  home?: 'card' | 'modal';
}) {
  const { data, config } = useJiraContext();
  const { data: sessions } = useJiraSessionsContext();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const wrapper = useRef<HTMLDivElement>(null);
  const status = data === null ? null : runStatus(data, config);
  const state = status === null ? null : runChipState(issue, status, sessions);
  // The age clock ticks (once a minute) only while a Running reading is on screen.
  const now = useNow(state === 'live');
  // The modal's panel, brought into the facts column's view once it is drawn (header). Optional-called: jsdom implements no `scrollIntoView`.
  useEffect(() => {
    if (open && home === 'modal') wrapper.current?.querySelector('[role="dialog"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [open, home]);
  if (status === null || state === null) return null;

  const title =
    state === 'ready'
      ? undefined
      : state === 'unread' && config.state === 'unreadable'
        ? jiraUnreadLine(config.reason)
        : blockTitle(state, issue, status, sessions);
  const pick = (target: JiraIssue, action: JiraAction): void => {
    setOpen(false);
    onPick(target, action);
    // The panel unmounts under the pick; focus goes where the next Tab should start rather than to `body`.
    button.current?.focus();
  };

  // The newest open `run` link is the fallback source of the age, the same predicate `runChipState` gates on.
  const liveSince =
    status.live[issue.key]?.startedAt ??
    sessions?.links
      .filter((l) => l.key === issue.key && l.how === 'run' && l.endedAt === null)
      .map((l) => l.startedAt)
      .sort()
      .pop() ??
    null;
  const age = state === 'live' ? pollAge(liveSince, now) : null;

  return (
    <div
      ref={wrapper}
      className={open ? 'jira-run jira-run-open' : 'jira-run'}
      data-state={state}
      // The card-press guard (`ui/CardPress.tsx`): a middle-click on the chip is nobody's, and must not reach the card's or row's own middle-click, which
      // opens the ticket page (spec §2.3); click and Enter/Space must not also open Detail.
      {...stopCardPress}
    >
      <span className={['ui-split', home === 'modal' ? null : 'ui-split-28', state === 'no-repo' || state === 'unread' ? 'ui-split-dashed' : null].filter(Boolean).join(' ')} title={title}>
        <button
          type="button"
          ref={button}
          className="ui-split-main"
          aria-label={`Run ${issue.key}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={state !== 'ready'}
          title={title}
          {...stopCardPress}
          onClick={(e) => {
            stopCardPress.onClick(e);
            setOpen((o) => !o);
          }}
        >
          <span className="ui-split-icon" aria-hidden="true">
            {state === 'live' ? <span className="jira-run-dot" /> : <Glyph name="play" />}
          </span>
          {state === 'live' ? (age === null ? 'Running' : `Running · ${age}`) : 'Run'}
          <Chevron dir={open ? 'up' : 'down'} />
        </button>
      </span>
      {open && state === 'ready' && config.state === 'ready' && (
        <Popover label="Run menu" width={MENU_WIDTH} anchor={button} onClose={() => setOpen(false)}>
          <RunPanel issue={issue} status={status} stored={config.skills} sessions={sessions} onPick={pick} />
        </Popover>
      )}
    </div>
  );
}

/**
 * A blocked chip's title for an issue, reused for a parent's rows so the two read alike (a parent's `live` names its own Run). `unread` here is the title
 * with no reason to give: the chip itself has one and says it (`jiraUnreadLine`), and an open panel's rows never reach it, since the panel needs the config.
 */
function blockTitle(state: 'unread' | 'no-repo' | 'live', issue: JiraIssue, status: RunStatus, sessions: JiraSessionsPayload | null): string {
  if (state === 'unread') return 'Jira settings have not loaded';
  if (state === 'no-repo') return `no repository mapped for ${issue.project.key} — Jira › Setup › Repositories`;
  return runBlockTitle(issue, status, sessions) ?? `a Run on ${issue.key} is not quiet yet`;
}

/** The skills list's floor (three rows) and the air kept between the panel and the foot of the box it hangs in. */
const SKILLS_MIN = 120;
const FOOT_AIR = 12;

/**
 * Caps the skills scroller so the open panel ends above the foot of the box it hangs in — the item modal (`.ui-modal`, which clips) when it is in one, and
 * the viewport always — never below `SKILLS_MIN`. `ui/Popover` measures nothing on purpose (its header); this list is what grows with the machine, so it is
 * this menu's to fit, and a stylesheet cannot: the modal shrink-wraps its content, so the room left under the chip is not a function of the viewport.
 * Written through CSSOM as `--jira-run-skills-max` (the CSP admits no `style=` in markup, and the stylesheet keeps its own 280 px ceiling over it). Re-fit
 * after every render — a `Run on` toggle or a parent's failure note moves the panel's height — and on resize; the old cap is dropped first so the list is
 * measured at its own height.
 */
function useFitSkills(list: RefObject<HTMLDivElement>): void {
  const fit = useRef<() => void>(() => undefined);
  fit.current = () => {
    const el = list.current;
    const panel = el?.closest('.ui-popover');
    if (!el || !panel) return;
    el.style.removeProperty('--jira-run-skills-max');
    const modal = el.closest('.ui-modal');
    const foot = Math.min(window.innerHeight, modal ? modal.getBoundingClientRect().bottom : Infinity) - FOOT_AIR;
    const over = panel.getBoundingClientRect().bottom - foot;
    if (over > 0) el.style.setProperty('--jira-run-skills-max', `${Math.max(SKILLS_MIN, el.clientHeight - over)}px`);
  };
  useLayoutEffect(() => fit.current());
  useEffect(() => {
    const onResize = (): void => fit.current();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
}

/**
 * The open menu's content — mounted only while the menu is open, which is what resets `Run on` to the sub-task on every open and keeps the parent read
 * (and its hold on the shared store) to the life of an open panel (header). `parentKey` is `null` on anything but a sub-task with a parent, and then the
 * hook asks nothing and the toggle does not draw.
 */
function RunPanel({
  issue,
  status,
  stored,
  sessions,
  onPick
}: {
  issue: JiraIssue;
  status: RunStatus;
  /** Every stored skill, both groups; the panel lists the run ones. */
  stored: readonly JiraSkill[];
  sessions: JiraSessionsPayload | null;
  onPick: (target: JiraIssue, action: JiraAction) => void;
}) {
  const parentKey = issue.type.subtask && issue.parent !== null ? issue.parent.key : null;
  const { read, ask } = useParentRead(parentKey);
  const [onParent, setOnParent] = useState(false);
  const skillsList = useRef<HTMLDivElement>(null);
  useFitSkills(skillsList);

  // What the rows act on, and why they cannot: `null` blocked means enabled. A parent row waits on the read and then gates on the PARENT's own chip state —
  // the sub-task's gate never applies to it, nor the parent's to the sub-task's rows (spec §4.2).
  let target: JiraIssue | null = issue;
  let blocked: string | null = null;
  if (onParent && parentKey !== null) {
    if (read.state === 'ready') {
      target = read.issue;
      const gate = runChipState(read.issue, status, sessions);
      if (gate !== 'ready') blocked = blockTitle(gate, read.issue, status, sessions);
    } else {
      target = null;
      blocked = read.state === 'failed' ? read.error : `loading ${parentKey}…`;
    }
  }

  const builtIns: MenuRow[] = [
    // With the parent picked the execute row names whose ticket it works (spec §4.2).
    { id: 'execute', action: 'execute', label: JIRA_BUILTIN_LABELS.execute, sub: onParent && parentKey !== null ? `Work ${parentKey} end to end` : 'Work the ticket end to end', glyph: 'play' },
    { id: 'context', action: 'context', label: JIRA_BUILTIN_LABELS.context, sub: 'A session, you drive', glyph: 'document' }
  ];
  const skills: MenuRow[] = stored
    .filter((k) => k.group === 'run')
    .map((k) => ({ id: k.id, action: { skill: k.id }, label: k.name, sub: skillCommand(k.prompt) ?? '', glyph: 'sparkle' }));
  const row = (r: MenuRow) => {
    return (
      <button
        key={r.id}
        type="button"
        className="jira-run-opt"
        title={blocked ?? r.label}
        disabled={target === null || blocked !== null}
        onClick={() => {
          if (target !== null && blocked === null) onPick(target, r.action);
        }}
      >
        <span className="jira-run-tile" aria-hidden="true">
          <Glyph name={r.glyph} />
        </span>
        <span className="jira-run-text">
          <span className="jira-run-label">{r.label}</span>
          {r.sub !== '' && (
            <span className="jira-run-sub" aria-hidden="true">
              {r.sub}
            </span>
          )}
        </span>
      </button>
    );
  };

  return (
    <>
      {parentKey !== null && (
        <>
          <div className="jira-run-head" aria-hidden="true">
            Run on
          </div>
          <div className="jira-run-target" role="group" aria-label="Run on">
            <button type="button" className="jira-run-target-seg" aria-pressed={!onParent} onClick={() => setOnParent(false)}>
              <span className="jira-run-target-key">{issue.key}</span>
              <span className="jira-run-target-sub">this sub-task</span>
            </button>
            <button
              type="button"
              className="jira-run-target-seg"
              aria-pressed={onParent}
              onClick={() => {
                // Every press asks: the first starts (or joins) the read, a press after a failure reads again and clears the note as it starts, and a press
                // with the parent already held answers from the store without a request.
                setOnParent(true);
                void ask();
              }}
            >
              <span className="jira-run-target-key">{parentKey}</span>
              <span className="jira-run-target-sub">{read.state === 'ready' ? `parent ${read.issue.type.name.toLowerCase()}` : 'parent'}</span>
            </button>
          </div>
          {onParent && read.state === 'failed' && <div className="jira-run-target-note">{read.error}</div>}
        </>
      )}
      <div className="jira-run-head">Built in</div>
      {builtIns.map(row)}
      {skills.length > 0 && (
        <>
          <div className="jira-run-head">Skills on this machine · {skills.length}</div>
          {/* The one part of the panel that grows with the machine, so the one part that scrolls (`.jira-run-skills`, fitted by `useFitSkills`). */}
          <div ref={skillsList} className="jira-run-skills">
            {skills.map(row)}
          </div>
        </>
      )}
      <hr className="jira-run-rule" />
      <div className="jira-run-note">Every choice opens the launch sheet first</div>
    </>
  );
}
