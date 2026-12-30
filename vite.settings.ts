// The parts of the Vite config the tests pin, in a file that imports nothing from Vite. Vite 8 and its React plugin ship as ES modules only, and jest and the
// main tsconfig resolve CommonJS, so neither can load vite.config.ts itself. test/guards/vite-proxy.test.ts and test/server/csp.test.ts read these two objects;
// vite.config.ts passes them on unchanged, and the first of the two also reads that file as text to prove it. A new `server` or `build` value goes here.

const API_PORT = Number(process.env.PORT) || 4322;
// localhost on the host, but the service name when this runs in the compose
// stack — there localhost is the Vite container, not the API's.
const API_TARGET = `http://${process.env.API_HOST || 'localhost'}:${API_PORT}`;

export const server = {
  port: Number(process.env.WEB_PORT) || 5177,
  // Same default and same override as the API (server/src/main.ts): loopback
  // unless BM_BIND widens it, and compose sets 0.0.0.0 so the published
  // 127.0.0.1 port can reach into the container. `host: true` (0.0.0.0) is
  // what this used to be, and allowedHosts below does NOT make that safe —
  // Vite short-circuits `if (net.isIP(hostname) === 4) return true` before it
  // ever consults the list, so http://<lan-ip>:5177 served the whole app and
  // proxied /api to an API with no auth in front of it.
  host: process.env.BM_BIND ?? '127.0.0.1',
  // Vite 403s any Host header it does not recognise; the suffix
  // form covers every node on the tailnet and survives a machine rename.
  allowedHosts: ['.ts.net'],
  // One prefix, on purpose: every server route lives under /api, and
  // test/guards/vite-proxy.test.ts asserts controllers never leave it. A route
  // outside /api would not 404 in dev — Vite's SPA fallback would answer it
  // with index.html.
  proxy: {
    '/api': { target: API_TARGET }
  }
};

export const build = {
  outDir: 'dist',
  emptyOutDir: true,
  // Fonts always ship as files. The served build's CSP (server/src/security.ts)
  // has no font-src, so fonts fall under default-src 'self' and a data: URI
  // is refused — which is what Vite's 4 KiB default did to the smallest
  // @fontsource subsets. `undefined` hands every other asset back to that
  // default; images may still inline, since img-src admits data:.
  // test/server/csp.test.ts pins both halves.
  assetsInlineLimit: (filePath: string): boolean | undefined => (/\.woff2?$/.test(filePath) ? false : undefined)
};
