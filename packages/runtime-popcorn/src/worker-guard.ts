/**
 * Stands between a VM's worker and Popcorn: whatever the VM sends is
 * untrusted, and Popcorn would act on all of it, e.g. evaluate JS for
 * `run_js`.
 */
import { truncate } from "@dp-wasm/core";
import * as z from "zod";

import { describe } from "./describe.ts";
import type { PopcornInstance } from "./popcorn-api.ts";

/** A `PopcornError` as Popcorn's worker serializes it; Popcorn checks `data` by `t`. */
const SerializedError = z.object({ t: z.string(), data: z.unknown() });

/**
 * The messages from a VM's worker that Popcorn may handle, with the payloads
 * its worker sends (see `readWorkerEvent` in its `index.mjs`, and
 * `worker.mjs`). The others serve JS interop, which the sandbox disables
 * (`run_js`, the values it tracks for Elixir, and `await_ready`), and
 * terminal input, which the adapter never sends. An `otp:message` carries
 * what the VM sends, which Popcorn checks as it reads it.
 */
const VmEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("popcorn:boot-vm-ready"), payload: z.object({}) }),
  z.object({ type: z.literal("popcorn:boot-end"), payload: z.object({}) }),
  z.object({ type: z.literal("popcorn:boot-fail"), payload: SerializedError }),
  z.object({
    type: z.literal("popcorn:send-end"),
    payload: z.object({
      id: z.string(),
      result: z.union([
        z.object({ ok: z.literal(true) }),
        z.object({ ok: z.literal(false), error: SerializedError }),
      ]),
    }),
  }),
  z.object({ type: z.literal("otp:stdout"), payload: z.instanceof(Uint8Array) }),
  z.object({ type: z.literal("otp:stderr"), payload: z.instanceof(Uint8Array) }),
  z.object({
    type: z.literal("otp:error"),
    payload: z.object({ kind: z.enum(["abort", "error", "exit"]), data: z.unknown() }),
  }),
  z.object({ type: z.literal("otp:message"), payload: z.unknown() }),
]);
const VM_EVENT_TYPES: ReadonlySet<unknown> = new Set(
  VmEvent.options.map((event) => event.shape.type.value),
);

/** The VM whose worker {@link guardWorker} guards. */
export interface GuardedVm {
  /** Whether the VM has stopped: the worker's messages go to no one then. */
  stopped(): boolean;
  /** Stops the VM as crashed, for `detail`. */
  crash(detail: string): void;
}

/**
 * Lets Popcorn handle only the worker's messages that are {@link VmEvent}s,
 * and crashes the VM on any other. A message it refuses, or any after the VM
 * stopped, goes to no other listener either, such as the one Popcorn adds
 * while booting; nor does a failed boot, which crashes the VM here instead.
 * Should Popcorn fail on a message all the same (it checks an `otp:message`
 * as it reads it), the VM crashes too.
 */
export function guardWorker(popcorn: PopcornInstance, worker: Worker, vm: GuardedVm): void {
  const handle = popcorn.onWorkerMessage;
  if (typeof handle !== "function") throw new Error("unexpected Popcorn API: no onWorkerMessage");
  worker.removeEventListener("message", handle);
  worker.addEventListener("message", (event: MessageEvent) => {
    if (vm.stopped()) {
      event.stopImmediatePropagation();
      return;
    }
    const data: unknown = event.data;
    const type: unknown = (data as { type?: unknown } | null)?.type;
    const name = typeof type === "string" ? truncate(type, 100) : undefined;
    let refusal: string | undefined;
    if (name === undefined) refusal = "the VM sent a malformed message";
    else if (!VM_EVENT_TYPES.has(type)) refusal = `the VM sent ${name}, which the sandbox refuses`;
    else if (!VmEvent.safeParse(data).success) refusal = `the VM sent a malformed ${name}`;
    if (refusal !== undefined) {
      event.stopImmediatePropagation();
      vm.crash(refusal);
      return;
    }
    if (type === "popcorn:boot-fail") {
      // Popcorn would check the error's data, and might throw in its boot
      // listener, which this can't contain. Stopping the VM fails the boot
      // all the same: deinit() settles it.
      event.stopImmediatePropagation();
      const { t, data: cause } = (data as { payload: { t: string; data: unknown } }).payload;
      vm.crash(`boot failed: ${truncate(t, 100)}: ${describe(cause)}`);
      return;
    }
    try {
      handle(event);
    } catch (error) {
      const reason = describe(error instanceof Error ? error.message : error);
      vm.crash(`Popcorn failed on the VM's ${String(name)}: ${reason}`);
    }
  });
}
