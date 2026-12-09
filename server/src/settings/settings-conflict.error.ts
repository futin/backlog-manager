/**
 * Thrown by `SettingsRepository.update` when a compare-and-set lost twice in a row: another writer changed the same settings document between this call's read
 * and its write, both times. Answered `409 { error: <message> }` by the global filter in `database/database-unavailable.filter.ts` (one filter, two error types),
 * so a route never builds it. The copy is a Global Constraint of the Mongo state-store plan, byte for byte.
 */
export const SETTINGS_CONFLICT_MESSAGE = 'settings changed while saving — try again; nothing was written';

export class SettingsConflictError extends Error {
  constructor() {
    super(SETTINGS_CONFLICT_MESSAGE);
    this.name = 'SettingsConflictError';
  }
}
