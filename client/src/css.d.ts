// `main.tsx` imports its stylesheets for their side effect alone, and since TypeScript 6 the compiler checks that such an import resolves to something. One line,
// not Vite's own `vite/client` types: those would add Vite's globals to the server and the tests too, which this config also compiles.
declare module '*.css';
