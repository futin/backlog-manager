/**
 * Whether a dashboard entry's URL names this machine's own dashboard — the one Home calls. An entry that does is a *local entry*: this Mac again, on an
 * account of its own, launched the way Home is. The answer is judged per read and never stored, so a change of `BM_AGENTS_URL` (or of the entry's URL) moves an
 * entry between local and remote with no migration.
 *
 * Both sides call it: the server against Home's effective URL (`BM_AGENTS_URL`, or `http://127.0.0.1:4173` when unset), and the Settings sheet against the
 * `home.url` the view hands it. They do not spell this machine the same way — the server, inside Docker, reaches the host at `host.docker.internal`, while a
 * person typing in a browser writes `localhost` or `127.0.0.1` — so those names, and `[::1]`, count as one host. Scheme and port must still match: another
 * port on this Mac is another dashboard, and a tailnet or LAN name stays a remote even when it happens to resolve here.
 *
 * It never throws: an unparseable URL on either side, or a scheme other than http(s), answers `false`, which keeps the entry on the remote path — the safe
 * side, since a remote launch sends no account.
 */

const THIS_MACHINE = new Set(['localhost', '127.0.0.1', '[::1]', 'host.docker.internal']);

function originOf(raw: string): { scheme: string; host: string; port: string } | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  // `URL` drops a port equal to the scheme's default, so `http://localhost` and `http://localhost:80` already agree here.
  return { scheme: u.protocol, host: THIS_MACHINE.has(host) ? 'this-machine' : host, port: u.port };
}

export function isThisMachine(url: string, homeUrl: string): boolean {
  const a = originOf(url);
  const b = originOf(homeUrl);
  if (a === null || b === null) return false;
  return a.scheme === b.scheme && a.host === b.host && a.port === b.port;
}
