/**
 * @jest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import { Segmented } from '../../client/src/components/ui/Segmented';

const OPTIONS = [
  { value: 'cosy', label: 'Cosy' },
  { value: 'compact', label: 'Compact' }
];

describe('Segmented', () => {
  /*
    Moved out of `settings/SettingsRow.tsx` by task-36 with its behaviour
    untouched (the design spec's §12.1). These cases are that promise written
    down: the group role, the pressed state on the selected option, the change
    callback, and the disabled path for a setting the server cannot act on.
  */
  it('is a group of toggle buttons, one pressed', () => {
    render(<Segmented value="cosy" options={OPTIONS} onChange={jest.fn()} label="Density" />);

    const group = screen.getByRole('group', { name: 'Density' });
    expect(group).toHaveClass('ui-seg');
    expect(screen.getByRole('button', { name: 'Cosy' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Compact' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('marks the selected option with the on class and nothing else', () => {
    render(<Segmented value="compact" options={OPTIONS} onChange={jest.fn()} />);

    expect(screen.getByRole('button', { name: 'Compact' })).toHaveClass('on');
    expect(screen.getByRole('button', { name: 'Cosy' })).not.toHaveClass('on');
  });

  it('reports the clicked value', async () => {
    const onChange = jest.fn();
    render(<Segmented value="cosy" options={OPTIONS} onChange={onChange} />);

    await userEvent.click(screen.getByRole('button', { name: 'Compact' }));

    expect(onChange).toHaveBeenCalledWith('compact');
  });

  it('flips nothing while disabled', async () => {
    const onChange = jest.fn();
    render(<Segmented value="cosy" options={OPTIONS} onChange={onChange} disabled />);

    await userEvent.click(screen.getByRole('button', { name: 'Compact' }));

    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Compact' })).toBeDisabled();
  });

  // One declared-but-not-usable member (Jira's List view until it lands) is disabled on its own: the others still flip, and the disabled one flips nothing.
  it('disables one option on its own and leaves the others working', async () => {
    const onChange = jest.fn();
    render(<Segmented value="cosy" options={[OPTIONS[0], { ...OPTIONS[1], disabled: true }]} onChange={onChange} />);

    expect(screen.getByRole('button', { name: OPTIONS[1].label })).toBeDisabled();
    expect(screen.getByRole('button', { name: OPTIONS[0].label })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: OPTIONS[1].label }));
    expect(onChange).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: OPTIONS[0].label }));
    expect(onChange).toHaveBeenCalledWith(OPTIONS[0].value);
  });
  // The launch sheet's Repository shows basenames and keeps the full path one hover away; an option without a title draws none.
  it('puts an option\'s title on its button and draws none otherwise', () => {
    render(<Segmented value="cosy" options={[{ ...OPTIONS[0], title: '/Users/ada/pay' }, OPTIONS[1]]} onChange={jest.fn()} />);
    expect(screen.getByRole('button', { name: OPTIONS[0].label })).toHaveAttribute('title', '/Users/ada/pay');
    expect(screen.getByRole('button', { name: OPTIONS[1].label })).not.toHaveAttribute('title');
  });
  /**
   * The `pill` variant (DESIGN.md §8.6) — a recessed track under a raised
   * option, the shape `Switch` draws. A prop rather than a second class family
   * (the design spec's §12.1), because Settings' pickers want it and the Runs
   * band's range control, the same component, deliberately does not.
   *
   * Asserted as the class landing BESIDE the base one, not replacing it: the
   * variant is a modifier over `.ui-seg`'s own layout and type, so a build that
   * swapped the classes would lose both.
   */
  it('adds the pill class beside the base one, and only when asked', () => {
    const { rerender } = render(<Segmented value="cosy" options={OPTIONS} onChange={jest.fn()} label="Density" />);
    expect(screen.getByRole('group', { name: 'Density' })).toHaveClass('ui-seg');
    expect(screen.getByRole('group', { name: 'Density' })).not.toHaveClass('ui-seg-pill');

    rerender(<Segmented value="cosy" options={OPTIONS} onChange={jest.fn()} label="Density" skin="pill" />);
    expect(screen.getByRole('group', { name: 'Density' })).toHaveClass('ui-seg');
    expect(screen.getByRole('group', { name: 'Density' })).toHaveClass('ui-seg-pill');
  });

  /**
   * The `track` variant (DESIGN.md §8.11) — the dashboard's `.seg`, which GitHub › PRs' layout switch draws. Beside the base class like `pill`, and never
   * together with it: the two skins set the same properties to different radii, so a group carrying both would be whichever rule came last in the sheet.
   * `skin` is one prop with one value, so "both" can no longer be asked for — the type checker refuses it where a tie-break used to settle it.
   */
  it('adds the track class beside the base one, and the explicit chips skin draws neither variant', () => {
    const { rerender } = render(<Segmented value="cosy" options={OPTIONS} onChange={jest.fn()} label="Layout" skin="track" />);
    expect(screen.getByRole('group', { name: 'Layout' })).toHaveClass('ui-seg', 'ui-seg-track');
    expect(screen.getByRole('group', { name: 'Layout' })).not.toHaveClass('ui-seg-pill');

    rerender(<Segmented value="cosy" options={OPTIONS} onChange={jest.fn()} label="Layout" skin="chips" />);
    expect(screen.getByRole('group', { name: 'Layout' })).toHaveClass('ui-seg');
    expect(screen.getByRole('group', { name: 'Layout' })).not.toHaveClass('ui-seg-pill');
    expect(screen.getByRole('group', { name: 'Layout' })).not.toHaveClass('ui-seg-track');
  });

  // Task 6's state filter reads "Needs you 1": the count rides inside the button, after a space, so the accessible name carries it.
  it('draws an optional count after the label, inside the button', () => {
    render(
      <Segmented
        value="a"
        options={[
          { value: 'a', label: 'Needs you', count: 1 },
          { value: 'b', label: 'Zero', count: 0 },
          { value: 'c', label: 'Plain' }
        ]}
        onChange={jest.fn()}
      />
    );

    const needs = screen.getByRole('button', { name: 'Needs you 1' });
    expect(needs.querySelector('.ui-seg-count')).toHaveTextContent('1');
    expect(needs).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Zero 0' }).querySelector('.ui-seg-count')).toHaveTextContent('0');
    const plain = screen.getByRole('button', { name: 'Plain' });
    expect(plain.querySelector('.ui-seg-count')).toBeNull();
    expect(plain).toHaveAttribute('aria-pressed', 'false');
  });

  // The Inbox triage leads two of its options with a level `Dot`: an optional node before the label, decorative, so the accessible name is still label + count.
  it('draws an optional leading node before the label, hidden from the accessible name', () => {
    render(
      <Segmented
        value="a"
        options={[
          { value: 'a', label: 'Needs you', count: 1, leading: <i data-testid="lead" /> },
          { value: 'b', label: 'Plain', count: 0 }
        ]}
        onChange={jest.fn()}
      />
    );

    const needs = screen.getByRole('button', { name: 'Needs you 1' });
    const lead = screen.getByTestId('lead');
    expect(lead.parentElement).toHaveAttribute('aria-hidden', 'true');
    expect(needs.firstElementChild).toBe(lead.parentElement);
    expect(needs.firstElementChild).toHaveClass('ui-seg-lead');
    expect(screen.getByRole('button', { name: 'Plain 0' }).querySelector('.ui-seg-lead')).toBeNull();
  });

  /*
   * The pointer rests on an option right after it is clicked, and the skins' `background: none` hover rule is more specific than their `.on` rule — so the pick
   * lost its fill at the one moment a reader checks it. jsdom applies no `:hover`, so this pins the rule that answers it; the browser is where it was seen.
   */
  it.each(['pill', 'track'])('keeps the picked option filled under the pointer in the %s skin', (skin) => {
    const css = readFileSync(join(__dirname, '../../client/src/styles.css'), 'utf8');
    const rule = css.match(new RegExp(`\\.ui-seg-${skin} button\\.on:hover:not\\(:disabled\\)[^{}]*\\{([^}]*)\\}`));
    expect(rule?.[1]).toContain('background: var(--strip)');
  });

  it('reserves a count the digits of `countMax`, and leaves a count without one as it was', () => {
    render(
      <Segmented
        value="a"
        options={[
          { value: 'a', label: 'Reserved', count: 3, countMax: 283 },
          { value: 'b', label: 'Plain', count: 3 }
        ]}
        onChange={jest.fn()}
      />
    );
    const count = (name: string): HTMLElement => screen.getByRole('button', { name }).querySelector('.ui-seg-count') as HTMLElement;
    expect(count('Reserved 3').style.minWidth).toBe('3ch');
    expect(count('Reserved 3').style.display).toBe('inline-block');
    expect(count('Plain 3').getAttribute('style')).toBeNull();
  });
});
