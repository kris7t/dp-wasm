import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import type { Vm, VmOwner } from "@dp-wasm/core";

import { PopcornRuntime } from "../src/adapter.ts";

const MiB = 1024 * 1024;

/** Owns a VM booted directly: takes it on as it is, and records it. */
function owner() {
  const adopted: Vm[] = [];
  const own: VmOwner = {
    signal: new AbortController().signal,
    adopt: (vm) => {
      adopted.push(vm);
      return vm;
    },
  };
  return { own, adopted };
}

void describe("PopcornRuntime", () => {
  // No bundle there: memory is checked before it is loaded.
  const runtime = new PopcornRuntime({ bundleUrl: new URL("file:///nonexistent/") });
  const boot = (memoryBytes: number) =>
    runtime.boot(
      {
        role: "student",
        memoryBytes,
        outputBytes: 1,
        payloadBytes: 1,
        artifactBytes: 1,
      },
      owner().own,
    );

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

  void it("ends a VM that failed to boot once its worker has stopped", async (t) => {
    const stopped = Promise.withResolvers<undefined>();
    const failing = new PopcornRuntime({
      bundleUrl: await fakeBundle(t, `return Promise.reject(new Error("no boot"));`),
      workerStopped: () => stopped.promise,
    });
    const { own, adopted } = owner();
    await assert.rejects(failing.boot(options, own), { message: "no boot" });
    let ended = false;
    void adopted[0]?.exited.then(() => (ended = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(ended, false);
    stopped.resolve(undefined);
    assert.equal((await adopted[0]?.exited)?.reason, "crashed");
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
    const { own, adopted } = owner();
    await assert.rejects(failing.boot(options, own), { message: "not told" });
    await adopted[0]?.exited;
    assert.equal(stops, 1);
  });

  void it("disposes of a VM its owner refused, leaving nothing unhandled", async (t) => {
    // A boot that fails when the VM is stopped, as Popcorn's does.
    const refused = new PopcornRuntime({
      bundleUrl: await fakeBundle(
        t,
        `return new Promise((_, reject) => setTimeout(() => reject(new Error("VM exited")), 10));`,
      ),
    });
    const own = {
      signal: new AbortController().signal,
      adopt: () => {
        throw new Error("refused");
      },
    };
    await assert.rejects(refused.boot(options, own), { message: "refused" });
    // An unhandled rejection meanwhile fails the test.
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  void it("ends a VM whose worker may not have stopped unconfirmed", async (t) => {
    for (const workerStopped of [
      () => Promise.reject(new Error("still running")),
      () => {
        throw new Error("still running");
      },
    ]) {
      const failing = new PopcornRuntime({
        bundleUrl: await fakeBundle(t, `return Promise.reject(new Error("no boot"));`),
        workerStopped,
      });
      const { own, adopted } = owner();
      await assert.rejects(failing.boot(options, own), { message: "no boot" });
      const exit = await adopted[0]?.exited;
      assert.equal(exit?.reason, "unconfirmed");
      assert.match(exit.detail ?? "", /still running/);
    }
  });
});
