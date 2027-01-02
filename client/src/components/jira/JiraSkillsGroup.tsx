import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { useJiraContext } from '../../hooks/JiraContext';
import { REQUEST_IN_FLIGHT, useAction } from '../../hooks/useAction';
import { useDialogEscape } from '../../hooks/useDialogEscape';
import { useLastReadConfig } from '../../hooks/useLastReadConfig';
import { useMountedRef } from '../../hooks/useMountedRef';
import { EFFORT_OPTIONS, MODEL_OPTIONS } from '../../lib/agents';
import { skillCommand } from '../../lib/jira-actions';
import { jiraUnreadLine, type JiraFacts } from '../../lib/jira-config';
import { knownPair, pairLabel } from '../../lib/jira-model-effort';
import { JIRA_BUILTIN_LABELS, JIRA_SKILL_NAME_MAX_CHARS, JIRA_SKILL_PROMPT_MAX_CHARS } from '../../../../shared/types';
import type {
  JiraBuiltinModelKey,
  JiraBuiltinModelsRequest,
  JiraIdRequest,
  JiraSkill,
  JiraSkillGroup,
  JiraSkillOrderWrite,
  JiraSkillWrite
} from '../../../../shared/types';
import { Chevron } from '../ui/Chevron';
import { Chip } from '../ui/Chip';
import { Confirm } from '../ui/Confirm';
import { GlyphTile } from '../ui/GlyphTile';
import type { GlyphName } from '../ui/Glyphs';
import { Segmented } from '../ui/Segmented';
import { Select } from '../ui/Select';
import { SettingsErrorRow, SettingsGroup } from '../ui/SettingsRow';
import { postJiraSkillsWrite, type JiraSkillsWriteBodies } from '../../lib/jira-api';
import { JiraConfigRow } from './JiraConfigRow';

/**
 * The six names the server substitutes into a template (spec §6.4, and §5.4 for the last three, which carry the branch choice made on Run), in the order the
 * hint lists them. The ticket's text is not one: a skill reads it.
 */
const PLACEHOLDERS = ['{key}', '{url}', '{repo}', '{branch}', '{base}', '{worktree}'];

/**
 * What a review skill's template is told it can name (spec §3) — the mock's six, in its order. The run placeholders still fill in a review skill (one widened
 * regex on the server, not a second set), but the hint names only what is new to the group, as `Review-Skills.dc.html`'s `Fills in:` line does.
 */
const REVIEW_PLACEHOLDERS = ['{key}', '{mr.url}', '{mr.iid}', '{mr.source}', '{mr.target}', '{mr.project}'];

/** Per group, everything the card words differently (spec §Copy): the explainer under the switch (its `▾` is the menu's own `Chevron`, the one disclosure
 *  mark — `test/guards/chevrons.test.ts` bans the text triangle), the head, the add row's placeholders and the remove confirm's
 *  consequence — kept in one table so the two segments cannot drift into different shapes. */
const GROUP_COPY: Record<JiraSkillGroup, { explainer: ReactNode; head: string; name: string; prompt: string; stops: string }> = {
  run: {
    explainer: (
      <>
        Run skills show in a ticket's{' '}
        <b>
          Run <Chevron />
        </b>
        .
      </>
    ),
    head: 'Your run skills',
    name: 'Groom ticket',
    prompt: '/jira-groom {key}',
    stops: "A card's Run menu stops offering it."
  },
  review: {
    explainer: (
      <>
        Review skills show in an MR's{' '}
        <b>
          Review <Chevron />
        </b>{' '}
        and start on that MR's source branch, never a new one.
      </>
    ),
    head: 'Your review skills',
    name: 'Claude code review',
    prompt: '/code-review high {mr.url}',
    stops: "An MR's Review menu stops offering it."
  }
};

const GROUP_OPTIONS: { value: JiraSkillGroup; label: string }[] = [
  { value: 'run', label: 'Run' },
  { value: 'review', label: 'Review' }
];

/** The shared selects' options with `''` worded for what it IS here — no flag stored, so a launch falls back to Settings. A mapped copy: the shared constants
 *  the launch sheets draw keep their own `default` label. */
const PAIR_MODEL_OPTIONS = MODEL_OPTIONS.map((o) => (o.value === '' ? { ...o, label: 'Settings default' } : o));
const PAIR_EFFORT_OPTIONS = EFFORT_OPTIONS.map((o) => (o.value === '' ? { ...o, label: 'Settings default' } : o));

const ORDER_HINT = '↑↓ to reorder · order = menu order';

/** The two Run built-ins, as the Run menu words them (`JiraRunMenu`'s `builtIns`): label, sub-line, glyph. */
const BUILT_INS: { id: 'execute' | 'context'; label: string; sub: string; glyph: GlyphName }[] = [
  { id: 'execute', label: JIRA_BUILTIN_LABELS.execute, sub: 'Work the ticket end to end', glyph: 'play' },
  { id: 'context', label: JIRA_BUILTIN_LABELS.context, sub: 'A session, you drive', glyph: 'document' }
];

/** The card's subtitle, drawn with its list and with `JiraConfigRow` alike. */
const SCOPE = "this machine · the prompts a card's Run menu and an MR's Review menu can start a session with";

/**
 * Jira › Setup › Skills (Jira phase 5, spec §6.4; DESIGN.md §8.9.3, and §8.6 for the card language) — the named prompts a Jira card's `Run ▾` or an MR's
 * `Review ▾` can start a session with, beside the built-ins the board always has. It is the Jira settings' `skills` list, written by the server alone
 * (`POST /api/jira/skills`, `/skills/delete`, `/skills/order`).
 *
 * - **Run | Review** (2026-11-20 review-skills spec §2, mock `Review-Skills.dc.html`): a `Segmented` switch counts each group and shows ONE — Run on every
 *   mount, never persisted. Everything below it is that group's: an explainer, `Built in`, `Your run skills · N` / `Your review skills · N` (no head at
 *   zero; an empty Review says `No review skills yet.`), the order hint while the group has two or more, the rows, the add row, and the placeholder hint.
 *   One list holds both groups on the server; the card only filters it, so a run skill and a review skill can sit interleaved in the stored order.
 * - **The Run menu's rows** (restyle spec §4.4): a `GlyphTile` (play and document for the two built-ins, sparkle for a skill), the label over a command
 *   sub-line, then the row's model and effort as quiet text after it (`· opus · high`, `· Settings default`, a missing half `default`) — the pair the launch
 *   sheet preselects. There is no `default` badge or `Make default` chip any more: the pair is what a row says about itself. Under
 *   `Built in` come `Work it end to end` and `Open with the ticket loaded` — from `JIRA_BUILTIN_LABELS`, the one place those names live, so the
 *   menu and this card cannot disagree on a word (the launch sheet's tiles have shorter ones, `JIRA_BUILTIN_TILE_LABELS`); then `Your run skills · N`, the
 *   same grouping the menu draws. Review's one built-in is `Review bot`, the split's left half on an MR. Each of the three built-ins carries an `Edit` chip whose editor is the head and the two selects only
 *   (no name, template or group: those are code), saved through `POST /api/jira/builtin-models` — `null` for `Settings default`, both null deleting the entry.
 *   The former default-action setting is no longer read or written here.
 * - **A skill's row** keeps its `×`, which asks through `ui/Confirm` inline in its place — a skill is a name other people's `Run ▾` menus
 *   list, and the confirmation says what is lost — which menu stops offering it, per group — rather than "are you sure". Only one row
 *   asks at a time, and asking closes an open editor. The sub-line is the template's
 *   first word when it is a slash command (`skillCommand`, as the menu draws it) in a code span, the pair after it; the whole template is the row's title, for a long one.
 * - **↑ and ↓** (2026-11-17 skill-order spec) sit on every skill row before the `Edit` chip, never on a built-in — those stay pinned above. A click
 *   swaps the skill with its neighbour and sends the WHOLE order as `POST /api/jira/skills/order`; the server refuses (409) a set that is not exactly what it stores,
 *   so a stale tab cannot drop or invent a skill. The order is built from the DISTINCT ids, first occurrence winning, so a hand-duplicated id is sent once
 *   and its repeated row draws the same arrows as its first. The arrows move a skill WITHIN its group: the group's slice is permuted and written back
 *   into the slots that group holds, every other id keeping its own, so the route still gets the whole list. `↑` is disabled on the group's first skill, `↓`
 *   on its last, both while a write is in flight, while
 *   that row's remove `Confirm` is open, and after a landed move until `GET /api/jira` answers anew: `reload()` is not awaited and `busy` clears first, so
 *   without that wait a second click would act on the list drawn BEFORE the move — posting the stored order again or undoing it. The wait is on the `data`
 *   object on screen when the move's POST answered (not when it was sent, so a poll that landed mid-POST cannot end it early); a new object ends it, and so
 *   does a failed status read, so a failed reload cannot lock the arrows for good — unless the status was ALREADY unreadable when the move landed, in which
 *   case the error is not the reload's and the hold lasts until a read succeeds (`useJira`'s floor retry or a focus). `JiraReposGroup`'s #587 rule.
 * - **The add row**: a name field, a template textarea and `Add`, which stays disabled until both hold something after trim. The template is sent trimmed
 *   and otherwise as typed — placeholders are the SERVER's to expand, so this card holds no second parser to drift from it. It adds to the segment
 *   on screen (`group` in the body), and its placeholders are that group's example.
 *   A name or template past the server's limit (`skillLimitWhy`, #824) holds `Add` too, with the server's sentence under the two fields — the one case
 *   drawn, since a blank field explains itself. The editor's `Save` is held the same way.
 * - **`Edit`** opens `SkillEditor` in the row's place — inline, not the mock's sheet: a head naming the skill and `Esc cancels`, name (focused on open), template, a `Group` toggle, `Model` and `Effort` selects (first option `Settings default`, with the hint `preselected on Run · still
 *   changeable there`), `Save` / `Cancel`. Save is an
 *   update (the id keeps the skill's place); a group change moves it to the other segment, which the card does not follow. A refusal shows in the alert row
 *   and the editor stays. One editor at a time, and Escape cancels it through `useDialogEscape` (see `SkillEditor`) — except
 *   while a write is out, when Escape and the Run | Review switch are held as `Cancel` is: either would unmount the draft its refusal has to land on (#880).
 * - **Run's hint** names the six placeholders and says what the list does NOT do: a skill has to exist in the repo or the Claude install, and this list only
 *   names it. A second line says what the last three are: `{branch}` and `{base}` are the choice made on Run, `{worktree}` is the path the board EXPECTS the
 *   tree at — the one `jira.mjs worktree` prints, once the tree exists, is the one that counts. A template that points at nothing is refused by Claude when the
 *   session starts, not here — the card has no way to see a repo's skills. Review's one line is `Fills in:` with the mock's six — `{key}` and the
 *   five `{mr.*}` names.
 *
 * **Every landed write reloads `GET /api/jira`** and the card draws only what that says is stored, never its own optimistic copy, the rule
 * `JiraReposGroup` follows. A refusal (400 with the field's sentence, 404 for a skill another tab removed, 503 while the Jira settings cannot be read) is
 * shown under the add row in the server's words and changes nothing locally: the typed name and template stay in their fields, and a refused `×` removes
 * no row. A landed write reloads even if this page has gone (`reload` is the shell's, which outlives it), for the reason `JiraBoardSheet`'s save does.
 *
 * **While the settings store is down** the card keeps the list it last read under `JiraConfigRow`'s sentence (`useLastReadConfig`, #1025), so an open editor
 * and a half-typed skill stay. Everything that writes is held: `Save`, `Add`, `×` and its question's `Remove`, ↑ and ↓. The text fields are not.
 */
export function JiraSkillsGroup() {
  const { data, error: unreadable, reload } = useJiraContext();
  const { config, stale: storeDown } = useLastReadConfig();
  const mounted = useMountedRef();
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [asking, setAsking] = useState<string | null>(null);
  // The segment on screen. Local and per-render, never persisted — like the Delivery tab's fold (spec §2): the card opens on Run every time.
  const [shown, setShown] = useState<JiraSkillGroup>('run');
  // The ROW KEY whose editor is open, not the skill id: a hand-duplicated id draws two rows, and keying on the id would open an editor in both.
  const [editing, setEditing] = useState<string | null>(null);
  // `useAction`'s guard (#822; the card wrote the same guard by hand before): a second click dispatched before React re-renders would POST again — and each
  // POST mints its own `s_` id, so the result is two identical skills. One guard serves Add, Save, `×` and ↑/↓ alike, as one `busy` does.
  const { busy, error, run, clearError } = useAction();
  // The `data` object on screen when the last move LANDED, and whether the status was readable then. While the context still holds that very object the
  // reload has not answered, and the list drawn is the pre-move one — see the header's ↑/↓ bullet. `latest` is the latest render's, read when the order POST
  // answers rather than when it was sent, so a `useJira` poll that landed mid-POST does not end the hold before the reload the move triggers has answered.
  // A failed read ends the hold only when the status was readable at landing: `useJira` keeps `error` set until a read succeeds, so an error that PREDATES
  // the move is not the reload failing, and letting it through would reopen the race exactly while the status is flaky. `JiraReposGroup`'s #587 shape.
  const [movedAgainst, setMovedAgainst] = useState<{ data: JiraFacts | null; readable: boolean } | null>(null);
  const latest = useRef({ data, readable: !unreadable });
  latest.current = { data, readable: !unreadable };

  // Skills never read are not no skills (#916): the row alone, with no built-in pair, no count and no add row to save over a list nobody can see.
  if (config.state !== 'ready') {
    return (
      <SettingsGroup title="Skills" scope={SCOPE}>
        <JiraConfigRow config={config} />
      </SettingsGroup>
    );
  }
  const { skills, builtinModels } = config;
  // What a control that writes waits on; a text field waits on `busy` alone.
  const held = busy || storeDown !== null;
  // The same wait as a sentence, for the remove question, whose accept stays reachable and says why it does nothing (`Confirm`'s `held`, #1043).
  const heldReason =
    storeDown === null ? (busy ? REQUEST_IN_FLIGHT : null) : storeDown.state === 'unreadable' ? jiraUnreadLine(storeDown.reason) : 'loading the Jira settings';
  const limit = skillLimitWhy(name, prompt);
  const ready = name.trim() !== '' && prompt.trim() !== '' && limit === null;
  const order = [...new Set(skills.map((k) => k.id))];
  // Each distinct id's group, its FIRST row's — the same first-occurrence rule `order` follows, so a hand-duplicated id is one slot in one group.
  const groupOf = new Map<string, JiraSkillGroup>();
  for (const k of skills) if (!groupOf.has(k.id)) groupOf.set(k.id, k.group === 'review' ? 'review' : 'run');
  const slice = order.filter((id) => groupOf.get(id) === shown);
  const counts = { run: skills.filter((k) => k.group !== 'review').length, review: skills.filter((k) => k.group === 'review').length };
  const copy = GROUP_COPY[shown];
  const stale = movedAgainst !== null && data === movedAgainst.data && !(unreadable && movedAgainst.readable);

  /**
   * POST one write through the card's one `useAction`; the sentence for a refusal goes in the card's alert row. `onLanded` runs when the server stored it and
   * the card is still mounted, before `busy` clears and in the same batch of updates, so no frame draws the arrows enabled and unheld. Add, Save and `×`
   * pass one to reset what was typed; only `move()`'s records a hold, since only it posts a list derived from what is drawn. Answers whether the write
   * started: `false` when another of the card's is still out.
   */
  function write<P extends keyof JiraSkillsWriteBodies>(path: P, body: JiraSkillsWriteBodies[P], fallback: string, onLanded?: () => void): boolean {
    return run(() => postJiraSkillsWrite(path, body, fallback), {
      onSuccess: () => {
        if (mounted.current) onLanded?.();
        reload();
      }
    });
  }

  function add(): void {
    if (held || !ready) return;
    // `group` is the segment on screen: the add row sits under one group and adds to it (spec §2).
    const body = { name: name.trim(), prompt: prompt.trim(), group: shown } satisfies JiraSkillWrite;
    write('skills', body, 'the skill was not saved', () => {
      setName('');
      setPrompt('');
    });
  }

  /** An update: the id makes the server keep the skill's place in the list, and a changed `group` moves it to the other segment — which this card does not
   *  follow (spec §2), so the editor closes on a segment that no longer draws the row. A refusal leaves the editor open with what was typed. */
  function save(skill: JiraSkill, draft: { name: string; prompt: string; group: JiraSkillGroup; model: string; effort: string }): void {
    // `Settings default` is `''`, which stays OUT of the body: absent and `''` both mean unset to the server, and an update that omits the key clears it.
    const body = {
      id: skill.id,
      name: draft.name.trim(),
      prompt: draft.prompt.trim(),
      group: draft.group,
      ...(draft.model !== '' ? { model: draft.model } : {}),
      ...(draft.effort !== '' ? { effort: draft.effort } : {})
    } satisfies JiraSkillWrite;
    write('skills', body, 'the skill was not saved', () => setEditing(null));
  }

  /** A built-in's pair: `Settings default` goes as `null`, and the server deletes the entry when both are. The same `write()` as the skill routes, so a landed
   *  save reloads the status and the sub-line follows what is stored. */
  function saveBuiltin(builtin: JiraBuiltinModelKey, draft: { model: string; effort: string }): void {
    const body: JiraBuiltinModelsRequest = {
      builtin,
      model: draft.model || null,
      effort: draft.effort || null
    };
    write('builtin-models', body, 'the model and effort were not saved', () => setEditing(null));
  }

  function remove(skill: JiraSkill): void {
    // A Remove the guard dropped was not sent, so its question stays (#1043).
    if (write('skills/delete', { id: skill.id } satisfies JiraIdRequest, 'the skill was not removed')) setAsking(null);
  }

  /**
   * Swap skill `id` with its neighbour `by` places away WITHIN the shown group and store the whole order. The route takes every id the server stores, so the
   * group's permuted slice is written back into the slots the group already holds and every other group's id keeps its slot — run A, review R1, run B,
   * review R2 with ↓ on R1 posts A, R2, B, R1.
   */
  function move(id: string, by: -1 | 1): void {
    const at = slice.indexOf(id);
    const to = at + by;
    if (at < 0 || to < 0 || to >= slice.length) return;
    const permuted = [...slice];
    [permuted[at], permuted[to]] = [permuted[to], permuted[at]];
    let next = 0;
    const ids = order.map((x) => (groupOf.get(x) === shown ? permuted[next++] : x));
    // The hold is recorded from `latest` when the POST ANSWERS, not from the `data` this render captured when it was sent — see `movedAgainst`.
    write('skills/order', { ids } satisfies JiraSkillOrderWrite, 'the order was not saved', () => setMovedAgainst(latest.current));
  }

  /** The ↑/↓ pair for one skill row; a repeated id gets its first row's pair, since both act on the same place in the group's slice. */
  function arrows(skill: JiraSkill): ReactNode {
    const at = slice.indexOf(skill.id);
    const locked = held || stale || asking === skill.id;
    return (
      <span className="jira-setup-move">
        <Chip variant="flat" size={28} aria-label={`Move ${skill.name} up`} disabled={locked || at <= 0} onClick={() => move(skill.id, -1)}>
          ↑
        </Chip>
        <Chip
          variant="flat"
          size={28}
          aria-label={`Move ${skill.name} down`}
          disabled={locked || at >= slice.length - 1}
          onClick={() => move(skill.id, 1)}
        >
          ↓
        </Chip>
      </span>
    );
  }

  /**
   * Close the open editor without a save, and the alert row with it: the row may hold that editor's refusal, and with the editor gone it would speak about
   * nothing on screen (#1141: the segment switch and × closed the editor alone). A LANDED save closes its editor itself; `run` cleared the row as it left.
   */
  function closeEditor(): void {
    setEditing(null);
    clearError();
  }

  /** Switch segment. An open editor or remove question belongs to a row the other segment does not draw, so both close rather than wait off screen. */
  function show(group: JiraSkillGroup): void {
    setShown(group);
    closeEditor();
    setAsking(null);
  }

  /**
   * One row in the Run menu's shape: tile, label, a sub-line, the leading chips and the trailing one. The sub-line is `sub` (the command in a code span for a
   * skill, prose for a built-in) and then `pair`, the row's model and effort as quiet text — a separate span, so the code span stays the command alone.
   */
  function row(
    key: string,
    label: string,
    sub: string,
    glyph: GlyphName,
    pair: { model?: string; effort?: string },
    { title, leading, trailing, code = false }: { title?: string; leading?: ReactNode; trailing?: ReactNode; code?: boolean } = {}
  ) {
    const pairText = pairLabel(pair);
    return (
      <div key={key} className="set-row jira-setup-skill" title={title}>
        <GlyphTile glyph={glyph} tone="neutral" />
        <span className="jira-run-text">
          <span className="jira-run-label">{label}</span>
          <span className="jira-run-sub">
            {sub !== '' && <span className={code ? 'jira-setup-code' : undefined}>{sub}</span>}
            <span>{sub !== '' ? ` · ${pairText}` : pairText}</span>
          </span>
        </span>
        {leading}
        {trailing}
      </div>
    );
  }

  /** The `Edit` chip of a built-in row, or its editor in the row's place. */
  function builtinRow(id: JiraBuiltinModelKey, label: string, sub: string, glyph: GlyphName): ReactNode {
    const editKey = `builtin:${id}`;
    const pair = builtinModels[id] ?? {};
    if (editing === editKey) {
      return (
        <ModelEffortEditor
          key={editKey}
          title={label}
          initial={pair}
          busy={busy}
          held={held}
          onSave={(draft) => saveBuiltin(id, draft)}
          onCancel={closeEditor}
        />
      );
    }
    const leading = (
      <Chip
        variant="flat"
        size={28}
        aria-label={`Edit ${label}`}
        disabled={busy}
        onClick={() => {
          setAsking(null);
          setEditing(editKey);
          clearError();
        }}
      >
        Edit
      </Chip>
    );
    return row(editKey, label, sub, glyph, pair, { leading });
  }

  const shownRows = skills.flatMap((skill, i) => {
    if ((skill.group === 'review' ? 'review' : 'run') !== shown) return [];
    // A hand-duplicated id would give two rows one key; the repeat is keyed by its index, the first keeps the id.
    const key = skills.findIndex((k) => k.id === skill.id) === i ? skill.id : `${skill.id}#${i}`;
    if (editing === key) {
      return [
        <SkillEditor
          key={key}
          skill={skill}
          busy={busy}
          held={held}
          onSave={(draft) => save(skill, draft)}
          onCancel={closeEditor}
        />
      ];
    }
    const trailing =
      asking === skill.id ? (
        <Confirm
          label={`Remove ${skill.name}`}
          acceptLabel="Remove"
          dismissLabel="Keep"
          testId={`jira-skill-delete-${skill.id}`}
          onAccept={() => remove(skill)}
          onDismiss={() => setAsking(null)}
          held={heldReason}
        >
          Remove {skill.name}? {copy.stops}
        </Confirm>
      ) : (
        <button
          type="button"
          className="jira-setup-x"
          aria-label={`Remove ${skill.name}`}
          disabled={held}
          onClick={() => {
            // One open thing per card: the question replaces any editor, as opening an editor replaces the question.
            closeEditor();
            setAsking(skill.id);
          }}
        >
          ×
        </button>
      );
    const leading = (
      <>
        {arrows(skill)}
        <Chip
          variant="flat"
          size={28}
          aria-label={`Edit ${skill.name}`}
          disabled={busy}
          onClick={() => {
            // A refusal left by the previous editor would otherwise read as this one's.
            setAsking(null);
            setEditing(key);
            clearError();
          }}
        >
          Edit
        </Chip>
      </>
    );
    return [
      row(key, skill.name, skillCommand(skill.prompt) ?? '', 'sparkle', skill, {
        title: skill.prompt,
        leading,
        trailing,
        code: true
      })
    ];
  });

  return (
    <SettingsGroup title="Skills" scope={SCOPE}>
      {storeDown !== null && <JiraConfigRow config={storeDown} />}
      <div className="set-row">
        <Segmented
          skin="pill"
          label="Skill group"
          value={shown}
          options={GROUP_OPTIONS.map((o) => ({ value: o.value, label: o.label, count: counts[o.value] }))}
          disabled={busy}
          onChange={show}
        />
      </div>
      <div className="set-row">
        <span className="set-hint">{copy.explainer}</span>
      </div>
      <div className="jira-run-head">Built in</div>
      {shown === 'run'
        ? BUILT_INS.map((r) => builtinRow(r.id, r.label, r.sub, r.glyph))
        : builtinRow('review', 'Review bot', 'request a review, or fix what it found', 'robot')}
      {shownRows.length > 0 ? (
        <div className="jira-run-head jira-skill-head">
          <span>
            {copy.head} · {shownRows.length}
          </span>
          {slice.length >= 2 && <span className="jira-skill-order-hint">{ORDER_HINT}</span>}
        </div>
      ) : (
        shown === 'review' && (
          <div className="set-row">
            <span className="set-hint">No review skills yet.</span>
          </div>
        )
      )}
      {shownRows}
      <div className="set-row set-row-stacked jira-skill-add">
        <input
          className="set-text jira-skill-add-name"
          type="text"
          aria-label="Skill name"
          placeholder={copy.name}
          maxLength={JIRA_SKILL_NAME_MAX_CHARS}
          value={name}
          disabled={busy}
          onChange={(e) => setName(e.target.value)}
        />
        <textarea
          className="sheet-prompt jira-skill-add-prompt"
          aria-label="Skill prompt template"
          placeholder={copy.prompt}
          rows={3}
          value={prompt}
          disabled={busy}
          onChange={(e) => setPrompt(e.target.value)}
        />
        {limit !== null && <span className="set-error">{limit}</span>}
        <Chip size={28} disabled={held || !ready} onClick={add}>
          Add
        </Chip>
      </div>
      {error !== null && (
        <SettingsErrorRow>{error}</SettingsErrorRow>
      )}
      {shown === 'run' ? (
        <>
          <div className="set-row">
            <span className="set-hint">
              placeholders:{' '}
              {PLACEHOLDERS.map((p, i) => (
                <span key={p}>
                  {i > 0 && ', '}
                  <code>{p}</code>
                </span>
              ))}
              {' · '}a template without <code>{'{key}'}</code> gets the ticket key on a line after it · a skill has to exist in the repo or the Claude
              install; this list only names it
            </span>
          </div>
          <div className="set-row">
            <span className="set-hint">
              <code>{'{branch}'}</code>, <code>{'{base}'}</code>, <code>{'{worktree}'}</code> — the branch and base chosen on Run;{' '}
              <code>{'{worktree}'}</code> is the expected path; the one <code>jira.mjs worktree</code> prints wins
            </span>
          </div>
        </>
      ) : (
        <div className="set-row">
          <span className="set-hint">
            Fills in:{' '}
            {REVIEW_PLACEHOLDERS.map((p, i) => (
              <span key={p}>
                {i > 0 && ', '}
                <code>{p}</code>
              </span>
            ))}
            {' · '}a template without <code>{'{key}'}</code> gets the ticket key on a line after it
          </span>
        </div>
      )}
    </SettingsGroup>
  );
}

/**
 * The two length rules `parseSkillWrite` applies (#824), in the server's own words, so `Add` and `Save` are held before the 400 rather than after it. Trimmed,
 * because the card sends the trimmed text and the server measures what it is sent. That is also why only the name inputs carry a `maxLength` and the template
 * boxes do not: `maxLength` counts the raw text, so it would refuse a template that fits once its trailing newline goes, and it cuts a long paste short
 * without a word. A blank field is not a limit: it holds the button through `ready` and draws no sentence.
 */
function skillLimitWhy(name: string, prompt: string): string | null {
  if (name.trim().length > JIRA_SKILL_NAME_MAX_CHARS) return `name must be 1–${JIRA_SKILL_NAME_MAX_CHARS} characters`;
  if (prompt.trim().length > JIRA_SKILL_PROMPT_MAX_CHARS) return `prompt must be 1–${JIRA_SKILL_PROMPT_MAX_CHARS} characters`;
  return null;
}

/**
 * The inline editor (spec §2 — inline, not the mock's sheet): drawn in place of the row it edits, the add row's two fields pre-filled, a `Group` toggle with
 * Review's sub-line while Review is pressed, the `Model` and `Effort` selects, then `Save` / `Cancel`. Its own component so its draft lives and dies with it — a cancelled edit leaves nothing
 * behind for the next one — and so `useDialogEscape` is called exactly while it is open: Escape has one owner (bug-23), and this editor joins the stack as
 * `ui/Confirm` does, a non-dialog entry with no listener of its own, cancelling itself and nothing under it. While `busy` its close does nothing, so the press
 * is absorbed and the draft is still there for a refusal (#880). `held` is `busy` or the settings store being down (#1025), and holds `Save` alone.
 */
function SkillEditor({
  skill,
  busy,
  held,
  onSave,
  onCancel
}: {
  skill: JiraSkill;
  busy: boolean;
  held: boolean;
  onSave: (draft: { name: string; prompt: string; group: JiraSkillGroup; model: string; effort: string }) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(skill.name);
  const [prompt, setPrompt] = useState(skill.prompt);
  const [group, setGroup] = useState<JiraSkillGroup>(skill.group === 'review' ? 'review' : 'run');
  const [pair, setPair] = useState(() => knownPair(skill));
  useDialogEscape(busy ? () => undefined : onCancel);
  // Focus lands in the editor on open, so a keyboard user is already inside it (Escape works from the first keypress) and the page does not stay put on a
  // button that no longer exists.
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    nameRef.current?.focus();
  }, []);
  const limit = skillLimitWhy(name, prompt);
  const ready = name.trim() !== '' && prompt.trim() !== '' && limit === null;
  return (
    <div className="set-row set-row-stacked jira-skill-add jira-skill-edit">
      {/* The row this editor replaced said which skill it was; without a head the editor read as an anonymous form that had pushed the list around, and
          nothing said how to leave it (2026-11-20). `skill.name` is the STORED name, not the draft, so the head does not rewrite itself as one types. */}
      <div className="jira-skill-edit-head">
        <span className="jira-skill-edit-title">Editing {skill.name}</span>
        <span className="set-hint">Esc cancels</span>
      </div>
      <input
        ref={nameRef}
        className="set-text jira-skill-add-name"
        type="text"
        aria-label="Edited skill name"
        maxLength={JIRA_SKILL_NAME_MAX_CHARS}
        value={name}
        disabled={busy}
        onChange={(e) => setName(e.target.value)}
      />
      <textarea
        className="sheet-prompt jira-skill-add-prompt"
        aria-label="Edited skill prompt template"
        rows={3}
        value={prompt}
        disabled={busy}
        onChange={(e) => setPrompt(e.target.value)}
      />
      {limit !== null && <span className="set-error">{limit}</span>}
      <div className="jira-skill-edit-group">
        <span className="jira-setup-field-name">Group</span>
        <Segmented skin="pill" label="Group" value={group} options={GROUP_OPTIONS} disabled={busy} onChange={setGroup} />
        {group === 'review' && <span className="set-hint">Review: shows on an open MR, works on its source branch</span>}
      </div>
      <ModelEffortFields pair={pair} busy={busy} onChange={setPair} />
      <div className="jira-skill-edit-actions">
        <Chip variant="ink" size={28} disabled={held || !ready} onClick={() => onSave({ name, prompt, group, ...pair })}>
          Save
        </Chip>
        <Chip size={28} disabled={busy} onClick={onCancel}>
          Cancel
        </Chip>
      </div>
    </div>
  );
}

/**
 * The two selects and their hint, shared by the skill editor and the built-in editor so the pair reads the same wherever it is set. `Settings default` is `''`
 * and means "store nothing"; the hint says what the pair is FOR — the launch sheet preselects it, and the reader can still change it there.
 */
function ModelEffortFields({
  pair,
  busy,
  onChange
}: {
  pair: { model: string; effort: string };
  busy: boolean;
  onChange: (pair: { model: string; effort: string }) => void;
}) {
  return (
    <div className="jira-skill-edit-group">
      <span className="jira-setup-field-name">Model</span>
      <Select label="Model" value={pair.model} options={PAIR_MODEL_OPTIONS} disabled={busy} onChange={(model) => onChange({ ...pair, model })} />
      <span className="jira-setup-field-name">Effort</span>
      <Select label="Effort" value={pair.effort} options={PAIR_EFFORT_OPTIONS} disabled={busy} onChange={(effort) => onChange({ ...pair, effort })} />
      <span className="set-hint">preselected on Run · still changeable there</span>
    </div>
  );
}

/**
 * A built-in's editor: the skill editor's head (`Editing <label>`, `Esc cancels`), then the two selects and `Save` / `Cancel` — no name, template or group, since
 * a built-in's wording and place are code. The editor's one Escape owner is the `useDialogEscape` call here, as in `SkillEditor`, held while
 * `busy` in the same way, and `held` holds its `Save` as there: only one editor is ever open.
 */
function ModelEffortEditor({
  title,
  initial,
  busy,
  held,
  onSave,
  onCancel
}: {
  title: string;
  initial: { model?: string; effort?: string };
  busy: boolean;
  held: boolean;
  onSave: (draft: { model: string; effort: string }) => void;
  onCancel: () => void;
}) {
  const [pair, setPair] = useState(() => knownPair(initial));
  useDialogEscape(busy ? () => undefined : onCancel);
  return (
    <div className="set-row set-row-stacked jira-skill-add jira-skill-edit">
      <div className="jira-skill-edit-head">
        <span className="jira-skill-edit-title">Editing {title}</span>
        <span className="set-hint">Esc cancels</span>
      </div>
      <ModelEffortFields pair={pair} busy={busy} onChange={setPair} />
      <div className="jira-skill-edit-actions">
        <Chip variant="ink" size={28} disabled={held} onClick={() => onSave(pair)}>
          Save
        </Chip>
        <Chip size={28} disabled={busy} onClick={onCancel}>
          Cancel
        </Chip>
      </div>
    </div>
  );
}
