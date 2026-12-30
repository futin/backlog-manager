import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { mergeAllowRules } from '../../../shared/agent';
import type { MergeCheckResult } from '../../../shared/types';

/**
 * merge-check.util.ts — a read-only guess at whether a project's Claude Code
 * settings already grant the one Bash capability an orchestrator run needs to
 * merge without hitting the auto-mode classifier: `git merge`. See
 * docs/superpowers/specs/2026-09-04-orchestrator-merge-mode-design.md §6 (and
 * its "Why this exists" section) for the evidence this endpoint answers to —
 * the short version is that auto mode's verdict on an identical `git merge`
 * invocation varies *between runs of the same command*, so an `allow` rule
 * that removes the classifier from the path is worth having and worth
 * telling the reader about, but this function can only ever report "your
 * settings look right", never "your merge will work".
 *
 * ## What a rule has to match, and why it is not a literal string compare
 *
 * Claude Code matches a `Bash(...)` permission rule against the literal command
 * text, `*` standing for any run of characters (spaces included) at any
 * position, and a trailing `:*` being only another spelling of a trailing ` *`.
 * A merge-mode run asks the classifier about two command shapes, and an allow
 * rule only takes the classifier out of the path for the shape it matches:
 *
 *   git merge --no-ff --no-edit HEAD                                         (the probe, SKILL.md §2)
 *   git -C "<base tree>" merge --no-ff --no-edit refs/heads/backlog/<id>     (every merge, SKILL.md §9)
 *
 * plus the tracker spelling of each, where three `-m` flags stand in for
 * `--no-edit`. The probe runs from the project root and has no `-C`; the merge
 * does, because the base may live in a tree that is not the cwd. Until #269
 * this file modelled only `git merge --no-ff --no-edit` and so credited
 * `Bash(git merge:*)` — a rule that matches the probe and no real merge, which
 * is the worst pairing there is: the probe passes, the sheet says "covered",
 * and every merge still goes to the classifier.
 *
 * So the check builds `mergeCommandSamples` — those four commands, with the
 * project's own path, quoted, standing in for `<base tree>` — and the settings
 * cover when every sample matches at least one entry in any of the files. Samples
 * rather than a word-prefix compare because a rule can carry its `*`
 * mid-command (`Bash(git -C * merge --no-ff *)`), and the only faithful way to
 * judge that is to run Claude Code's own matching over a command of the real
 * shape. The per-item parts (`backlog/<id>`, the `-m` texts) vary on every
 * merge, so a rule with no `*` — an EXACT rule — can match at most one past
 * invocation; it is refused outright rather than left to the samples, where it
 * could only ever match by coincidence.
 *
 * ## Deny and ask rules
 *
 * Claude Code asks `deny` first, then `ask`, then `allow`, and unions each across the files as it does `allow`. So a sample a deny or an ask rule matches is
 * not granted, whatever allows it and in whichever file: a deny refuses the merge, and an ask has nobody to answer it in an unattended run (#1027). These
 * rules are reported in `blocked`. An exact one counts here, unlike an exact allow rule: it does stop the one command it spells, and the probe is the same
 * command on every run.
 *
 * ## A file this process cannot read
 *
 * The rules above are only as complete as the files behind them, so one that could not be read is named in `unread` instead of passing for a file without
 * rules: a deny rule in it would stop every merge while the answer says covered. The usual case is the Docker stack, whose container has no `~/.claude` at
 * all — it is not mounted, because that directory holds Claude Code's credentials — so there the user's own file is always `unread`.
 *
 * The base tree is sampled as the main tree only: that is where the base is
 * checked out on the usual run, and the narrowest safe rule (`mergeAllowRules`,
 * shared/agent.ts, which says why) can name no other tree. A run whose base is
 * checked out nowhere merges in `.worktrees/_base-<ref>`, which that rule does
 * not cover — one more way this answer is "your settings look right" and never
 * "your merge will work". The check credits whatever a file grants, a wildcard
 * `-C` rule included; only the hint is held to the safe pair.
 *
 * The files are judged TOGETHER, because Claude Code unions `permissions.allow` across them: a pair split between the shared `settings.json` and
 * `settings.local.json` grants both commands. That split is the usual one, not an edge — the probe rule names no path, so a team commits it, while the merge
 * rule names this machine's own path and belongs in the per-user file. Judging each file alone told those projects to paste rules they already had.
 *
 * A bare `Bash` entry (no parens at all) is Claude Code's own "allow every
 * command" wildcard and always covers.
 */

// `MergeCheckResult`, the shape `mergeCheck` answers — `source` is the absolute path of the ONE settings file that covers by itself, `null` when only the
// union does — is declared in shared/types.ts (#375), because the client reads the same body and one declaration makes a renamed field fail the typecheck.

/**
 * Commands of the four shapes a merge-mode run issues — see the file header.
 * The base tree is the main tree, quoted as SKILL.md writes it.
 */
function mergeCommandSamples(projectPath: string): string[] {
  const trackerMessages = '-m "Merge backlog/1: title" -m "Fixes #1" -m "Reviewed: approve (reviews/1-1.md)"';
  return [
    'git merge --no-ff --no-edit HEAD',
    'git merge --no-ff -m "Merge probe: run-1" -m "Fixes nothing: merge-mode probe" -m "Reviewed: merge-mode probe, no item" HEAD',
    `git -C "${projectPath}" merge --no-ff --no-edit refs/heads/backlog/task-1`,
    `git -C "${projectPath}" merge --no-ff ${trackerMessages} refs/heads/backlog/1`
  ];
}

/** `Bash(<pattern>)` — any rule body; `Bash` alone is handled before this. */
const BASH_RULE_RE = /^Bash\((.*)\)$/s;

/**
 * Claude Code's Bash-rule grammar as a matcher: `:*` at the end is a trailing
 * ` *`, every `*` matches any text, and everything else is literal, so a rule
 * with no `*` matches the one command it spells. `null` for a rule that is not
 * about Bash.
 */
function ruleMatcher(entry: string): RegExp | null {
  if (entry === 'Bash') return /^/; // the grammar's own "allow everything"
  const match = BASH_RULE_RE.exec(entry);
  if (match === null) return null;
  const pattern = match[1].endsWith(':*') ? `${match[1].slice(0, -2)} *` : match[1];
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`, 's');
}

/** An exact rule: a Bash rule with no `*`, which as an ALLOW rule never covers (file header). */
function isExactRule(entry: string): boolean {
  return entry !== 'Bash' && !entry.includes('*');
}

/** The merge-mode command shapes that match none of `allow`'s entries — empty when `allow` covers the merge. */
function uncoveredCommands(allow: string[], samples: string[]): string[] {
  const matchers = allow
    .filter((entry) => !isExactRule(entry))
    .map(ruleMatcher).filter((matcher): matcher is RegExp => matcher !== null);
  return samples.filter((command) => !matchers.some((matcher) => matcher.test(command)));
}

/** One settings file's three rule lists. */
interface PermissionRules {
  allow: string[];
  deny: string[];
  ask: string[];
}

const NO_RULES: PermissionRules = { allow: [], deny: [], ask: [] };

/** Nothing at all under this name. `lstat`, because a symlink whose target is not there IS something, which a read reports as "no such file". */
function noEntry(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) === undefined;
}

/**
 * Whether a read's "no such file" means the settings file does not exist. `seenIn` is the directory that is always there when this process can see that far:
 * the project itself, whose `.claude/` is optional, and `~/.claude`, which Claude Code creates on every machine it runs on. Without it the file is out of
 * sight. So is one behind a symlink, the file's own or its `.claude/`'s, that leads somewhere this process cannot follow: settings kept in a dotfiles
 * directory, say, that the Docker stack does not mount.
 */
function isAbsent(file: string, seenIn: string): boolean {
  try {
    const dir = dirname(file);
    return existsSync(dir) ? noEntry(file) : dir !== seenIn && existsSync(seenIn) && noEntry(dir);
  } catch {
    return false;
  }
}

/**
 * Reads one settings file's `permissions` lists, or answers `null` when what the file says is unknown: it could not be read, or it is not JSON. Never throws
 * — see `mergeCheck`'s own comment for why.
 *
 * A file that is not there has no rules, and that is an answer, but only where this process would have seen it (`isAbsent`); otherwise it is `null` too.
 *
 * A list that is not an array (a hand-edited `"allow": "Bash(git:*)"` has been seen in the wild, singular instead of a list) is an empty one.
 */
function readRules(file: string, seenIn: string): PermissionRules | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' && isAbsent(file, seenIn) ? NO_RULES : null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const permissions = (parsed as { permissions?: Partial<Record<keyof PermissionRules, unknown>> } | null)?.permissions;
  const strings = (list: unknown): string[] => (Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === 'string') : []);
  return { allow: strings(permissions?.allow), deny: strings(permissions?.deny), ask: strings(permissions?.ask) };
}

/**
 * Answers whether a project's Claude Code settings already grant `git merge`, over the union of the three files' rules: project
 * `.claude/settings.local.json`, project `.claude/settings.json`, `<homeDir>/.claude/settings.json`. The order decides only `source`, which names the first
 * file that covers by itself; when it takes rules from more than one file, no single path is true and `source` is `null` beside `covered: true`.
 *
 * `blocked` is every deny and ask rule, from any file, that matches a command of the run, each once. One is enough for `covered: false` and `source: null`,
 * and `missing` is still judged on the allow rules alone, so it can be empty beside it: nothing to add, a rule to take away.
 *
 * `missing` is the part of `mergeAllowRules` still worth pasting: each recommended rule that matches a command nothing grants yet. The hint lists these and
 * not the whole pair, because a rule the reader can see in their own `settings.json` makes the hint look like it never read that file.
 *
 * `unread` is every one of the three files whose rules are unknown (`readRules`). It changes none of the other fields, which speak for the files that were
 * read: the sheet says beside them what was not looked at.
 *
 * Never throws, by construction: this is read to fill in a hint on a launch
 * sheet (Task 8), and an unreadable settings file must not turn that hint
 * into a failed dialog — every failure this function or `readRules` can
 * have degrades to "no rules from this file", named in `unread` where that is
 * a guess, and no rules anywhere degrades to
 * `covered: false` with every recommended rule in `missing`.
 *
 * `projectPath` is assumed to already be a registered project's path — the
 * registry gate that proves that runs one layer up, in
 * OrchestrateArgsService.mergeCheck, before this function (or the filesystem it
 * reads) is ever touched.
 */
export function mergeCheck(projectPath: string, homeDir: string): MergeCheckResult {
  const homeClaude = join(homeDir, '.claude');
  const candidates = [
    { file: join(projectPath, '.claude', 'settings.local.json'), seenIn: projectPath },
    { file: join(projectPath, '.claude', 'settings.json'), seenIn: projectPath },
    { file: join(homeClaude, 'settings.json'), seenIn: homeClaude }
  ];
  const samples = mergeCommandSamples(projectPath);
  const reads = candidates.map(({ file, seenIn }) => ({ file, rules: readRules(file, seenIn) }));
  const unread = reads.filter(({ rules }) => rules === null).map(({ file }) => file);
  const files = reads.map(({ file, rules }) => ({ file, rules: rules ?? NO_RULES }));
  const stopping = files.flatMap(({ rules }) => [...rules.deny, ...rules.ask]).filter((rule) => samples.some((command) => ruleMatcher(rule)?.test(command)));
  const blocked = [...new Set(stopping)];
  const uncovered = uncoveredCommands(
    files.flatMap(({ rules }) => rules.allow),
    samples
  );
  const missing = mergeAllowRules(projectPath).filter((rule) => uncoveredCommands([rule], uncovered).length < uncovered.length);
  const alone = files.find(({ rules }) => uncoveredCommands(rules.allow, samples).length === 0);
  return {
    covered: uncovered.length === 0 && blocked.length === 0,
    source: blocked.length === 0 && alone !== undefined ? alone.file : null,
    missing,
    blocked,
    unread
  };
}
