/**
 * The in-browser runner's own tests, without a runtime: its sandboxes'
 * runtime (see `test/browser/config.ts`).
 */
import { runnerTestConfig } from "./test/browser/config.ts";

export default runnerTestConfig({ root: new URL(".", import.meta.url), runtimes: [] });
