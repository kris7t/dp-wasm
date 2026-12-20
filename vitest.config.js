/**
 * The in-browser runner's tests (`npm run test:browser`): its own, and one
 * project per runtime, each with the runner's config
 * (`packages/browser/test/browser/config.ts`).
 * Loaded by Node (`--configLoader native`), which takes workspace packages
 * from source (`--conditions=source`): Vite's default loader bundles them,
 * resolving their imports without that condition, so it would need `dist/`.
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { projects: ["packages/browser/vitest.config.ts", "packages/browser-*/vitest.config.ts"] },
});
