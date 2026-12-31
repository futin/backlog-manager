import { Catch, HttpStatus } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';

import { SettingsConflictError } from '../settings/settings-conflict.error';
import { DatabaseUnavailableError } from './database-unavailable.error';

/**
 * Maps `DatabaseUnavailableError` to `503 { error: 'database unavailable' }` (or the import-refusal copy it carries) and `SettingsConflictError` to `409 {
 * error: 'settings changed while saving — try again; nothing was written' }` — the repo's `HttpException({ error })` body shape, so the client's existing error
 * reader needs nothing new. One filter, two error types: both are "the database said no" and both are built by a service, never a route. Registered as
 * `APP_FILTER` by `DatabaseModule`, which means every app that imports the module (the server and every test app) carries it; a route catches the error only to
 * degrade a decoration.
 */
@Catch(DatabaseUnavailableError, SettingsConflictError)
export class DatabaseUnavailableFilter implements ExceptionFilter {
  catch(exception: DatabaseUnavailableError | SettingsConflictError, host: ArgumentsHost): void {
    const status = exception instanceof SettingsConflictError ? HttpStatus.CONFLICT : HttpStatus.SERVICE_UNAVAILABLE;
    host.switchToHttp().getResponse<Response>().status(status).json({ error: exception.message });
  }
}
