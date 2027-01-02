import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import * as ts from 'typescript';

/**
 * #658: client behaviour that had been copied by hand into several files — and then fixed in some copies and missed in others (the 2026-11-29 audit, #656) —
 * now has one home each. This guard keeps it that way by reading source, because a behavioural test only sees the components it renders, and a sixth copy
 * on a rarely drawn surface would pass every one of them. Each rule names its home and the needle that marks a copy; an offender fails by FILE NAME, with the
 * home to use instead.
 *
 * Comments are stripped first: a header comment that says "this used to be typed by hand as `method: 'POST'`" is history, not a copy.
 */

const ROOT = join(__dirname, '..', '..');
const CLIENT = join(ROOT, 'client', 'src');
const STYLES = join(CLIENT, 'styles.css');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : /\.tsx?$/.test(e.name) ? [p] : [];
  });
}

/** Drops block comments and `//` line comments; the line pass skips `://` so a URL inside a string survives. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const rel = (file: string): string => relative(ROOT, file).split(sep).join('/');

/** The own attributes of each `<name …>` opening tag. Walks the braces, because a prop's value holds JSX and arrows whose `>` does not end the tag. */
function openings(name: string, code: string): string[] {
  return [...code.matchAll(new RegExp(`<${name}\\b`, 'g'))].map((m) => {
    let depth = 0;
    let own = '';
    for (let i = m.index + m[0].length; i < code.length; i++) {
      const c = code[i];
      if (c === '}') depth--;
      // Only the tag's own attributes: a `busy=` inside the footer's JSX is another component's prop.
      if (depth === 0) {
        if (c === '>') return own;
        own += c;
      }
      if (c === '{') depth++;
    }
    return own;
  });
}

type Rule = {
  /** What the home owns, for the test's title. */
  what: string;
  /** Repo-relative directory the rule scans. */
  scope: string;
  needles: readonly string[];
} & (
  | {
      /** The one file allowed to carry the needle, repo-relative. A failure tells the offender to use it. */
      home: string;
      use?: undefined;
    }
  | {
      /** `null` where the needle is the copy's own shape and no file may carry it (the home spells the behaviour another way, or lives outside `scope`). */
      home: null;
      /** What a failure tells the offender to call instead — required, since there is no home file to name. */
      use: string;
    }
);

const RULES: readonly Rule[] = [
  { what: 'the JSON POST init', home: 'client/src/lib/http.ts', scope: 'client/src', needles: ["method: 'POST'"] },
  { what: 'the clipboard write', home: 'client/src/hooks/useCopy.ts', scope: 'client/src', needles: ['navigator.clipboard'] },
  // #884: a tone alone cannot say why it is grey (never polled, switched off, nothing connected), so indexing the table skips `serviceWord`'s answer.
  { what: 'the word for a whole service', home: null, scope: 'client/src', needles: ['TONE_WORD['], use: 'serviceWord in client/src/lib/service-status.ts' },
  // The Sources card's own table, by the two tones that have a list of rows behind them. Never a bare `CARD_WORD[`: GitLab's pill has no such list — its state
  // is the server's — and indexes the table by right.
  {
    what: 'the word for a whole service on the Sources card',
    home: null,
    scope: 'client/src',
    needles: ['CARD_WORD[githubTone', 'CARD_WORD[jiraTone'],
    use: 'serviceWord(tone, rows, unread, CARD_WORD)'
  },
  // #884: a plan's modes are Home's ladder. Drawn as the options of a sheet whose pick can be another machine, they offer what that machine clamps.
  { what: 'the modes a launch sheet offers', home: null, scope: 'client/src', needles: ['plan.allowedModes'], use: "modesUpTo(runOn.ceiling), the picked machine's" },
  // The ternary IS the copy: `reviewHalfLabel` (`lib/review-copy.ts`) spells it as a branch, so no file may carry it, its home included.
  {
    what: 'the review button label',
    home: null,
    scope: 'client/src',
    needles: ["'Fix review' : 'Request review'"],
    use: 'reviewHalfLabel in client/src/lib/review-copy.ts'
  },
  { what: 'the settings error row', home: 'client/src/components/ui/SettingsRow.tsx', scope: 'client/src/components', needles: ['set-error-row'] },
  // #739: TreeMark, the Jira launch sheet's repository picker and its foot line each kept their own basename. Never a bare `split('/').pop()` needle:
  // `lib/run-detail.ts` takes a PR number off a URL with exactly that, and a URL's tail is not a path's basename.
  {
    what: 'the path basename',
    home: 'client/src/lib/project-label.ts',
    scope: 'client/src',
    needles: ["split('/').filter(Boolean).pop()", ".split('/').pop() ||"]
  },
  // #739: the Lift review sentence spelled `execute/${n}` four times. The branch is the server's `executeBranchName` (`shared/agent.ts`), so no client file
  // may build it by hand — its home is a shared file outside this scope.
  { what: 'the execute branch name', home: null, scope: 'client/src', needles: ['`execute/${'], use: 'executeBranchName in shared/agent.ts' },
  // #739: the Jira Connection card's `Every` figure and `sweepLine` each typed the poller's tick. Comments are stripped, so the hooks' prose about other
  // 15 s clocks (the sessions poll, the ticks poll) is not an offender; no string literal in the client says 15 s about a different clock today.
  {
    what: 'the Jira poll tick',
    home: null,
    scope: 'client/src',
    needles: ["'15 s'", 'every 15 s'],
    use: 'jiraPollEvery in client/src/lib/jira-boards.ts'
  },
  // #739: Board and Archive each built the unreachable-project line. Scoped to the components, where the copies were: the home is a lib file. The other
  // item-surface derivations are pinned by both views importing them (their unit suite), since needles for them would be too generic to mean a copy.
  {
    what: 'the unreachable-project warning',
    home: null,
    scope: 'client/src/components',
    needles: ['no backlog/ at'],
    use: 'surfaceWarnings in client/src/lib/item-surface.ts'
  },
  // #822: four `lib/` files kept their own weekday table, and three of them their own "is this today in the zone?" comparison. Two rules because a copy can
  // carry either half alone.
  { what: 'the weekday table', home: 'client/src/lib/time-zone.ts', scope: 'client/src', needles: ['const WEEKDAYS'] },
  { what: 'the zoned today-or-weekday clock', home: 'client/src/lib/time-zone.ts', scope: 'client/src', needles: ['.day === today.day'] },
  // #822: the board sheet and the Setup cards each called `/api/jira/*` by hand, so a malformed answer reached a render unguarded and each card wrote its own
  // refusal sentence. Both quote styles, since a path with a parameter is a template literal.
  { what: 'a Jira call from a component', home: 'client/src/lib/jira-api.ts', scope: 'client/src/components', needles: ["'/api/jira", '`/api/jira'] },
  // #822: the Repos, Skills and GitLab sync cards and the Dashboards page each wrote a click's in-flight guard by hand, and the Repos card's had no ref, so
  // two clicks in one tick posted twice. `useAction` is the guard's home; its ref is named `busyRef` there and a hand copy has always borrowed the name.
  { what: 'a click\u2019s in-flight guard', home: 'client/src/hooks/useAction.ts', scope: 'client/src/components', needles: ['busyRef'] },
  // #822: `useTrackers`, `useJira` and `useJiraMentions` each carried the same timer, sequence counter and #758 deadline by hand. The deadline is the one
  // spelling every copy needed, so a hook that sets one itself is writing its own poll; the second needle is the home's own spelling, which a copy of the
  // module would carry.
  {
    what: 'the newest-read poll',
    home: 'client/src/lib/newest-read-poll.ts',
    scope: 'client/src/hooks',
    needles: ['deadline(POLL_FETCH_TIMEOUT_MS)', 'deadline(timeoutMs)']
  },
  // #743: the crashed rule was typed inline in the hub's run tile and the watchdog's `annotate()` while the client had `isCrashed`. Its home is now
  // `shared/agent.ts`, outside both scopes, so no file in either tree may spell it — the client's callers reach it through `lib/run-watchdog.ts`'s
  // re-export. Two rules because a rule scans one directory. The needles carry the `=== 'running' && !` half and a variable's `.fresh`: never a bare
  // `'running' && !`, which `lib/run-stats.ts`'s `!isTerminalStage` would trip.
  ...(['client/src', 'server/src'] as const).map(
    (scope): Rule => ({
      what: `the crashed rule in ${scope}`,
      home: null,
      scope,
      needles: ["=== 'running' && !run.fresh", "=== 'running' && !r.fresh"],
      use: 'isCrashed in shared/agent.ts'
    })
  ),
  /*
    #936: four more behaviours that had been copied by hand. The priority glyph's ternary was in three files and only one of them knew the empty name.
  */
  {
    what: 'the priority tone to glyph choice',
    scope: 'client/src',
    home: 'client/src/components/ui/PriorityPill.tsx',
    needles: ["=== 'high' ? 'up'"]
  },
  {
    what: "a departed pull request's outcome line",
    scope: 'client/src',
    home: 'client/src/components/github/PrOutcomeLine.tsx',
    needles: ['prs-outcome-error']
  },
  // `NOT_RUN_STAGES` lives in `shared/`, outside both scanned trees, so neither has a home of its own.
  ...(['client/src', 'server/src'] as const).map((scope): Rule => ({
    what: `the list of stages a run never worked (${scope})`,
    scope,
    home: null,
    use: 'isNotRun in shared/agent.ts',
    needles: ["['ungroomed', 'skipped']", "['skipped', 'ungroomed']"]
  })),
  // #1025: the guard lets an older API's ticket through without `draft` and `session`, and three fetchers passed it on unfilled, so readers comparing with
  // `!== null` saw a draft on every ticket. `readJiraMentions` checks and fills in one step; a file that calls the guard itself skips the filling.
  { what: 'the check of a mentions payload', home: 'client/src/lib/jira-mentions.ts', scope: 'client/src', needles: ['isJiraMentionsPayload'] }
];

/** Every file in `scope` other than `home` whose comment-stripped source carries a needle. */
function offenders(rule: Rule): string[] {
  const files = sourceFiles(join(ROOT, rule.scope));
  expect(files.length).toBeGreaterThan(0);
  return files.flatMap((file) => {
    if (rel(file) === rule.home) return [];
    const code = stripComments(readFileSync(file, 'utf8'));
    const hit = rule.needles.find((n) => code.includes(n));
    return hit === undefined ? [] : [`${rel(file)} carries ${hit}; use ${rule.use ?? rule.home}`];
  });
}

describe('one home per copied behaviour (#658)', () => {
  it.each(RULES.map((r) => [r.what, r] as const))('%s lives only in its home', (_what, rule) => {
    expect(offenders(rule)).toEqual([]);
  });

  // `some`, not `every`: a rule may list several spellings a copy has taken (the path basename's two), and the home spells the behaviour one of those ways.
  it('each home still carries its needle, so a rename cannot leave a rule guarding nothing', () => {
    const missing = RULES.flatMap((rule) => {
      if (rule.home === null) return [];
      const code = stripComments(readFileSync(join(ROOT, rule.home), 'utf8'));
      return rule.needles.some((n) => code.includes(n)) ? [] : [`${rule.home} no longer carries ${rule.needles.join(' / ')}`];
    });
    expect(missing).toEqual([]);
  });

  it('no file draws the page-local Jira type tile or initials disc; IssueTypeTile and InitialsDisc are their homes', () => {
    const OLD = ['jira-card-type', 'jira-card-av'];
    const inSource = sourceFiles(CLIENT).flatMap((file) => {
      const code = stripComments(readFileSync(file, 'utf8'));
      const hit = OLD.find((c) => code.includes(c));
      return hit === undefined ? [] : [`${rel(file)} draws ${hit}; use ui/IssueTypeTile or ui/PersonMark's InitialsDisc`];
    });
    const css = stripComments(readFileSync(STYLES, 'utf8'));
    const inCss = OLD.filter((c) => css.includes(`.${c}`)).map((c) => `client/src/styles.css styles .${c}; style .ui-issue-type / .ui-person-av`);
    expect([...inSource, ...inCss]).toEqual([]);
  });

  /*
    #884: `not polled yet` was the word for every grey service, so a repo polled for weeks and then switched off read as never polled. For a whole service it
    stands in `service-status.ts` alone, where `serviceWord` picks between the grey causes; the other files say it about ONE row, whose own `polledAt` is null.
  */
  const NOT_POLLED: Record<string, string> = {
    'client/src/lib/service-status.ts': "the service's word, behind serviceWord",
    'client/src/lib/tracker.ts': "one row's poll sentence",
    'client/src/components/TrackerChip.tsx': "one repo's row in the popover",
    'client/src/components/jira/JiraSetupView.tsx': "one board's row on Setup"
  };

  it('not polled yet is a service word in service-status.ts only; the other listed files say it once, about one row (#884)', () => {
    const found = sourceFiles(CLIENT).flatMap((file) => {
      const n = stripComments(readFileSync(file, 'utf8')).split('not polled yet').length - 1;
      return n === 0 ? [] : [`${rel(file)}: ${n}`];
    });
    expect(found.sort()).toEqual(
      Object.keys(NOT_POLLED)
        .map((file) => `${file}: 1`)
        .sort()
    );
  });

  /*
    #936: an element that opens a ticket takes its click, its middle-click and its title from `pageClickProps`; six had written the three by hand and the
    lane header's title had only the click. The two `<tr>` surfaces keep a handler, because a row asks first whether the press was on a control inside it
    (`rowOpens`), and `CardPress` only stops the event. Each handler is pinned by its name, an inline arrow by its `(`, so a second one in a listed file fails too.
  */
  it('onAuxClick is written by pageClickProps, the two table rows and CardPress only (#936)', () => {
    const found = sourceFiles(CLIENT).flatMap((file) =>
      [...stripComments(readFileSync(file, 'utf8')).matchAll(/onAuxClick\s*[=:]\s*\{?\s*(\w+|\()/g)].map((m) => `${rel(file)}: ${m[1]}`)
    );
    expect(found.filter((f) => !f.startsWith('client/src/lib/open-intent.ts: ')).sort()).toEqual([
      'client/src/components/jira/JiraIssueList.tsx: onRowAux',
      'client/src/components/jira/JiraSessionList.tsx: onRowAux',
      'client/src/components/ui/CardPress.tsx: stop'
    ]);
    expect(found.some((f) => f.startsWith('client/src/lib/open-intent.ts: '))).toBe(true);
  });

  /*
    #884: both launch sheets cut a remote machine's permission modes at Home's ceiling. A sheet with a machine picker reads `runOn.ceiling`, which follows the
    pick; the Jira sheet has no picker and runs on Home, so its `ceiling` is Home's.
  */
  it("modesUpTo is called with the picked machine's ceiling only (#884)", () => {
    const calls = ['components', 'hooks'].flatMap((dir) => sourceFiles(join(CLIENT, dir))).flatMap((file) => {
      const code = stripComments(readFileSync(file, 'utf8'));
      return [...code.matchAll(/\bmodesUpTo\(([^)]*)\)/g)].map((m) => `${rel(file)}: ${m[1].trim()}`);
    });
    expect(calls.sort()).toEqual([
      'client/src/components/board/LaunchSheet.tsx: runOn.ceiling',
      'client/src/components/jira/JiraLaunchSheet.tsx: ceiling',
      'client/src/hooks/useGroomDraft.ts: runOn.ceiling',
      'client/src/hooks/useOrchestrateDraft.ts: runOn.ceiling'
    ]);
  });

  /*
    #883: `formatClock` prints a bare `09:12`, which reads as today's whatever day it is from, so four surfaces printed yesterday's stamps as this morning's.
    `formatDatedClock` names the day. The files below may still call a bare one, each for its reason, and the COUNT is pinned rather than the file alone: a
    second stamp added to a listed file is a new reading that owes its own answer to "could this be from another day?". `formatZonedClock` is the same bare
    reading one layer down, so it has its own list; without it, a stamp could skip the day through that door and pass.
  */
  const BARE_CLOCKS: Record<string, Record<string, { calls: number; why: string }>> = {
    formatClock: {
      'client/src/lib/run-time.ts': { calls: 3, why: 'the definition, and two stage stamps of one run item, under a head whose run id carries the date' },
      'client/src/lib/run-detail.ts': { calls: 2, why: "the facts strip's started and finished clocks, in the same dated run detail" },
      'client/src/components/runs/StageTrack.tsx': { calls: 1, why: "an item's terminal stamp, in the same dated run detail" }
    },
    formatZonedClock: {
      'client/src/lib/time-zone.ts': { calls: 3, why: 'the definition, and the clock half of the two readings that name the day' },
      'client/src/lib/run-time.ts': { calls: 1, why: 'the body of formatClock, whose own callers are listed above' },
      'client/src/lib/jira-sessions.ts': { calls: 1, why: "the History fold's last end, printed right after its date" },
      'client/src/components/jira/JiraSessionCard.tsx': { calls: 1, why: "a session's start, printed right before its age" },
      'client/src/lib/tracker.ts': { calls: 1, why: "GitHub's rate-limit reset, ahead of now and within the hour" },
      'client/src/lib/sweep.ts': { calls: 1, why: "the end of a 429's wait, ahead of now" },
      'client/src/lib/jira-mentions.ts': { calls: 1, why: "the end of a 429's wait, drawn only while it is ahead of now" }
    }
  };

  it.each(Object.entries(BARE_CLOCKS))('%s is a bare clock: only the listed files call it, anywhere else formatDatedClock is the home (#883)', (fn, bare) => {
    const found: Record<string, number> = {};
    for (const file of sourceFiles(CLIENT)) {
      const n = stripComments(readFileSync(file, 'utf8')).match(new RegExp(`\\b${fn}\\(`, 'g'))?.length ?? 0;
      if (n > 0) found[rel(file)] = n;
    }
    const wrong = [...new Set([...Object.keys(found), ...Object.keys(bare)])].flatMap((file) => {
      const allowed = bare[file]?.calls ?? 0;
      const n = found[file] ?? 0;
      return n === allowed ? [] : [`${file} has ${n} ${fn}( where ${allowed} is allowed; use formatDatedClock in client/src/lib/run-time.ts`];
    });
    expect(wrong).toEqual([]);
  });

  /*
    #1024: five hooks each called their settings write by hand, so what one had learnt about a lost answer or a late read never reached the others. A hook now
    hands the function to `useSettingSave`, which is why the rule looks for a CALL and passes a reference.
  */
  const SAVE_HOME = 'client/src/hooks/useSettingSave.ts';
  const SETTING_WRITE = /\b(updateTickConfig|updateWatchdogConfig|updateTimeZone|updateReviewSetting|updateHeadlessSetting|updatePrMergeConfig)\s*\(/;

  function settingWriters(files: readonly { name: string; src: string }[]): string[] {
    return files.flatMap(({ name, src }) => {
      const hit = name === SAVE_HOME ? null : SETTING_WRITE.exec(stripComments(src));
      return hit ? [`${name} calls ${hit[1]}; hand it to ${SAVE_HOME}`] : [];
    });
  }

  it('a settings write is called by useSettingSave.ts only (#1024)', () => {
    const files = sourceFiles(join(CLIENT, 'hooks')).map((file) => ({ name: rel(file), src: readFileSync(file, 'utf8') }));
    // Each of the six still hands its write over, so a renamed function cannot leave the rule looking for nothing.
    const handed = files.flatMap(({ src }) => [...stripComments(src).matchAll(/\bwrite: (\w+),/g)].map((m) => m[1]));
    const writes = ['updateHeadlessSetting', 'updatePrMergeConfig', 'updateReviewSetting', 'updateTickConfig', 'updateTimeZone', 'updateWatchdogConfig'];
    expect(handed.sort()).toEqual(writes);
    for (const write of handed) expect(SETTING_WRITE.test(`${write}(`)).toBe(true);
    expect(settingWriters(files)).toEqual([]);
  });

  it('the settings-write rule fails a hook that calls one, and passes a reference and a comment', () => {
    const planted = [
      { name: 'client/src/hooks/usePlanted.ts', src: 'const fresh = await updateTimeZone(zone);' },
      { name: 'client/src/hooks/useGood.ts', src: '// it used to call updateTimeZone(zone)\nuseSettingSave({ write: updateTimeZone, install });' }
    ];
    expect(settingWriters(planted)).toEqual([`client/src/hooks/usePlanted.ts calls updateTimeZone; hand it to ${SAVE_HOME}`]);
  });

  /*
    #1142: the rule above sees hooks only, and five dashboards writes sat in a page, where a write that had landed behind a 500 was drawn as a failed one. So the
    writes are found by the ROUTE they post to, and whoever calls one has to ask `writeFailure` what its rejection means, or hand it to `useSettingSave`.
  */
  const SETTING_ROUTE =
    /['"`]\/api\/(?:settings\/|dashboards\/|trackers\/sync|gitlab\/sync|ticks\/|agents\/watchdog\/config|pr-merge\/config|jira\/(?:\$\{path\}|(?:boards|boards\/delete|repos|skills|repo-defaults)['"`]))/;
  const SETTING_POST = /\b(?:sendJson|postJson|postSetupWrite)\s*(?:<[^(]*>)?\(/;
  const CLASSIFIES = /\b(?:writeFailure|useSettingSave|useWholeSetting)\s*(?:<[^(]*>)?\(/;

  const UNCLASSIFIED: Record<string, string> = {
    'client/src/hooks/useTrackers.ts': 'its own twin: an optimistic map per repo over the same two sentences in lib/http.ts',
    'client/src/hooks/TableColumnsContext.tsx': 'says nothing on screen: a width that was not stored is logged, and the drag keeps it until the reload',
    'client/src/components/jira/JiraBoardSheet.tsx': 'left by #1142: postSetupWrite has another error envelope, and the card needs its own second read',
    'client/src/components/jira/JiraReposGroup.tsx': 'left by #1142: postSetupWrite and saveRepoDefaults, as above',
    'client/src/components/jira/JiraSkillsGroup.tsx': 'left by #1142: postJiraSkillsWrite, as above',
    'client/src/components/jira/GitlabSyncGroup.tsx': 'left by #1142: updateGitlabSync has its own sentence, and the card needs its own second read'
  };

  /** The name and comment-free text of every top-level function of a file. */
  function functionsOf({ name, src }: { name: string; src: string }): { name: string; code: string }[] {
    const file = ts.createSourceFile(name, stripComments(src), ts.ScriptTarget.Latest, true);
    return file.statements.flatMap((s) => (ts.isFunctionDeclaration(s) && s.name ? [{ name: s.name.text, code: s.getText(file) }] : []));
  }

  /** The exported functions of `lib/` that post a setting, the ones that do it through a private helper of their own file (`post` in `lib/dashboards.ts`) included. */
  function settingPosters(lib: readonly { name: string; src: string }[]): string[] {
    return lib.flatMap((file) => {
      const fns = functionsOf(file);
      const direct = fns.filter((f) => SETTING_ROUTE.test(f.code) && SETTING_POST.test(f.code)).map((f) => f.name);
      const posts = fns.filter((f) => direct.includes(f.name) || direct.some((d) => new RegExp(`\\b${d}\\(`).test(f.code)));
      return posts.filter((f) => f.code.startsWith('export ')).map((f) => f.name);
    });
  }

  function unclassified(files: readonly { name: string; src: string }[], posters: readonly string[]): string[] {
    const names = new RegExp(`\\b(?:${posters.join('|')})\\b`);
    return files.flatMap(({ name, src }) => {
      // An import alone is not a use, and a file that posts to the route itself is one.
      const code = stripComments(src).replace(/^import[\s\S]*?from '[^']*';$/gm, '');
      const writes = names.test(code) || (SETTING_ROUTE.test(code) && SETTING_POST.test(code));
      return writes && !CLASSIFIES.test(code) ? [name] : [];
    });
  }

  const clientFiles = (): { name: string; src: string }[] => sourceFiles(CLIENT).map((file) => ({ name: rel(file), src: readFileSync(file, 'utf8') }));
  const inLib = (f: { name: string }): boolean => f.name.startsWith('client/src/lib/');

  it('whoever sends a settings write asks writeFailure what its rejection means (#1142)', () => {
    const files = clientFiles();
    const posters = settingPosters(files.filter(inLib));
    // Pinned by name, so a renamed route or helper cannot leave the rule looking for nothing.
    expect(posters.sort()).toEqual([
      'deleteEntry',
      'deleteJiraBoard',
      'postJiraSkillsWrite',
      'resetTicks',
      'saveEntry',
      'saveHome',
      'saveJiraBoard',
      'saveJiraRepos',
      'saveRepoDefaults',
      'saveSuggestion',
      'setEntryEnabled',
      'updateGitlabSync',
      'updateHeadlessSetting',
      'updatePrMergeConfig',
      'updateReviewSetting',
      'updateTableColumns',
      'updateTickConfig',
      'updateTimeZone',
      'updateWatchdogConfig'
    ]);
    // Equal, not a subset: an entry whose file now classifies has to leave the list.
    const found = unclassified(
      files.filter((f) => !inLib(f)),
      posters
    );
    expect(found.sort()).toEqual(Object.keys(UNCLASSIFIED).sort());
  });

  it('the write-failure rule names a page that prints a rejection as it came, and passes one that classifies it', () => {
    const lib = [
      {
        name: 'client/src/lib/planted.ts',
        src: [
          'async function post(path: string) { return sendJson(`/api/dashboards/${path}`, {}, read); }',
          'export function dropIt(name: string) { return post(name); }',
          "export function readIt() { return sendGet('/api/dashboards/machines', read); }"
        ].join('\n')
      }
    ];
    const posters = settingPosters(lib);
    expect(posters).toEqual(['dropIt']);
    const pages = [
      { name: 'client/src/components/Bad.tsx', src: "import { dropIt } from '../lib/planted';\ndropIt('a').catch((e) => setError(e.message));" },
      { name: 'client/src/components/Inline.tsx', src: "sendJson('/api/settings/new', {}, read).catch((e) => setError(e.message));" },
      { name: 'client/src/components/Good.tsx', src: "dropIt('a').catch((e) => setError(writeFailure(e).message));" },
      { name: 'client/src/components/Reader.tsx', src: '// dropIt is the page below\nreadIt();' }
    ];
    expect(unclassified(pages, posters)).toEqual(['client/src/components/Bad.tsx', 'client/src/components/Inline.tsx']);
  });

  /*
    #915: 41 GETs called `fetch` by hand and 24 of them had no deadline, so each left its surface loading for good on a dropped link. `sendGet` and `sendJson`
    both set one, so a call anywhere else is a request that may never end. A pattern rather than a needle, because `fetch(` is also the tail of `refetch(` and
    a call can be spelled through the global object.
  */
  const FETCH_HOME = 'client/src/lib/http.ts';
  const FETCH_CALL = /(?<![\w$.])(?:(?:window|globalThis|self)\s*\.\s*)?fetch\s*\(/;

  function fetchCallers(files: readonly { name: string; src: string }[]): string[] {
    return files.flatMap(({ name, src }) =>
      name !== FETCH_HOME && FETCH_CALL.test(stripComments(src)) ? [`${name} calls fetch; use sendGet or sendJson in ${FETCH_HOME}`] : []
    );
  }

  it('fetch is called in client/src/lib/http.ts only (#915)', () => {
    const files = sourceFiles(CLIENT).map((file) => ({ name: rel(file), src: readFileSync(file, 'utf8') }));
    // No offenders is also what a scan that skipped a folder or an extension reports, so one file of each kind has to be in it.
    expect(files.map((f) => f.name)).toEqual(
      expect.arrayContaining([FETCH_HOME, 'client/src/App.tsx', 'client/src/hooks/useFetched.ts', 'client/src/components/runs/RunDetail.tsx'])
    );
    expect(fetchCallers(files)).toEqual([]);
    const home = files.find((f) => f.name === FETCH_HOME);
    expect(FETCH_CALL.test(stripComments(home?.src ?? ''))).toBe(true);
  });

  it.each(["await fetch('/api/x')", "window.fetch('/api/x')", "globalThis.fetch('/api/x')", "return cond ? fetch(url) : null"])(
    'the fetch rule names a file that calls %s',
    (src) => {
      expect(fetchCallers([{ name: 'client/src/planted.ts', src }])).toEqual([`client/src/planted.ts calls fetch; use sendGet or sendJson in ${FETCH_HOME}`]);
    }
  );

  /*
    #1026: `sendJson` used to return the `Response`, and each of its 24 callers read the body after the deadline had been cleared. An export that hands back a
    `Response` is that hole however it is spelled, so the type checker is asked what each export gives its caller: a default export, an alias, an inferred
    type and a `Response` inside an object all read the same to it, where matching the source text saw only the spellings somebody had thought of. `any` is
    refused as well, because it can hide a `Response` — and it is what `Response` itself would turn into if the DOM types ever failed to load.

    What it deliberately does not cover, so an empty result claims no more than this:
    - a `Response` whose type was given up: cast to another type, typed `unknown` (as `postJson`'s `body` rightly is), or thrown;
    - a piece of one under a type of its own: the `body` stream, a bound `res.text`, a `Pick<Response, 'text'>`;
    - a `Response` that reaches the caller through a parameter: given to a callback, which is what a reader is, or written into an object passed in. A
      reader may return the `Response` it is given; that is the caller's file, which this rule does not read;
    - an object whose type is declared in another file and holds one among its members (`window`, whose `fetch` is one): such a type is opened for what a call
      to it returns and for its type arguments only. For the DOM and ES types that is the choice; no file of ours is meant, since `http.ts` imports none.
  */
  const libFiles = new Map<string, ts.SourceFile | undefined>();

  /** What `src`, standing in for `http.ts`, exports as values, and which of those hand back a `Response`. */
  function responseExports(src: string): { exported: string[]; offenders: string[] } {
    const options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
      types: [],
      strict: true,
      noEmit: true
    };
    const host = ts.createCompilerHost(options);
    const read = host.getSourceFile.bind(host);
    const home = join(ROOT, FETCH_HOME);
    // The DOM and ES libraries are parsed once for every case.
    host.getSourceFile = (file, target) => {
      if (file === home) return ts.createSourceFile(file, src, target, true);
      if (!libFiles.has(file)) libFiles.set(file, read(file, target));
      return libFiles.get(file);
    };
    const program = ts.createProgram([home], options, host);
    const sf = program.getSourceFile(home) as ts.SourceFile;
    const checker = program.getTypeChecker();
    const module = checker.getSymbolAtLocation(sf);
    if (module === undefined) throw new Error(`${FETCH_HOME} is not a module`);

    /** The word for what `type` gives away: a `Response`, an `any`, or nothing. */
    const leak = (type: ts.Type, seen: Set<ts.Type>): 'a Response' | 'any' | null => {
      if (seen.has(type)) return null;
      seen.add(type);
      if (type.flags & ts.TypeFlags.Any) return 'any';
      // `Body` is the half of `Response` that is read, and the interface it extends.
      if (type.symbol?.name === 'Response' || type.symbol?.name === 'Body') return 'a Response';
      const inside: (ts.Type | undefined)[] = type.isUnionOrIntersection() ? [...type.types] : [];
      // `<T extends Response>`: a caller that names no `T` is handed the constraint.
      if (type.flags & ts.TypeFlags.Instantiable) inside.push(checker.getBaseConstraintOfType(type));
      // What a call gives back counts wherever the signature is declared: `export const raw = fetch` is typed by the DOM's file, not by this one.
      for (const s of [...type.getCallSignatures(), ...type.getConstructSignatures()]) {
        inside.push(s.getReturnType(), ...(s.getTypeParameters() ?? []).map((p) => p.getDefault()));
      }
      inside.push(...checker.getIndexInfosOfType(type).map((i) => i.type));
      const flags = type.flags & ts.TypeFlags.Object ? (type as ts.ObjectType).objectFlags : 0;
      if (flags & ts.ObjectFlags.Reference) inside.push(...checker.getTypeArguments(type as ts.TypeReference));
      // Members are opened only for a type written in this file, or mapped from another (`Readonly<…>`): a DOM or ES type's own (`AbortSignal.reason`, an
      // `any`) are not what an export hands back.
      if (flags & ts.ObjectFlags.Mapped || type.symbol?.declarations?.some((d) => d.getSourceFile() === sf)) {
        const generic = flags & ts.ObjectFlags.Reference ? (type as ts.TypeReference).target : type;
        if (generic.isClassOrInterface()) inside.push(...checker.getBaseTypes(generic));
        inside.push(...type.getProperties().map((p) => checker.getTypeOfSymbolAtLocation(p, sf)));
      }
      for (const t of inside) {
        const found = t === undefined ? null : leak(t, seen);
        if (found !== null) return found;
      }
      return null;
    };

    const exported: string[] = [];
    const offenders: string[] = [];
    for (const symbol of checker.getExportsOfModule(module)) {
      const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      // An exported interface or type alias gives a caller nothing at run time.
      if (!(target.flags & ts.SymbolFlags.Value)) continue;
      exported.push(symbol.name);
      const found = leak(checker.getTypeOfSymbolAtLocation(target, sf), new Set());
      if (found !== null) offenders.push(`${symbol.name} hands back ${found}, whose body is then read outside the deadline; take the reader instead`);
    }
    return { exported, offenders };
  }

  it('http.ts hands no caller a Response (#1026)', () => {
    const { exported, offenders } = responseExports(readFileSync(join(ROOT, FETCH_HOME), 'utf8'));
    // No offenders is also what a scan that read nothing reports, so the senders have to be among what it read.
    expect(exported).toEqual(expect.arrayContaining(['sendGet', 'sendJson', 'postJson']));
    expect(offenders).toEqual([]);
  });

  it.each([
    ['export async function raw(url: string): Promise<Response> {\n  return fetch(url);\n}', 'raw hands back a Response'],
    ['export const raw = (url: string): Promise<Response | null> => fetch(url);', 'raw hands back a Response'],
    ['async function raw(url: string): Promise<Response> {\n  return fetch(url);\n}\nexport { raw };', 'raw hands back a Response'],
    ['export const raw = (url: string) => fetch(url);', 'raw hands back a Response'],
    ['export default async (url: string): Promise<Response> => fetch(url);', 'default hands back a Response'],
    ['type Reply = Response;\nexport async function raw(url: string): Promise<Reply> {\n  return fetch(url);\n}', 'raw hands back a Response'],
    ['interface Reply extends Response {}\nexport const raw = (url: string): Promise<Reply> => fetch(url);', 'raw hands back a Response'],
    ['export const raw = async (url: string) => ({ res: await fetch(url) });', 'raw hands back a Response'],
    ['export const api = { raw: (url: string) => fetch(url) };', 'api hands back a Response'],
    ['export class Api {\n  raw(url: string) {\n    return fetch(url);\n  }\n}', 'Api hands back a Response'],
    // A signature declared outside `http.ts`: the DOM's own `fetch`, as it is, bound, as a member and as a result.
    ['export const raw = fetch;', 'raw hands back a Response'],
    ['export { fetch as raw };', 'raw hands back a Response'],
    ['export const raw = fetch.bind(null);', 'raw hands back a Response'],
    ['export const api = { raw: fetch };', 'api hands back a Response'],
    ['export const raw = () => fetch;', 'raw hands back a Response'],
    // A `Response` behind a type parameter, an index signature, a mapped type, a generic interface, and the `Body` it extends.
    ['export const raw = <T extends Response>(url: string) => fetch(url) as Promise<T>;', 'raw hands back a Response'],
    ['export const raw = <T = Response>(url: string) => fetch(url) as Promise<T>;', 'raw hands back a Response'],
    ['export const sent: { [url: string]: Promise<Response> } = {};', 'sent hands back a Response'],
    ['export const raw = async (url: string): Promise<Readonly<{ res: Response }>> => ({ res: await fetch(url) });', 'raw hands back a Response'],
    ['interface Reply<T> extends Response { of?: T }\nexport const raw = (url: string): Promise<Reply<1>> => fetch(url);', 'raw hands back a Response'],
    ['export const raw = (url: string): Promise<Body> => fetch(url);', 'raw hands back a Response'],
    ['export const raw = async (url: string): Promise<any> => fetch(url);', 'raw hands back any']
  ])('the Response rule names %j', (planted, message) => {
    const src = readFileSync(join(ROOT, FETCH_HOME), 'utf8');
    expect(responseExports(`${src}\n${planted}\n`).offenders).toEqual([expect.stringContaining(message)]);
  });

  it('the Response rule passes a reader that takes one, and a type that names one', () => {
    const src = 'export type Reader<T> = (res: Response) => T;\nexport const ok = <T>(read: Reader<T>): Promise<T> => fetch("/api/x").then(read);\n';
    expect(responseExports(src)).toEqual({ exported: ['ok'], offenders: [] });
  });

  it('the Response rule passes a DOM object that merely has an `any` among its members', () => {
    const src = 'export const stop = () => new AbortController();\nexport const later = (ms: number) => setTimeout(() => undefined, ms);\n';
    expect(responseExports(src)).toEqual({ exported: ['stop', 'later'], offenders: [] });
  });

  it.each(['refetch()', 'fetchJiraDetail(key)', 'state.refetch()', 'prefetch(url)', '// await fetch(url)', '/* window.fetch(url) */'])(
    'the fetch rule passes %s',
    (src) => {
      expect(fetchCallers([{ name: 'client/src/planted.ts', src }])).toEqual([]);
    }
  );
});

/**
 * #880: a form sheet closed while its save was in flight took the typed draft with it, so the refusal landed on nothing. `FormSheet` holds itself open while
 * `busy`, but only for a composer that passes it. The rule here makes that a decision: every `FormSheet` passes `busy`, or is listed with its reason. Read
 * from source because a sheet that forgets renders exactly like one that does not until a save is refused.
 */
describe('every FormSheet holds itself open during its write (#880)', () => {
  /** A start can take many seconds, the person may want to go on working, and the started session shows on the board without the sheet. */
  const STARTS = 'a launch sheet stays closable while its start runs; the session shows on the board';
  const CLOSABLE: Readonly<Record<string, string>> = {
    'client/src/components/board/LaunchSheet.tsx': STARTS,
    'client/src/components/board/OrchestrateSheet.tsx': STARTS,
    'client/src/components/jira/JiraLaunchSheet.tsx': STARTS
  };

  const sheets = sourceFiles(join(CLIENT, 'components')).flatMap((file) =>
    openings('FormSheet', stripComments(readFileSync(file, 'utf8'))).map((tag) => ({ file: rel(file), busy: /\sbusy=/.test(tag) }))
  );

  it('passes busy, or is a listed launch sheet', () => {
    expect(sheets.length).toBeGreaterThan(0);
    const silent = sheets.filter((s) => !s.busy && CLOSABLE[s.file] === undefined).map((s) => `${s.file} draws a FormSheet without busy`);
    expect(silent).toEqual([]);
  });

  it('lists no exception that no longer needs one', () => {
    const stale = Object.keys(CLOSABLE).filter((file) => !sheets.some((s) => s.file === file && !s.busy));
    expect(stale).toEqual([]);
  });
});

/**
 * #1043: a confirmation whose accept shares a `useAction` guard with other controls was dropped while one of them was out, and closed all the same — the stop
 * or the delete the person had confirmed never went. `ui/Confirm`'s `held` keeps that accept from being pressed, but only for a composer that passes it. So
 * every `Confirm` passes `held`, or is listed with its reason. Read from source for `FormSheet`'s reason above: one that forgets looks right until two
 * requests overlap.
 */
describe('every Confirm is held while its guard is busy (#1043)', () => {
  /** Nothing else can be in flight while such a question is open: the guard is the component's own, and its one other control is the chip the question replaces. */
  const OWN_GUARD = 'the guard serves this question alone, and the chip that opens it is disabled while a request is out';
  const UNSHARED: Readonly<Record<string, string>> = {
    'client/src/components/board/ClaimRelease.tsx': OWN_GUARD,
    'client/src/components/board/GroomGroupLines.tsx': 'a running line draws Stop alone; dismiss and finish share its guard but appear only once the group has ended',
    'client/src/components/board/HoldClear.tsx': OWN_GUARD,
    'client/src/components/board/PlanApprove.tsx': OWN_GUARD,
    'client/src/components/board/ReviewLift.tsx': OWN_GUARD
  };

  const questions = sourceFiles(join(CLIENT, 'components')).flatMap((file) =>
    openings('Confirm', stripComments(readFileSync(file, 'utf8'))).map((tag) => ({ file: rel(file), held: /\sheld=/.test(tag) }))
  );

  it('passes held, or is a listed question with a guard of its own', () => {
    expect(questions.length).toBeGreaterThan(0);
    const silent = questions.filter((q) => !q.held && UNSHARED[q.file] === undefined).map((q) => `${q.file} draws a Confirm without held`);
    expect(silent).toEqual([]);
  });

  it('lists no exception that no longer needs one', () => {
    const stale = Object.keys(UNSHARED).filter((file) => !questions.some((q) => q.file === file && !q.held));
    expect(stale).toEqual([]);
  });
});
