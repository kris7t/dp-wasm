/**
 * Smoke test of the container image: runs it the way the README documents,
 * so that the entrypoint's cgroup remount and AppArmor profile restoration
 * are exercised for real. Needs Docker on a host with cgroup v2; the image is
 * named by `DP_WASM_IMAGE` (e.g. `npm run test:image` with
 * `DP_WASM_IMAGE=dp-wasm:ci`), and the test is skipped without it.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import { JobResult } from "@dp-wasm/protocol";
import * as z from "zod";

const image = process.env["DP_WASM_IMAGE"];
const example = join(import.meta.dirname, "../../../../examples/fib");
const CONFINED = ["--cap-add", "SYS_ADMIN", "--security-opt", "apparmor=unconfined"];
const USERS = ", each sandbox process as a user of its own \\(uids 2000000000-2000999999\\)";

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

/** Grades `submissions` of the example assignment in a fresh container. */
async function grade(options: string[], submissions: string): Promise<Run> {
  const args = ["run", "--rm", "--network", "none", "-v", `${example}:/work/fib:ro`, ...options];
  try {
    const { stdout, stderr } = await promisify(execFile)(
      "docker",
      [...args, image ?? "", "fib", submissions, "-j", "2"],
      { maxBuffer: 64 * 1024 * 1024 },
    );
    return { code: 0, stdout, stderr };
  } catch (error) {
    const { code, stdout, stderr } = error as { code?: number; stdout: string; stderr: string };
    return { code: code ?? -1, stdout, stderr };
  }
}

void describe("container image", { skip: image === undefined && "set DP_WASM_IMAGE" }, () => {
  void it("refuses to grade without cgroup confinement", async () => {
    const run = await grade([], "fib/submissions/good.exs");
    assert.notEqual(run.code, 0);
    assert.match(run.stderr, /cgroup confinement is not available/);
  });

  void it("grades without cgroups and without privileges when allowed", async () => {
    const unprivileged = ["--cap-drop", "ALL", "--cap-add", "SETUID", "--cap-add", "SETGID"];
    const run = await grade(
      [...unprivileged, "-e", "DP_WASM_CONFINE=auto"],
      "fib/submissions/good.exs",
    );
    assert.equal(run.code, 0, run.stderr);
    assert.doesNotMatch(run.stderr, /dp-wasm-init/);
    assert.match(run.stderr, new RegExp(`^sandbox: no cgroup confinement \\(.*\\)${USERS}$`, "m"));
    const [result] = z.array(JobResult).parse(JSON.parse(run.stdout));
    assert.equal(result?.score, 14);
  });

  void it("grades confined, as separate unprivileged users", async () => {
    const run = await grade(CONFINED, "fib/submissions");
    assert.equal(run.code, 0, run.stderr);
    assert.match(
      run.stderr,
      new RegExp(`^sandbox: cgroup confinement in /sys/fs/cgroup/${USERS}$`, "m"),
    );

    const results = new Map(
      z
        .array(JobResult)
        .parse(JSON.parse(run.stdout))
        .map((result) => [result.submission, result]),
    );
    // Identified by their paths as found in the directory given.
    const result = (name: string) => {
      const found = results.get(`fib/submissions/${name}`);
      assert.ok(found, `no result for ${name}`);
      return found;
    };
    assert.deepEqual([result("good.exs").score, result("good.exs").maxScore], [14, 14]);
    assert.equal(result("broken.exs").status, "compile_error");
    assert.equal(result("evil.exs").score, 0);
    for (const { submission, status, error } of results.values()) {
      assert.notEqual(status, "infrastructure_error", `${submission}: ${error ?? ""}`);
    }
  });
});
