import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { TeardownError } from "@dp-wasm/core";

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

  const options = {
    role: "student",
    memoryBytes: 64 * MiB,
    outputBytes: 1,
    payloadBytes: 1,
    artifactBytes: 1,
  } as const;

  /** A bundle whose Popcorn boots as `boot` (a method body) does. */
  const fakeBundle = async (t: TestContext, boot: string): Promise<URL> => {
    const dir = await mkdtemp(join(tmpdir(), "popcorn-"));
    t.after(() => rm(dir, { recursive: true }));
    await writeFile(
      join(dir, "index.mjs"),
      `export class Popcorn {
        vmWorker = new EventTarget();
        onWorkerMessage = () => undefined;
        boot() { ${boot} }
        deinit() {}
      }`,
    );
    return pathToFileURL(`${dir}/`);
  };

  void it("fails to boot only once the VM's worker has stopped", async (t) => {
    const stopped = Promise.withResolvers<undefined>();
    const failing = new PopcornRuntime({
      bundleUrl: await fakeBundle(t, `return Promise.reject(new Error("no boot"));`),
      workerStopped: () => stopped.promise,
    });
    let settled = false;
    const booting = failing.boot(options).finally(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(settled, false);
    stopped.resolve(undefined);
    await assert.rejects(booting, { message: "no boot" });
  });

  void it("stops the VM's worker if it can't be told the VM booted", async (t) => {
    let stops = 0;
    const failing = new PopcornRuntime({
      bundleUrl: await fakeBundle(t, `return Promise.resolve(this);`),
      workerBooted: () => {
        throw new Error("not told");
      },
      workerStopped: () => {
        stops++;
        return Promise.resolve();
      },
    });
    await assert.rejects(failing.boot(options), { message: "not told" });
    assert.equal(stops, 1);
  });

  void it("reports a worker that may not have stopped as a failed teardown", async (t) => {
    const failing = new PopcornRuntime({
      bundleUrl: await fakeBundle(t, `return Promise.reject(new Error("no boot"));`),
      workerStopped: () => Promise.reject(new Error("still running")),
    });
    await assert.rejects(failing.boot(options), (error: unknown) => {
      assert.ok(error instanceof TeardownError);
      assert.match(error.message, /still running/);
      return true;
    });
  });

  void it("reports a stop hook that throws as a failed teardown", async (t) => {
    const failing = new PopcornRuntime({
      bundleUrl: await fakeBundle(t, `return Promise.reject(new Error("no boot"));`),
      workerStopped: () => {
        throw new Error("no hook");
      },
    });
    await assert.rejects(failing.boot(options), TeardownError);
  });
});
