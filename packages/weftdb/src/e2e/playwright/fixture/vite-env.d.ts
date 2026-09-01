/**
 * Ambient typing for `VITE_RELAY_URL` only.
 * Avoid `/// <reference types="vite/client" />`: it pulls in a much larger
 * surface than these files need. Merges with
 * `examples/browser/vite-env.d.ts`'s identical pair.
 */
interface ImportMetaEnv {
  readonly VITE_RELAY_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
