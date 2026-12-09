import { Catch, HttpStatus } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';

import { DatabaseUnavailableError } from './database-unavailable.error';

/**
 * Maps `DatabaseUnavailableError` to `503 { error: 'database unavailable' }` — the repo's `HttpException({ error })` body shape, so the client's existing
 * error reader needs nothing new. Registered as `APP_FILTER` by `DatabaseModule`, which means every app that imports the module (the server and every test
 * app) carries it; a route never catches the error itself.
 */
@Catch(DatabaseUnavailableError)
export class DatabaseUnavailableFilter implements ExceptionFilter {
  catch(exception: DatabaseUnavailableError, host: ArgumentsHost): void {
    host
      .switchToHttp()
      .getResponse<Response>()
      .status(HttpStatus.SERVICE_UNAVAILABLE)
      .json({ error: exception.message });
  }
}
