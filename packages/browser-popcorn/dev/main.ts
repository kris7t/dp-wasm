/**
 * The development page: opens a runner and leaves it to the console
 * (`dpWasm.grade(job)`).
 */
import { BrowserGrader, loadSandboxFiles } from "@dp-wasm/browser";
import type { GraderSource, JobSpec } from "@dp-wasm/core";

const status = document.getElementById("status");
const files = await loadSandboxFiles(new URL("/dp-wasm/manifest.json", location.href));
const grader = await BrowserGrader.open({ files });
if (status) status.textContent = "Ready.";

Object.assign(globalThis, {
  dpWasm: { grade: (job: JobSpec<GraderSource>) => grader.grade(job) },
});
