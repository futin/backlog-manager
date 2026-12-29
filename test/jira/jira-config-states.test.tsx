/**
 * @jest-environment jsdom
 */
import type { ReactElement } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom';

import { JiraChip } from '../../client/src/components/JiraChip';
import { JiraAgentDeck } from '../../client/src/components/jira/JiraAgentDeck';
import { JiraCard } from '../../client/src/components/jira/JiraCard';
import { JiraConnectionGroup } from '../../client/src/components/jira/JiraConnectionGroup';
import { JiraLaunchSheet } from '../../client/src/components/jira/JiraLaunchSheet';
import { JiraReposGroup } from '../../client/src/components/jira/JiraReposGroup';
import { JiraRunMenu } from '../../client/src/components/jira/JiraRunMenu';
import { JiraSessionCard } from '../../client/src/components/jira/JiraSessionCard';
import { JiraSessionList } from '../../client/src/components/jira/JiraSessionList';
import { JiraSetupView } from '../../client/src/components/jira/JiraSetupView';
import { JiraSkillsGroup } from '../../client/src/components/jira/JiraSkillsGroup';
import { JiraTicketPane } from '../../client/src/components/jira/JiraTicketPane';
import { MentionModalHost } from '../../client/src/components/jira/MentionModalHost';
import { SourcesGroup } from '../../client/src/components/settings/SourcesGroup';
import { JiraContext, useJiraContext } from '../../client/src/hooks/JiraContext';
import { JiraMentionsContext, type useJiraMentionsContext } from '../../client/src/hooks/JiraMentionsContext';
import { JiraSessionsContext } from '../../client/src/hooks/JiraSessionsContext';
import { SettingsProvider } from '../../client/src/hooks/useSettings';
import { JIRA_NO_ANSWER, jiraConfig, jiraUnreadLine } from '../../client/src/lib/jira-config';
import type { DeckEntry } from '../../client/src/lib/jira-deck';
import type { JiraMention, JiraMentionIssue, JiraStatusPayload } from '../../shared/types';
import { NoGitlab } from '../helpers/no-gitlab';
import { settle } from '../helpers/settle';
import { AGENTS_ON, ISSUE, detail, link, status } from '../helpers/ticket-body-cases';

/*
  The stored half of `GET /api/jira` as three states (#916; `lib/jira-config.ts`), and every Jira surface drawn in all three.

  With the settings store down the server answers 200, configured, with every stored field EMPTY and the reason in `configUnreadable`. A surface that read a
  field without the flag said "No review skills yet." of settings that were only unread. The type makes the check unavoidable; this table makes sure what is
  drawn after the check claims nothing. A new surface that reads `config` gets a row here.
*/

const REASON = 'database unavailable';
const NO_ANSWER: Pick<JiraStatusPayload, 'boards' | 'repos' | 'repoDefaults' | 'projects' | 'skills' | 'builtinModels'> = {
  boards: [],
  repos: {},
  repoDefaults: {},
  projects: [],
  skills: [],
  builtinModels: {}
};
/** What the server really answers with its store down: the flag, and the stored fields empty beside it. */
const UNREAD = status({ ...NO_ANSWER, configUnreadable: REASON });
/** The same empty fields, read: nothing IS stored. */
const EMPTY = status(NO_ANSWER);

describe('jiraConfig', () => {
  it('is loading before the first answer', () => {
    expect(jiraConfig(null, false)).toEqual({ state: 'loading' });
  });

  it('is unreadable when the request failed and no answer is held', () => {
    expect(jiraConfig(null, true)).toEqual({ state: 'unreadable', reason: JIRA_NO_ANSWER });
  });

  it('is unreadable with the server’s own reason when the answer says so, failed request after it or not', () => {
    expect(jiraConfig(UNREAD, false)).toEqual({ state: 'unreadable', reason: REASON });
    expect(jiraConfig(UNREAD, true)).toEqual({ state: 'unreadable', reason: REASON });
  });

  it('is ready with the stored fields on a normal answer, and stays ready when a later request fails', () => {
    const s = status({ builtinModels: { execute: { model: 'opus', effort: 'high' } } });
    const ready = {
      state: 'ready',
      boards: s.boards,
      repos: s.repos,
      repoDefaults: s.repoDefaults,
      projects: s.projects,
      skills: s.skills,
      builtinModels: s.builtinModels
    };
    expect(jiraConfig(s, false)).toEqual(ready);
    expect(jiraConfig(s, true)).toEqual(ready);
  });

  it('reads an older server’s body, which has no built-in models, as all unset', () => {
    expect(jiraConfig({ ...EMPTY, builtinModels: undefined }, false)).toMatchObject({ state: 'ready', builtinModels: {} });
  });
});

/**
 * The compiler is the guard, so this case is checked by `pnpm run typecheck` and never called: each `@ts-expect-error` fails the typecheck the day the
 * stored field below it can be read from `data` again.
 */
export function storedFieldsDoNotCompile(): unknown[] {
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const { data, config } = useJiraContext();
  return [
    // @ts-expect-error -- the repositories are read through `config`, after a check of its state
    data?.repos,
    // @ts-expect-error -- and so are the skills
    data?.skills,
    // @ts-expect-error -- an unchecked `config` has neither
    config.repos,
    config.state === 'ready' ? config.repos : null
  ];
}

const NOW = Date.now();
const noop = (): void => {};
/** A Run of a configured skill, stored without its name: the only link whose label has to ask the list. */
const SKILL_LINK = link({ sessionId: 'sess-1', state: 'working', action: { skill: 's_0a1b2c3d' }, skillAtSpawn: null });
const ENTRY: DeckEntry = {
  id: 'sess-1',
  state: 'working',
  group: 'working',
  issue: ISSUE,
  parent: null,
  link: SKILL_LINK,
  starting: null,
  startedAt: SKILL_LINK.startedAt,
  since: SKILL_LINK.startedAt
};
const MENTION: JiraMention = {
  commentId: '501',
  author: { accountId: 'acc-lee', name: 'Lee Park' },
  created: new Date(NOW - 3_600_000).toISOString(),
  excerpt: 'can you look',
  url: 'https://acme.atlassian.net/browse/PAY-12?focusedCommentId=501'
};
const MENTIONED: JiraMentionIssue = {
  key: ISSUE.key,
  summary: ISSUE.summary,
  type: ISSUE.type,
  status: ISSUE.status,
  boards: [],
  mentions: [MENTION],
  draft: null,
  session: null
};
/** A second ticket, holding a stored draft: the only state that draws the reply box and its `Redraft`. */
const DRAFTED: JiraMentionIssue = {
  ...MENTIONED,
  key: 'PAY-77',
  draft: { text: 'On it.', at: MENTION.created, sessionId: 'sess-9' }
};
const MENTIONS = {
  data: { configured: true, me: 'Sam Ortiz', polledAt: MENTION.created, issues: [MENTIONED, DRAFTED], dismissed: [] },
  reload: noop
} as unknown as ReturnType<typeof useJiraMentionsContext>;

interface Surface {
  name: string;
  el: ReactElement;
  /** What it says in each state, looked for in the page's markup, so a title counts. `null` in loading: the surface draws nothing yet. */
  loading: string | null;
  unreadable: string;
  /** What it says of settings that were read and are empty — the sentence the other two states must not borrow. */
  empty: string;
  /** What the ready state holds beside empty settings, where the "none" text needs it: a board's project, for a repository to be missing from. */
  ready?: Partial<JiraStatusPayload>;
  /** The sessions payload's links; none unless the surface is about a Run. A live one on the card's own key would hold `Run` before anything else is asked. */
  links?: (typeof SKILL_LINK)[];
  /** A Setup card: a write from it in `unreadable` would go over data nobody can see. Its heading, to look inside that card alone. */
  card?: string;
}

const LINE = jiraUnreadLine(REASON);
const SURFACES: Surface[] = [
  { name: 'JiraSetupView, the Boards card', el: <JiraSetupView onOpenJiraPage={noop} />, loading: 'loading…', unreadable: LINE, empty: 'No boards yet', card: 'Boards' },
  { name: 'JiraReposGroup', el: <JiraReposGroup projects={{ list: [], error: null }} />, loading: 'loading…', unreadable: LINE, empty: 'no repository yet', ready: { projects: [{ key: 'PAY', name: 'Payments' }] }, card: 'Repositories' },
  { name: 'JiraSkillsGroup', el: <JiraSkillsGroup />, loading: 'loading…', unreadable: LINE, empty: 'Settings default', card: 'Skills' },
  { name: 'JiraConnectionGroup', el: <JiraConnectionGroup />, loading: 'Connecting…', unreadable: 'settings unreadable', empty: '<b>—</b>' },
  {
    name: 'JiraTicketPane',
    el: <JiraTicketPane src={ISSUE} detail={detail()} failure={null} sessionLine="—" now={NOW} />,
    loading: 'loading…',
    unreadable: `cannot be read — ${REASON}`,
    empty: 'no repository mapped for PAY'
  },
  {
    name: 'JiraCard',
    el: <JiraCard issue={ISSUE} board={status().boards[0]} me={null} now={NOW} parent={null} session={null} ended={[]} trees={[]} onOpen={noop} onRun={noop} />,
    loading: ISSUE.summary,
    unreadable: LINE,
    empty: 'no repository mapped for PAY'
  },
  { name: 'JiraRunMenu', el: <JiraRunMenu issue={ISSUE} onPick={noop} />, loading: null, unreadable: LINE, empty: 'no repository mapped for PAY' },
  {
    name: 'JiraLaunchSheet',
    el: <JiraLaunchSheet issue={ISSUE} initialAction={{ skill: 's_0a1b2c3d' }} onClose={noop} onStarted={noop} onWrote={noop} />,
    loading: 'loading',
    unreadable: LINE,
    empty: 'skill s_0a1b2c3d'
  },
  {
    name: 'MentionModalHost',
    el: <MentionModalHost issue={MENTIONED} mention={MENTION} position={null} onNext={null} onClose={noop} onOpenPage={null} />,
    loading: 'loading',
    unreadable: LINE,
    empty: 'no repository mapped'
  },
  {
    // `title="…"`: the Repo line says the same words, and the button is what this row is about.
    name: 'MentionModalHost, a stored draft’s Redraft',
    el: <MentionModalHost issue={DRAFTED} mention={MENTION} position={null} onNext={null} onClose={noop} onOpenPage={null} />,
    loading: 'title="loading…"',
    unreadable: `title="${LINE}"`,
    empty: 'title="Map a repository in Jira › Setup first"'
  },
  {
    name: 'JiraSessionCard',
    el: <JiraSessionCard link={SKILL_LINK} now={NOW} busy={false} onUnlink={noop} onStop={() => true} agentsOn />,
    loading: 'a skill',
    unreadable: 'a skill',
    empty: 'deleted skill'
  },
  {
    name: 'JiraSessionList',
    el: (
      <JiraSessionList
        issues={[ISSUE]}
        search=""
        now={NOW}
        childrenOf={new Map()}
        onOpenIssue={noop}
        onRun={noop}
        unavailable={null}
        boardName="Payments"
        onOpenJiraPage={noop}
      />
    ),
    loading: 'a skill',
    unreadable: 'a skill',
    empty: 'deleted skill',
    links: [SKILL_LINK]
  },
  { name: 'JiraAgentDeck', el: <JiraAgentDeck entries={[ENTRY]} now={NOW} onOpenIssue={noop} />, loading: 'a skill', unreadable: 'a skill', empty: 'deleted skill' },
  { name: 'JiraChip', el: <JiraChip section="jira" />, loading: null, unreadable: 'settings unreadable', empty: 'nothing connected' },
  { name: 'SourcesGroup', el: <SourcesGroup onOpenJiraPage={noop} />, loading: 'Jira', unreadable: 'settings unreadable', empty: '0 boards' }
];

/** Every sentence that says nothing is stored. None may be drawn of settings nobody has read. */
const NONE_STORED = ['No review skills yet', 'Settings default', 'no repository mapped', 'no repository yet', 'Map a repository', 'deleted skill', 'No boards yet'];

const realFetch = global.fetch;

beforeEach(() => {
  localStorage.clear();
  global.fetch = jest.fn((input: RequestInfo | URL) => {
    const url = String(input);
    const body = url === '/api/agents/status' ? AGENTS_ON : url.startsWith('/api/jira/issue/') ? detail() : null;
    // Only the two reads these surfaces need answer; every other one stays out, as a slow server's would.
    if (body === null) return new Promise<Response>(() => undefined);
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body), text: () => Promise.resolve('') } as Response);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  global.fetch = realFetch;
});

async function draw(el: ReactElement, data: JiraStatusPayload | null, links: (typeof SKILL_LINK)[] = [], error = false): Promise<string> {
  render(
    <SettingsProvider>
      <NoGitlab>
        <JiraContext.Provider value={{ data, loading: data === null && !error, error, reload: noop }}>
          <JiraSessionsContext.Provider value={{ data: { links, reachable: true, rowsAt: null }, error: null, reload: () => Promise.resolve() }}>
            <JiraMentionsContext.Provider value={MENTIONS}>
              <div className="shell">{el}</div>
            </JiraMentionsContext.Provider>
          </JiraSessionsContext.Provider>
        </JiraContext.Provider>
      </NoGitlab>
    </SettingsProvider>
  );
  await settle();
  return document.body.innerHTML;
}

function claimsNothing(html: string): void {
  for (const text of NONE_STORED) expect(html).not.toContain(text);
}

describe.each(SURFACES)('$name', ({ el, loading, unreadable, empty, ready, links, card }) => {
  it('in the loading state never says that nothing is stored', async () => {
    const html = await draw(el, null, links);
    if (loading === null) expect(html).toBe('<div><div class="shell"></div></div>');
    else expect(html).toContain(loading);
    claimsNothing(html);
  });

  it('in the unreadable state says so and claims nothing', async () => {
    const html = await draw(el, UNREAD, links);
    expect(html).toContain(unreadable);
    claimsNothing(html);
    if (card !== undefined) {
      const group = screen.getByText(card, { selector: '.set-group-title, h2, h3' }).closest('section') as HTMLElement;
      expect(group).toHaveTextContent(LINE);
      for (const b of within(group).queryAllByRole('button')) expect(b).toBeDisabled();
      expect(within(group).queryAllByRole('textbox')).toHaveLength(0);
    }
  });

  it('in the ready state with really empty settings still says what is not there', async () => {
    expect(await draw(el, { ...EMPTY, ...ready }, links)).toContain(empty);
  });
});

describe('beside the table', () => {
  it('a failed first request reads as unreadable too, with its own reason', async () => {
    const html = await draw(<JiraSkillsGroup />, null, [], true);
    expect(html).toContain(jiraUnreadLine(JIRA_NO_ANSWER));
    claimsNothing(html);
  });

  it('a later failed request keeps the cards of the answer it holds', async () => {
    const html = await draw(<JiraReposGroup projects={{ list: [], error: null }} />, status(), [], true);
    expect(html).toContain('~/pay');
    expect(html).not.toContain('cannot be read');
  });

  it('the Skills card’s Review segment, read and empty, says there are none', async () => {
    await draw(<JiraSkillsGroup />, EMPTY);
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: /^Review/ }));
    });
    expect(screen.getByText('No review skills yet.')).toBeInTheDocument();
  });

  it('a Run the server does know holds the chip in its own words, whatever the settings are', async () => {
    const html = await draw(<JiraRunMenu issue={ISSUE} onPick={noop} />, UNREAD, [SKILL_LINK]);
    expect(html).toContain('Running');
    expect(html).not.toContain('cannot be read');
  });

  it.each(['card', 'modal'] as const)('an unread Run in the %s home looks disabled, not only is', async (home) => {
    // A disabled ink split draws like an enabled one, so the dashed skin is the only thing a phone shows.
    await draw(<JiraRunMenu issue={ISSUE} onPick={noop} home={home} />, UNREAD);
    const run = screen.getByRole('button', { name: `Run ${ISSUE.key}` });
    expect(run).toBeDisabled();
    expect(run.closest('.ui-split')).toHaveClass('ui-split-dashed');
  });

  it('a Run that works is not dashed', async () => {
    await draw(<JiraRunMenu issue={ISSUE} onPick={noop} />, status());
    const run = screen.getByRole('button', { name: `Run ${ISSUE.key}` });
    expect(run).toBeEnabled();
    expect(run.closest('.ui-split')).not.toHaveClass('ui-split-dashed');
  });

  it('Redraft of a stored draft gives the reason the repositories are not known', async () => {
    await draw(<MentionModalHost issue={DRAFTED} mention={MENTION} position={null} onNext={null} onClose={noop} onOpenPage={null} />, UNREAD);
    const redraft = screen.getByRole('button', { name: 'Redraft' });
    expect(redraft).toBeDisabled();
    expect(redraft).toHaveAttribute('title', LINE);
  });

  it('the launch sheet of unread settings cannot Start, and asks for no repository', async () => {
    await draw(<JiraLaunchSheet issue={ISSUE} initialAction="execute" onClose={noop} onStarted={noop} onWrote={noop} />, UNREAD);
    expect(screen.getByRole('button', { name: /^Start/ })).toBeDisabled();
    expect(document.body).not.toHaveTextContent('choose a repository');
  });
});
