/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

import { SettingsErrorRow, SettingsLoadRow, SettingsNotSaved } from '../../client/src/components/ui/SettingsRow';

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

/**
 * #658: the error row a Settings card draws under its rows — once typed by hand in eleven places, six of them the same "Not saved" sentence. The row is an
 * alert by default (a refused save or read is news the reader did not ask for); a static notice opts out.
 */
describe('SettingsErrorRow', () => {
  it('draws the message in the error span inside an alert row', () => {
    const { container } = render(<SettingsErrorRow>Path refused.</SettingsErrorRow>);
    const row = screen.getByRole('alert');
    expect(row).toHaveClass('set-row', 'set-error-row');
    expect(screen.getByText('Path refused.')).toHaveClass('set-error');
    expect(container.querySelectorAll('.set-error-row')).toHaveLength(1);
  });

  it('drops the alert role when alert is false', () => {
    const { container } = render(<SettingsErrorRow alert={false}>No projects.</SettingsErrorRow>);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(container.querySelector('.set-row.set-error-row .set-error')).toHaveTextContent('No projects.');
  });
});

describe('SettingsNotSaved', () => {
  it('reads the singular sentence by default', () => {
    render(<SettingsNotSaved error={{ message: 'boom', refused: true, valueKnown: true }} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Not saved — boom. The value shown is the one still on the server.');
  });

  it('reads the plural sentence when plural', () => {
    render(<SettingsNotSaved error={{ message: 'boom', refused: true, valueKnown: true }} plural />);
    expect(screen.getByRole('alert')).toHaveTextContent('Not saved — boom. The values shown are the ones still on the server.');
  });

  // #1024: after a save nobody answered, neither "Not saved" nor "still on the server" is known to be true.
  it('claims nothing about an unanswered save while the value is unknown', () => {
    render(<SettingsNotSaved error={{ message: 'the server did not answer — it may be saved', refused: false, valueKnown: false }} />);
    expect(screen.getByRole('alert')).toHaveTextContent(/^The server did not answer — it may be saved\.$/);
  });
});
