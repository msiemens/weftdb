/**
 * Ambient typing for `VITE_RELAY_URL` only.
 * Avoid `/// <reference types="vite/client" />`: it pulls in a much larger
 * surface than this file needs, and `main.ts` types `import.meta.hot` itself.
 */
interface ImportMetaEnv {
  readonly VITE_RELAY_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
