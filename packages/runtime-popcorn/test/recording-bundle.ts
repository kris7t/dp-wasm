import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import type { Vm, VmOptions, VmOwner } from "@dp-wasm/core";
import { PopcornRuntime } from "../src/adapter.ts";
import type { PopcornInstance } from "../src/popcorn-api.ts";

export const options = {
  role: "student",
  memoryBytes: 64 * 1024 * 1024,
  outputBytes: 1,
  payloadBytes: 1,
  artifactBytes: 1,
} as const;

/** Owns a VM booted directly: takes it on as it is, and records it. */
export function owner() {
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

/**
 * A bundle whose Popcorn records the worker's messages it handles, and
 * those that reach a listener it adds while booting, as Popcorn does. It
 * reports an `otp:error` as Popcorn does, and fails on an `otp:message`
 * of "fail".
 */
export async function recordingBundle(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "popcorn-"));
  t.after(() => rm(dir, { recursive: true }));
  await writeFile(
    join(dir, "index.mjs"),
    `export const instances = [];
    export class Popcorn {
      vmWorker = new EventTarget();
      handled = [];
      bootListener = [];
      onWorkerMessage = (event) => {
        this.handled.push(event.data.type);
        if (event.data.type === "otp:error") this.opts.onError(event.data.payload);
        if (event.data.payload === "fail") throw new Error("x".repeat(5000));
      };
      constructor(opts) {
        this.opts = opts;
        instances.push(this);
        this.vmWorker.addEventListener("message", this.onWorkerMessage);
      }
      boot() {
        this.vmWorker.addEventListener("message", (event) => this.bootListener.push(event.data?.type));
        if (!globalThis.pendingBoot) return Promise.resolve(this);
        // As Popcorn's: pending until it ends, or until the VM stops.
        return new Promise((_, reject) => (this.failBoot = reject));
      }
      deinit() {
        this.failBoot?.(new Error("VM exited"));
      }
      onEvent(handler) {
        this.handler = handler;
        return () => { this.handler = undefined; };
      }
      tryCall(_server, [operation]) {
        if (operation === "reset") return Promise.resolve({ ok: true, data: { ok: true } });
        // A call Popcorn never ends, as one whose reply it failed on.
        return new Promise(() => undefined);
      }
    }`,
  );
  const bundleUrl = pathToFileURL(`${dir}/`);
  const { instances } = (await import(new URL("index.mjs", bundleUrl).href)) as {
    instances: (Pick<PopcornInstance, "tryCall" | "trySend"> & {
      vmWorker: EventTarget;
      handled: unknown[];
      bootListener: unknown[];
      handler?: (event: unknown) => void;
    })[];
  };
  const runtime = new PopcornRuntime({ bundleUrl });
  const boot = async (overrides: Partial<VmOptions> = {}) => {
    const vm = await runtime.boot({ ...options, ...overrides }, owner().own);
    const popcorn = instances.pop();
    assert.ok(popcorn);
    return { vm, popcorn };
  };
  /** Boots a VM, and has its worker send `data`. */
  const send = async (data: unknown) => {
    const { vm, popcorn } = await boot();
    popcorn.vmWorker.dispatchEvent(new MessageEvent("message", { data }));
    return { vm, popcorn };
  };
  return { runtime, instances, boot, send };
}
