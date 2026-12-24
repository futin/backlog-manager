import { isThisMachine } from '../../shared/local-dashboard';

/**
 * Whether a dashboard entry's URL names this machine's own dashboard (Home's). The server, in Docker, calls Home at `host.docker.internal`; the person
 * typing an entry in a browser writes `localhost` or `127.0.0.1` — all four aliases are one host. Scheme and port must match; a path never counts.
 */

const DOCKER = 'http://host.docker.internal:4173';
const LOOPBACK = 'http://127.0.0.1:4173';

describe('isThisMachine', () => {
  it('is true for the very same URL', () => {
    expect(isThisMachine(DOCKER, DOCKER)).toBe(true);
  });

  it.each(['http://localhost:4173', 'http://127.0.0.1:4173', 'http://[::1]:4173', 'http://LOCALHOST:4173'])('reads %s as Docker-side home', (url) => {
    expect(isThisMachine(url, DOCKER)).toBe(true);
  });

  it.each(['http://localhost:4173', 'http://host.docker.internal:4173', 'http://[::1]:4173'])('reads %s as loopback home', (url) => {
    expect(isThisMachine(url, LOOPBACK)).toBe(true);
  });

  it('is false on another port', () => {
    expect(isThisMachine('http://localhost:4174', 'http://localhost:4173')).toBe(false);
  });

  it('is false on another host', () => {
    expect(isThisMachine('http://linux-box:4173', 'http://localhost:4173')).toBe(false);
  });

  it('is false on another scheme', () => {
    expect(isThisMachine('https://localhost:4173', 'http://localhost:4173')).toBe(false);
  });

  it('ignores a trailing slash or path', () => {
    expect(isThisMachine('http://localhost:4173/', 'http://localhost:4173')).toBe(true);
    expect(isThisMachine('http://localhost:4173', 'http://localhost:4173/api')).toBe(true);
  });

  it('counts default ports', () => {
    expect(isThisMachine('http://localhost', 'http://localhost:80')).toBe(true);
  });

  it('never throws on what does not parse, and answers false', () => {
    expect(isThisMachine('http://localhost:4173', 'localhost:4173')).toBe(false);
    expect(isThisMachine('', DOCKER)).toBe(false);
    expect(isThisMachine('not a url', 'also not')).toBe(false);
    expect(isThisMachine('ftp://localhost:4173', 'ftp://localhost:4173')).toBe(false);
  });
});
