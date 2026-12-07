/**
 * settings.ts — the per-device settings behind the Settings section.
 *
 * Everything here lives in `localStorage['backlog-manager.settings']` and never
 * reaches the server. That is the design, not laziness: a phone propped on the
 * desk wants the light theme and a larger text scale; the laptop wants the dark
 * one at 100%. Sharing them would make one device wrong.
 *
 * ⚠️ Keep this object FLAT. `usePersistedState` shallow-merges a stored value
 * over the defaults (`{ ...fallback, ...parsed }`), which is one level deep — a
 * nested object written by an older release would never gain a newly-added inner
 * field's default.
 */

import { EFFORTS, MODELS, PERMISSION_LADDER } from '../../../shared/agent';
import { EXECUTE_FINISHES, MERGE_MODES, QUESTION_MODES, type ExecuteFinish, type MergeMode, type PermissionMode, type QuestionMode } from '../../../shared/types';
import { SECTIONS, type Section } from './sections';

export const THEMES = [
  { id: 'daylight', label: 'Daylight', hint: 'the reference light board — warm grey, white cards, green ramp' },
  { id: 'midnight', label: 'Midnight Radar', hint: 'the original — deep navy scope room' },
  { id: 'graphite', label: 'Graphite', hint: 'neutral dark, no blue cast' },
  { id: 'amber', label: 'Amber CRT', hint: 'black glass and amber phosphor' },
  { id: 'nightshift', label: 'Nightshift', hint: 'deep green radar scope' }
] as const;

export type ThemeId = (typeof THEMES)[number]['id'];
export type Density = 'comfortable' | 'compact';
/**
 * Which section opens on load. `last` restores whatever you were on, which is
 * the default because a board you come back to should still be showing the
 * backlog you left. Built on `Section` rather than a parallel string union so a
 * section added to the rail cannot be silently missing here.
 */
export type Landing = Section | 'last';

/**
 * Which of Settings' three pages is showing: `local` is everything in this
 * browser's localStorage, `shared` is what the API reads off the host — the
 * watchdog's settings file and the environment the server was started with — and
 * `dashboards` is the machines a launch can run on (`dashboards.json` on the API
 * host, plus each machine's health and usage). Dashboards is a page of its own
 * rather than a Shared card because its list, its selection and its detail need
 * the whole width, and it is host-backed like Shared, so its scope pill reads the same.
 *
 * A setting rather than a module-level store like `useRunsMode`, because both
 * readers — the rail's tree and `SettingsView` itself — already sit inside
 * `SettingsProvider`, so a second store beside the context would be a second
 * mechanism for no gain. Per device because it is a VIEW POSITION and not a
 * preference about the work: the laptop left on Dashboards and the phone opening
 * on General cost nothing and mean nothing to each other.
 */
export type SettingsScope = 'general' | 'dashboards';

/**
 * The page's measure. `fixed` keeps the drawn one (820 px, or 1280 px for
 * `.wrap.wide`); `full` drops the cap so a section spans the window.
 *
 * Per device for the plainest reason any setting here has: the measure that
 * reads well is a property of the screen in front of you, and a 34" monitor
 * and a phone have no business agreeing about it.
 */
export type ContentWidth = 'fixed' | 'full';

/**
 * A preselected launch flag, or `''` for "send no flag and let the `claude` CLI
 * decide". Not a union of MODELS' members: `MODELS` is a `readonly string[]`
 * here (shared/agent.ts keeps it that way on purpose, so an unknown name costs
 * the flag rather than failing to compile), so there is no literal union to
 * derive. `clampSettings` is what actually enforces membership at runtime,
 * which is the check that matters for a value read back out of localStorage.
 */
export type DispatchDefault = string;

export interface Settings {
  theme: ThemeId;
  /** Spacing only — never a colour, never a font size, so it composes with every theme. */
  density: Density;
  /** Percent. Applied as a `zoom` factor on `.shell`. */
  fontScale: number;
  landing: Landing;
  /**
   * Where *this device* reaches ../claude-agents-dashboard, used only to build
   * the link to a launched session. Per-device because it genuinely differs:
   * the laptop reaches it on loopback, the phone on a tailnet name. The API's
   * own outbound call uses BM_AGENTS_URL server-side and never this.
   */
  linkBase: string;
  /**
   * Preselected in the launch sheet's model picker; `''` leaves it on
   * "default". Copied from the dashboard's own `spawnDefaultModel`, and
   * per-device for the same reason everything else here is: the laptop that
   * runs the long executes and the phone that fires off quick grooms do not
   * want the same answer.
   *
   * This is NOT the launch sheet remembering your last pick — that was
   * rejected outright, because a sticky `max` from last week quietly spending
   * on a trivial groom is exactly what a per-launch control exists to prevent.
   * A default you set once in Settings, and can see there, is the opposite
   * arrangement: nothing changes it behind your back, and the sheet still lets
   * you override it per launch.
   */
  dispatchDefaultModel: DispatchDefault;
  /** Same as `dispatchDefaultModel`, for the effort picker. */
  dispatchDefaultEffort: DispatchDefault;
  /**
   * Preselected in the orchestrate sheet's merge-mode picker (Task 8);
   * overridable for that one launch. Same reasoning as `dispatchDefaultModel`
   * above, and the same rejection of the alternative: this is a default you
   * set once in Settings and can see there, never the sheet remembering the
   * last run's pick.
   *
   * `'merge'` is the default — it is what every existing run does — so a
   * board that has never touched this setting keeps behaving exactly as it
   * does today. Unlike `dispatchDefaultModel`/`dispatchDefaultEffort`, there
   * is no `''`/"CLI default" extra state: `MergeMode` is already a closed
   * three-member enum (`merge`, `branch`, `pr`) with no absent-flag reading,
   * so the picker always shows one of its real members.
   */
  orchestrateDefaultMergeMode: MergeMode;
  /**
   * Preselected in the orchestrate sheet's question-mode picker;
   * overridable for that one launch, exactly like the merge-mode default
   * above and for the same reasons.
   *
   * `'park'` is the default — it is what every run did before the mode
   * existed — so a board that has never touched this setting keeps behaving
   * exactly as it does today. Like `orchestrateDefaultMergeMode` and unlike
   * `dispatchDefaultModel`/`dispatchDefaultEffort`, there is no `''`/"CLI
   * default" third state: `QuestionMode` is a closed two-member enum and
   * every run has some behaviour here whether or not anyone chose it, so
   * there is no absent-flag reading for a blank option to represent.
   */
  orchestrateDefaultQuestionMode: QuestionMode;
  /**
   * Preselected in the board's `execute` launch sheet's Finish select; overridable for that one launch. The same shape as `orchestrateDefaultMergeMode`
   * above, for the same reasons: a default you set once in a row you can read, never the sheet remembering the last launch's pick.
   *
   * `'in-place'` is the default — it is what every execute did before the picker existed — so a board that has never touched this setting keeps
   * behaving exactly as it does today. Like the merge-mode default there is no blank third state: `ExecuteFinish` is a closed two-member enum and every
   * launch finishes one way or the other. No base is stored beside it: a base is a fact about one repository's branches, and the sheet seeds `'main'`
   * every open.
   */
  executeDefaultFinish: ExecuteFinish;
  /**
   * Preselected in the board's `groom` launch sheet's Finish select; the same closed `ExecuteFinish` enum and the same reasons as `executeDefaultFinish`
   * above. `'in-place'` is today's groom (it writes the spec and plan to disk and commits nothing), so a board that never touches this keeps behaving as it
   * does.
   */
  groomDefaultFinish: ExecuteFinish;
  /**
   * Preselects Auto-merge on a PR launch (groom or execute). A boolean with no third state: off is today's behaviour, where a PR is opened and never merged by
   * this app. The stored value only SEEDS the sheet; whether GitHub will really arm the merge is the repo's setting, read at launch.
   */
  prAutoMergeDefault: boolean;
  /**
   * Preselects Fix on a PR launch. Fix only has meaning once auto-merge is on, so Settings disables its row while `prAutoMergeDefault` is off — but turning
   * auto-merge off does not rewrite this value, and the clamp does not reconcile the pair. The stored value is inert while the row is disabled, and the launch
   * sheet (not this file) resolves the two, seeding Fix off whenever auto-merge starts off.
   */
  prFixDefault: boolean;
  /**
   * Preselects "auto-merge if low-risk" on an execute PR launch. The alternative to Auto-merge, not a refinement of it, so unlike `prFixDefault` it is never
   * disabled by `prAutoMergeDefault`: the sheet draws it on and disabled while Auto-merge is on, and keeps its own value underneath. A boolean, default off;
   * the stored value only seeds the sheet.
   */
  prLowRiskAutoMergeDefault: boolean;
  /**
   * Days. How long an open item may go untouched before it leaves the Board
   * for Archive (`client/src/lib/item-stale.ts`).
   *
   * A client setting rather than a server one, and per-device like everything
   * else here, because Board-versus-Archive is a VIEW decision: the server
   * already returns the whole corpus and the split is drawn over it here. It
   * writes nothing to any item file, so two devices disagreeing about the
   * window costs nothing but two different readings of the same store —
   * which is the point, since the phone glancing at what is live this week
   * and the laptop planning a quarter want different answers.
   */
  staleDays: number;
  /** Which Settings page is showing. See `SettingsScope` for why this is a setting and why it is per device. */
  settingsScope: SettingsScope;
  /** Whether a section is capped at its drawn measure or spans the window. See `ContentWidth`. */
  contentWidth: ContentWidth;
  /**
   * What the Jira launch sheet's Action starts on (Jira phase 5, spec §2): `execute`, `context` or a skill id (`s_` and eight hex digits). Seeds the
   * sheet and is never the last launch's pick — the same arrangement, and the same rejection of its alternative, as `dispatchDefaultModel` above.
   *
   * Per device because the laptop that works tickets end to end and the phone that opens one to read are two different defaults, but a plain string
   * rather than a union: which skill ids exist is a fact about the MACHINE (`jira.json`) and is known only where `GET /api/jira` has been read, so this
   * clamp cannot validate membership. `resolveJiraAction(setting, skills)` in `lib/jira-actions.ts` is what reads a stale id as `execute`, at the place that holds
   * the list — and it reads it without rewriting this value, so a skill that comes back (a re-add cannot, ids are minted, but a second tab's
   * `jira.json` can) is still the default.
   */
  jiraDefaultAction: string;
  /**
   * What the Jira launch sheet's Permissions select starts on: `''` is "per action" — `defaultModeFor`'s own ladder, `context` in `plan` and everything else
   * in `acceptEdits` — and a mode is that mode for EVERY action, `context` included (asked for that way: a reader who launches in `auto` wants it on a
   * read-only look too). Seeds the sheet only; a pick in the sheet still wins for that launch, and is never written back here.
   *
   * Per device like `jiraDefaultAction`, and stored unclamped by the ceiling: the ceiling is the host's (`SPAWN_MAX_PERMISSION`) and can move under a stored
   * pick, so the sheet clamps at render (`clampMode`) and a raised ceiling gives the stored mode back. The board's own `LaunchSheet` does not read this —
   * its mode still comes from the plan's `defaultMode`.
   */
  jiraDefaultPermission: JiraDefaultPermission;
}

/** `''` is per action; see `Settings.jiraDefaultPermission`. */
export type JiraDefaultPermission = '' | PermissionMode;
export const JIRA_DEFAULT_PERMISSIONS: readonly JiraDefaultPermission[] = ['', ...PERMISSION_LADDER];

export const DEFAULT_SETTINGS: Settings = {
  theme: 'daylight',
  density: 'comfortable',
  fontScale: 100,
  landing: 'last',
  linkBase: 'http://127.0.0.1:5174',
  dispatchDefaultModel: '',
  dispatchDefaultEffort: '',
  orchestrateDefaultMergeMode: 'merge',
  orchestrateDefaultQuestionMode: 'park',
  executeDefaultFinish: 'in-place',
  groomDefaultFinish: 'in-place',
  prAutoMergeDefault: false,
  prFixDefault: false,
  prLowRiskAutoMergeDefault: false,
  staleDays: 30,
  settingsScope: 'general',
  contentWidth: 'fixed',
  jiraDefaultAction: 'execute',
  jiraDefaultPermission: ''
};

/**
 * Allowed ranges.
 *
 * `fontScale` is ours alone: nothing outside this app reads it, so the bounds
 * only have to keep `.shell{zoom}` in a range the layout survives. Wider than
 * the stops below on purpose — a value typed into localStorage by hand is worth
 * honouring rather than snapping.
 */
export const LIMITS = {
  fontScale: { min: 80, max: 130 },
  /**
   * A day, not an hour, is the floor: the stamp this window is compared
   * against can be a bare `YYYY-MM-DD` (see item-stale.ts), so anything
   * finer than a day is a precision the data cannot answer to. The ceiling
   * is ten years, which is not a real preference so much as the point past
   * which "archive on staleness" has been turned off — and a value that
   * large means exactly that, so it is honoured rather than rejected.
   */
  staleDays: { min: 1, max: 3650 },
  /** Longer than a skill id (10 characters) by a wide margin; the bound exists so a hand-edited blob cannot park a megabyte string in every settings write. */
  jiraDefaultAction: { max: 64 }
} as const;

/** The stops the Text size row offers. A subset of LIMITS, not its definition. */
export const FONT_SCALES = [90, 100, 110, 120];

/**
 * The stops the staleness row offers — a subset of LIMITS, same as
 * FONT_SCALES. A week is "what is live right now", a fortnight is a sprint,
 * a month is the default the design argued for, and a quarter is for a board
 * nobody wants narrowed much at all. A hand-edited value between or beyond
 * them still works; these are the four worth one click.
 */
export const STALE_WINDOWS = [7, 14, 30, 90];

/**
 * A stop row's options: `stops` as they are when `current` is one of them, otherwise
 * `stops` plus `current`, ascending. LIMITS honours a hand-edited value between or
 * beyond the stops on purpose, and a row built from the stops alone matched no option
 * for it — nothing selected, and no current value on screen (#350). Listing it is the
 * same call `landingOptions` makes for a stored Jira landing; the value is never
 * snapped to a stop.
 */
export function stopsWith(stops: readonly number[], current: number): number[] {
  return stops.includes(current) ? [...stops] : [...stops, current].sort((a, b) => a - b);
}

/** The key this app's own settings live under. */
export const SETTINGS_STORAGE_KEY = 'backlog-manager.settings';

function pickOne<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

/** A boolean passes through; anything else (a hand-edited string, a number, null) is the fallback, never coerced to truthy. */
function pickBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * A bounded count of days, or the DEFAULT — not the nearest bound — for
 * anything at or below zero.
 *
 * That asymmetry with `clampInt` above is the whole reason this is its own
 * function. `fontScale: 10` plainly means "as small as you allow", so
 * snapping it to the minimum honours the intent. A staleness window of `0`
 * or `-5` has no such reading: taken literally it would empty the Board of
 * every refactor, idea and bug at once, on the strength of a value nobody
 * can have meant, and the reader would be left staring at a board that looks
 * broken with no clue that a number in localStorage is why. Above the
 * ceiling is the opposite case and clamps normally — `99999` and `3650` mean
 * the same thing (never archive), so there is nothing to second-guess.
 */
function clampDays(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(n)) return fallback;
  const days = Math.round(n);
  return days < min ? fallback : Math.min(max, days);
}

/**
 * An http(s) origin, or the fallback. Narrow on purpose: this string becomes an
 * href, so a hand-edited `javascript:` in localStorage must not survive to
 * reach the DOM. URL parsing, not a regex — the browser's own parser is the
 * one that decides what an href means.
 */
function clampOrigin(value: unknown, fallback: string): string {
  if (typeof value !== 'string' || value.trim() === '') return fallback;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? `${url.origin}${url.pathname.replace(/\/+$/, '')}` : fallback;
  } catch {
    return fallback;
  }
}

/** A non-empty string within `max` characters, or the fallback. A string that is not an id anyone holds is NOT rejected here — see `Settings.jiraDefaultAction`. */
function clampBoundedString(value: unknown, fallback: string, max: number): string {
  return typeof value === 'string' && value !== '' && value.length <= max ? value : fallback;
}

const THEME_IDS = THEMES.map((t) => t.id);
const DENSITIES = ['comfortable', 'compact'] as const;
/**
 * The two member lists, exported because the pickers and the rail's tree
 * render from them and `clampSettings` below validates against them — one
 * home each, so a third member cannot be added in one place only and leave a
 * control offering an option the validator throws away on the next load.
 */
export const SETTINGS_SCOPES: readonly SettingsScope[] = ['general', 'dashboards'];
/**
 * `local` and `shared` were pages until settings-by-product, when the card (its own pill) became the scope and the two pages merged into `general`. A pin
 * stored by an older build, or a bookmarked `?settings=shared`, is a reader's real choice of "the main page", so it maps there instead of falling to the
 * default by accident — the same shape as `legacyLanding` below. Exported for `readDeepLink`, which must apply the identical alias.
 */
export function aliasScope(v: unknown): unknown {
  return v === 'local' || v === 'shared' ? 'general' : v;
}
export const CONTENT_WIDTHS: readonly ContentWidth[] = ['fixed', 'full'];
/**
 * Every value `landing` may hold: the rail's own sections, plus `last`.
 *
 * Derived now rather than listed. This used to be a hand-copied literal, under
 * a comment warning that a section added to the rail had to be added here too
 * or it stayed unpickable — a warning nothing enforced. `lib/sections.ts` is
 * the one runtime list for exactly this, so the warning and the failure mode
 * go together. It read that list off `SideRail` itself until task-42, when the
 * rail gained a `useSettings` read and the two files closed an import cycle —
 * see `lib/sections.ts` for the whole of it.
 *
 * A stored `landing` naming a section this build no longer has — `'projects'`,
 * from before the rail said Board — falls back to `last` rather than being
 * aliased across the way `resolveLegacySection` aliases the stored *section*. The
 * two are not the same problem: a section key with no matching tab would leave
 * `main` rendering nothing, so it has to be mapped onto something, whereas
 * `last` is a real preference that means "open where I left off" and is the
 * honest answer to a pin this build can no longer honour.
 *
 * `jira` (Jira phase 2) is kept like any section, although this machine may not have Jira configured: the clamp is pure and runs before `GET /api/jira`
 * has answered, so it cannot know, and a pin it dropped on a slow first read would be gone for good. What a `jira` pin does on an unconfigured machine is
 * the shell's call — `App` falls the section to the first drawn source on the answer that says so — and `Opens on` offers the option only while the status
 * says configured. `files` and `github` are kept the same way, for the same reason: the projects answer that says whether either has a project arrives
 * after this runs.
 *
 * `board` and `archive` are the one exception to "falls back to `last`" (source-sections spec, "Migrating stored values"): they were sections until the
 * source rows, so a pin on either is a reader's real choice of the work view, and dropping it to `last` would throw that away. They map to `github` — today's
 * Board is GitHub › Board — through `legacyLanding` below. The shell still treats such a pin as PROVISIONAL, because it reads the raw stored blob, sees
 * the legacy name, and settles it on the projects answer; this clamp only keeps the blob a valid `Settings`. Until then `SettingsProvider` carries the raw
 * value — it exposes it as `legacyLanding` and keeps any `update()` that does not name `landing` from writing this alias back (#399).
 */
const LANDINGS: readonly Landing[] = ['last', ...SECTIONS];
function legacyLanding(v: unknown): unknown {
  return v === 'board' || v === 'archive' ? 'github' : v;
}

/**
 * `''` first, then the lists the launch sheet's own pickers are built from —
 * the same `MODELS`/`EFFORTS` the sheet renders and the server validates
 * against, so a stored default can never name something the sheet cannot show.
 * A name outside them falls back to `''` rather than being kept: the sheet
 * would render a select whose value matches no option, which renders as blank
 * and silently sends a flag nothing on screen admits to.
 */
const DISPATCH_MODELS = ['', ...MODELS];
const DISPATCH_EFFORTS = ['', ...EFFORTS];

/**
 * Coerce anything — a stored blob from an older release, a hand-edited
 * localStorage value — into usable settings. Pure, and every field falls back
 * independently so one bad key cannot discard the rest.
 */
export function clampSettings(raw: unknown): Settings {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<Settings>;
  return {
    theme: pickOne(s.theme, THEME_IDS, DEFAULT_SETTINGS.theme),
    density: pickOne(s.density, DENSITIES, DEFAULT_SETTINGS.density),
    fontScale: clampInt(s.fontScale, DEFAULT_SETTINGS.fontScale, LIMITS.fontScale.min, LIMITS.fontScale.max),
    landing: pickOne(legacyLanding(s.landing), LANDINGS, DEFAULT_SETTINGS.landing),
    linkBase: clampOrigin(s.linkBase, DEFAULT_SETTINGS.linkBase),
    dispatchDefaultModel: pickOne(s.dispatchDefaultModel, DISPATCH_MODELS, DEFAULT_SETTINGS.dispatchDefaultModel),
    dispatchDefaultEffort: pickOne(s.dispatchDefaultEffort, DISPATCH_EFFORTS, DEFAULT_SETTINGS.dispatchDefaultEffort),
    orchestrateDefaultMergeMode: pickOne(s.orchestrateDefaultMergeMode, MERGE_MODES, DEFAULT_SETTINGS.orchestrateDefaultMergeMode),
    orchestrateDefaultQuestionMode: pickOne(s.orchestrateDefaultQuestionMode, QUESTION_MODES, DEFAULT_SETTINGS.orchestrateDefaultQuestionMode),
    executeDefaultFinish: pickOne(s.executeDefaultFinish, EXECUTE_FINISHES, DEFAULT_SETTINGS.executeDefaultFinish),
    groomDefaultFinish: pickOne(s.groomDefaultFinish, EXECUTE_FINISHES, DEFAULT_SETTINGS.groomDefaultFinish),
    prAutoMergeDefault: pickBool(s.prAutoMergeDefault, DEFAULT_SETTINGS.prAutoMergeDefault),
    prFixDefault: pickBool(s.prFixDefault, DEFAULT_SETTINGS.prFixDefault),
    prLowRiskAutoMergeDefault: pickBool(s.prLowRiskAutoMergeDefault, DEFAULT_SETTINGS.prLowRiskAutoMergeDefault),
    staleDays: clampDays(s.staleDays, DEFAULT_SETTINGS.staleDays, LIMITS.staleDays.min, LIMITS.staleDays.max),
    settingsScope: pickOne(aliasScope(s.settingsScope), SETTINGS_SCOPES, DEFAULT_SETTINGS.settingsScope),
    contentWidth: pickOne(s.contentWidth, CONTENT_WIDTHS, DEFAULT_SETTINGS.contentWidth),
    jiraDefaultAction: clampBoundedString(s.jiraDefaultAction, DEFAULT_SETTINGS.jiraDefaultAction, LIMITS.jiraDefaultAction.max),
    jiraDefaultPermission: pickOne(s.jiraDefaultPermission, JIRA_DEFAULT_PERMISSIONS, DEFAULT_SETTINGS.jiraDefaultPermission)
  };
}
