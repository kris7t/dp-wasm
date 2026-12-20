/**
 * The in-browser runner's tests (`npm run test:browser`): one project per
 * runtime, each with the runner's config (`packages/browser/test/browser/config.ts`).
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { projects: ["packages/browser-*/vitest.config.ts"] },
});
