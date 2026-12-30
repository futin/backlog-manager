import { HttpException, Injectable } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';

/**
 * server/src/origin.guard.ts — the only thing standing between a page the developer did
 * not write and a spawned Claude Code session.
 *
 * It sits at the server root, beside `security.ts` and `allowed-hosts.ts` (the two other app-wide request defences), because every module with a POST
 * uses it — it started in `agents/` when `dispatch` was the only POST, and every later module had to reach into that feature module for it (#593). It
 * is listed in no module's `providers:`: Nest's scanner registers each class a controller names in `@UseGuards` as an injectable of that controller's
 * own module, so each host module builds its own instance with nothing declared. That holds only while the constructor is empty. A dependency added
 * here must be resolvable from EVERY host module, and the shape for that is a `@Global()` provider of the dependency itself — never a provider listing
 * of this guard, which `test/guards/server-layering.test.ts` refuses.
 *
 * Until this branch every route in this app was a read-only GET, so "loopback
 * is the access control" (see the BM_BIND invariant) was the whole story. It no
 * longer is: `POST /api/agents/dispatch` starts a session with file-write
 * permission in another repo, and a bind is no defence against a request the
 * developer's OWN browser is tricked into making — the browser is already
 * inside the loopback boundary, so any tab can reach 127.0.0.1:4322 no matter
 * how narrowly this process binds.
 *
 * Nest registers `express.urlencoded` unconditionally on every app
 * (`@nestjs/platform-express/adapters/express-adapter.js`,
 * `registerParserMiddleware`), and `application/x-www-form-urlencoded` is one
 * of the three content types a cross-origin HTML form may post with **no CORS
 * preflight at all**. So without this guard, any page in that browser could
 * auto-submit a hidden form at this API and get a 201 plus a live session
 * carrying an attacker-written prompt. Nothing about that request looks
 * unusual to the server: it arrives on loopback, from the developer's browser,
 * and the body parses.
 *
 * Two independent checks, because each closes a path the other does not:
 *
 *  - **Content type must be `application/json`.** A form cannot send that
 *    without triggering a preflight, and there is deliberately no
 *    `enableCors()` anywhere under `server/src` to answer one — so the browser
 *    itself refuses to make the call. This is the check that actually stops
 *    the form-POST mechanism above.
 *  - **A present `Origin` must be ours.** `fetch()` from another origin can
 *    send `content-type: application/json`, but only after a preflight, so in
 *    a browser the first check already covers it. What it does not cover is
 *    `Origin: null` — what a sandboxed iframe, a `data:` document or a
 *    redirected form sends — which is a value no same-origin request ever
 *    carries. Rejecting a mismatched origin closes that, and costs nothing:
 *    the board's own calls are same-origin by construction
 *    (`connect-src 'self'`).
 *
 * Absent `Origin` is allowed on purpose. curl, a shell script, and the tests
 * send no origin at all, and requiring one would break every non-browser
 * caller while adding nothing — a browser that can be made to omit `Origin` on
 * a POST is a browser bug, not a posture this app can plan around.
 *
 * GET /api/agents/status is deliberately NOT guarded: it is read-only, and
 * every other GET in this app is open by the same posture.
 *
 * **What these two checks do NOT close: DNS rebinding** (bug-22). Both of them
 * are computed from headers one attacking page controls *together*. A page
 * served from evil.test, whose DNS re-resolves to 127.0.0.1 after load, sends
 * `Origin: http://evil.test:4322` and `Host: evil.test:4322` — a perfect match
 * for the check below, which asserts a *relation* between two headers and not
 * an *identity* — and the browser considers that fetch genuinely same-origin,
 * so there is no preflight to withhold and `application/json` rides along for
 * free. Two checks, one bypass. The layer that closes it is
 * `server/src/allowed-hosts.ts`: a Host allowlist, global rather than scoped
 * here, because the same page reaches every GET in this app too. With that
 * gate in front, the equality below inherits the allowlist transitively — an
 * allowlisted `Host` plus equality means an allowlisted `Origin` — which is
 * why nothing in this file changed when it landed.
 */
@Injectable()
export class SameOriginPostGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();

    // Only the media type — a `; charset=utf-8` parameter is ordinary and must
    // not turn a legitimate request into a 403.
    const contentType = String(req.headers['content-type'] ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (contentType !== 'application/json') {
      throw new HttpException({ error: 'this endpoint accepts application/json only' }, 403);
    }

    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin !== '' && !sameOrigin(origin, req.headers.host)) {
      throw new HttpException({ error: 'cross-origin requests are refused' }, 403);
    }

    return true;
  }
}

/**
 * Does `origin` name the host this request was addressed to?
 *
 * Host-and-port only, not the scheme, and that is deliberate. `req.protocol`
 * is `http` for this process in every deployment it actually has — the served
 * build and `pnpm run dev` both speak plain HTTP on loopback — but a
 * `tailscale serve` in front of it (the documented way to reach the board from
 * a phone) terminates TLS and sends `https://…` in `Origin` while the request
 * arriving here is still HTTP. Comparing schemes would 403 that setup for no
 * security gain: a page served over http from this exact host:port is not an
 * attacker we are defending against, since it IS this app.
 *
 * The dev proxy stays inside this too: `vite.settings.ts` sets no
 * `changeOrigin`, so a request through :5177 arrives with `Host: localhost:5177`
 * and `Origin: http://localhost:5177` — a match.
 *
 * `Origin: null` throws in the URL parser and therefore fails the check, which
 * is exactly the point of having it.
 */
function sameOrigin(origin: string, host: string | undefined): boolean {
  if (host === undefined || host === '') return false;
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}
