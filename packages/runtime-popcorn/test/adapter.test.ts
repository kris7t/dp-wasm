import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import { PopcornRuntime } from "../src/adapter.ts";

const MiB = 1024 * 1024;

void describe("PopcornRuntime", () => {
  // No bundle there: memory is checked before it is loaded.
  const runtime = new PopcornRuntime({ bundleUrl: new URL("file:///nonexistent/") });
  const boot = (memoryBytes: number) =>
    runtime.boot({
      role: "student",
      memoryBytes,
      outputBytes: 1,
      payloadBytes: 1,
      artifactBytes: 1,
    });

  void it("rejects memory it can't enforce instead of changing it", async () => {
    for (const [memoryBytes, given] of [
      [32 * MiB, "32 MiB"],
      [4096 * MiB, "4 GiB"],
      [100_000_000, "100000000 bytes"],
    ] as const) {
      await assert.rejects(boot(memoryBytes), {
        message: `invalid VM memory: popcorn takes 64 MiB to 2 GiB, in multiples of 1 MiB, not ${given}`,
      });
    }
  });

  void it("fails to boot only once the VM's worker has stopped", async (t) => {
    // A bundle whose VM doesn't boot.
    const dir = await mkdtemp(join(tmpdir(), "popcorn-"));
    t.after(() => rm(dir, { recursive: true }));
    await writeFile(
      join(dir, "index.mjs"),
      `export class Popcorn {
        vmWorker = new EventTarget();
        onWorkerMessage = () => undefined;
        boot() { return Promise.reject(new Error("no boot")); }
        deinit() {}
      }`,
    );
    const stopped = Promise.withResolvers<undefined>();
    const failing = new PopcornRuntime({
      bundleUrl: pathToFileURL(`${dir}/`),
      workerStopped: () => stopped.promise,
    });
    let settled = false;
    const booting = failing
      .boot({
        role: "student",
        memoryBytes: 64 * MiB,
        outputBytes: 1,
        payloadBytes: 1,
        artifactBytes: 1,
      })
      .finally(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(settled, false);
    stopped.resolve(undefined);
    await assert.rejects(booting, { message: "no boot" });
  });
});
