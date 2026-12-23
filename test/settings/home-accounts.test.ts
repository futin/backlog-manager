import { homeAccountOptions, NO_ACCOUNT_LIST } from '../../client/src/lib/home-accounts';
import type { HomeAccount, HomeAccounts } from '../../shared/types';

/** The words the Home sheet's `Account` select offers (home account selector): pure, so every shape of the dashboard's answer is a row here. */

const MAIN: HomeAccount = { id: 'a-1', name: 'Studio Main', plan: 'Max 20×', signedIn: true, fiveHourPct: 40, weekPct: 51 };
const SECOND: HomeAccount = { id: 'b-2', name: 'Studio Secondary', plan: 'Max 5×', signedIn: true, fiveHourPct: 15, weekPct: 6 };
const list = (accounts: HomeAccount[] | null, defaultId: string | null = MAIN.id): HomeAccounts => ({ accounts, defaultId });
const STORED = { id: SECOND.id, name: 'Studio Secondary' };
const second = (over: Partial<HomeAccount>) => homeAccountOptions(list([MAIN, { ...SECOND, ...over }]), null)?.[2];

describe('homeAccountOptions', () => {
  it('offers the default first, by the name of the account it is, then every account with its plan and windows', () => {
    expect(homeAccountOptions(list([MAIN, SECOND]), null)).toEqual([
      { value: '', label: 'Dashboard default · Studio Main' },
      { value: MAIN.id, label: 'Studio Main · Max 20× · 5 h 40% · week 51%' },
      { value: SECOND.id, label: 'Studio Secondary · Max 5× · 5 h 15% · week 6%' }
    ]);
  });

  it.each([
    ['names none', null],
    ['names one that is not listed', 'z-9']
  ])('reads Dashboard default alone when the dashboard %s', (_name, defaultId) => {
    expect(homeAccountOptions(list([MAIN, SECOND], defaultId), null)?.[0]).toEqual({ value: '', label: 'Dashboard default' });
  });

  it.each([
    ['no plan', { plan: null }, 'Studio Secondary · 5 h 15% · week 6%'],
    ['no percentages', { fiveHourPct: null, weekPct: null }, 'Studio Secondary · Max 5×'],
    ['one percentage', { fiveHourPct: null }, 'Studio Secondary · Max 5× · week 6%'],
    ['a fraction', { fiveHourPct: 87.4 }, 'Studio Secondary · Max 5× · 5 h 87% · week 6%'],
    ['a blown window', { fiveHourPct: 130 }, 'Studio Secondary · Max 5× · 5 h 100% · week 6%']
  ])('leaves out what the dashboard does not know: %s', (_name, over, label) => {
    expect(second(over)).toEqual({ value: SECOND.id, label });
  });

  it('disables an account without a login and says so instead of its figures, stored or not', () => {
    const gone = { value: SECOND.id, label: 'Studio Secondary · no login', disabled: true };
    expect(second({ signedIn: false })).toEqual(gone);
    expect(homeAccountOptions(list([MAIN, { ...SECOND, signedIn: false }]), STORED)?.[2]).toEqual(gone);
  });

  it.each([
    ['one account', list([MAIN])],
    ['no account', list([])],
    ['no list', NO_ACCOUNT_LIST]
  ])('is null, the text field, for %s with nothing stored', (_name, answer) => {
    expect(homeAccountOptions(answer, null)).toBeNull();
  });

  it('with an account stored offers the default and that account even then, so the pick can be undone', () => {
    expect(homeAccountOptions(list([SECOND], SECOND.id), STORED)).toEqual([
      { value: '', label: 'Dashboard default · Studio Secondary' },
      { value: SECOND.id, label: 'Studio Secondary · Max 5× · 5 h 15% · week 6%' }
    ]);
    expect(homeAccountOptions(list([MAIN]), STORED)).toEqual([
      { value: '', label: 'Dashboard default · Studio Main' },
      { value: SECOND.id, label: 'Studio Secondary · not found' }
    ]);
  });

  it('names a stored account by its stored name alone when the list could not be read', () => {
    expect(homeAccountOptions(NO_ACCOUNT_LIST, STORED)).toEqual([
      { value: '', label: 'Dashboard default' },
      { value: SECOND.id, label: 'Studio Secondary' }
    ]);
  });

  it('keeps a stored account the list lacks, as not found, by its stored name or else its id', () => {
    expect(homeAccountOptions(list([MAIN, SECOND]), { id: 'c-3', name: 'Old one' })?.[3]).toEqual({ value: 'c-3', label: 'Old one · not found' });
    expect(homeAccountOptions(list([MAIN, SECOND]), { id: 'c-3', name: null })?.[3]).toEqual({ value: 'c-3', label: 'c-3 · not found' });
  });

  it('names a listed account by the list, not by the name stored when it was picked', () => {
    expect(homeAccountOptions(list([MAIN, SECOND]), { id: SECOND.id, name: 'Before the rename' })?.[2].label).toBe('Studio Secondary · Max 5× · 5 h 15% · week 6%');
  });
});
