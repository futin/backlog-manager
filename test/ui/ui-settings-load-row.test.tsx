/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

import { SettingsLoadRow } from '../../client/src/components/ui/SettingsRow';

/**
 * #644: the one row a Settings card draws while it has no value to bind a control to. Loading and failed are two states with two names — the hint (where
 * the card says what it could not reach) belongs to the failed one alone, so a card whose first GET is still out never reads "could not reach".
 */
describe('SettingsLoadRow', () => {
  it('reads Loading and draws no hint while not failed', () => {
    const { container } = render(<SettingsLoadRow failed={false}>Could not reach the thing.</SettingsLoadRow>);
    expect(screen.getByText('Loading')).toHaveClass('set-name');
    expect(screen.queryByText(/Could not reach/)).toBeNull();
    expect(container.querySelector('.set-row.set-row-stacked')).not.toBeNull();
  });

  it('reads Unavailable and draws the hint once failed', () => {
    render(<SettingsLoadRow failed>Could not reach the thing.</SettingsLoadRow>);
    expect(screen.getByText('Unavailable')).toHaveClass('set-name');
    expect(screen.getByText('Could not reach the thing.')).toHaveClass('set-hint');
    expect(screen.queryByText('Loading')).toBeNull();
  });
});
