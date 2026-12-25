import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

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
  )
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

  /** The text of each `<FormSheet …>` opening tag. Walks the braces, because a prop's value holds JSX and arrows whose `>` does not end the tag. */
  function openings(code: string): string[] {
    return [...code.matchAll(/<FormSheet\b/g)].map((m) => {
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

  const sheets = sourceFiles(join(CLIENT, 'components')).flatMap((file) =>
    openings(stripComments(readFileSync(file, 'utf8'))).map((tag) => ({ file: rel(file), busy: /\sbusy=/.test(tag) }))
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
