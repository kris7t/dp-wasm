/** Which requests of the editor's another VM answers (see `src/language-host.ts`). */
import assert from "node:assert/strict";
import { beforeEach, describe, it, type TestContext } from "node:test";

import { type LanguageRequest, messagePortChannel, RpcPeer } from "@dp-wasm/core";
import * as z from "zod";

import { LanguageHost } from "../src/language-host.ts";
import { HOST_LANGUAGE, HOST_LANGUAGE_START } from "../src/protocol.ts";

const COMPLETE: LanguageRequest = { op: "complete", source: "a", line: 1, column: 1 };
const FORMAT: LanguageRequest = { op: "format", source: "a" };
const CHECK: LanguageRequest = { op: "check", source: "a", fileName: "a.ex", epoch: 1 };

const COMPLETIONS = [{ label: "abs", kind: "function", detail: "", doc: "" }];
const answered = (value: unknown) => ({ ok: true, value: { ok: true, value } });
const CRASHED = { ok: false, failure: { kind: "crashed", detail: "out of memory" } };
const Asked = z.object({ request: z.object({ op: z.string() }) });

/** What a VM does with a request, by operation: replies, or never does. */
type Vm = Partial<Record<LanguageRequest["op"], unknown>>;
const NEVER = Symbol("never");

/** Host workers in this thread, each of which plays the next of `vms`. */
function language(t: TestContext, ...vms: Vm[]) {
  const asked: string[][] = [];
  class FakeWorker extends EventTarget {
    #peer: RpcPeer | undefined;

    postMessage(port: MessagePort): void {
      const vm = vms[asked.length];
      assert.ok(vm, "started another VM");
      const requests: string[] = [];
      asked.push(requests);
      const peer = new RpcPeer(messagePortChannel(port), { maxIncomingRequests: Infinity });
      peer.handle("ping", () => "pong");
      peer.handle(HOST_LANGUAGE_START, () => null);
      peer.handle(HOST_LANGUAGE, (params) => {
        const { op } = Asked.parse(params).request;
        requests.push(op);
        const reply = vm[op as LanguageRequest["op"]];
        return reply === NEVER ? new Promise(() => undefined) : reply;
      });
      this.#peer = peer;
    }

    terminate(): void {
      this.#peer?.close();
    }
  }
  // Node has none of its own.
  Object.assign(globalThis, { Worker: FakeWorker });
  const host = new LanguageHost("fake");
  t.after(() => {
    host.stop();
    Reflect.deleteProperty(globalThis, "Worker");
  });
  return { host, asked };
}

/** Has the timeouts pass only when told to. */
function timeouts(t: TestContext) {
  const started: AbortController[] = [];
  t.mock.method(AbortSignal, "timeout", () => {
    const controller = new AbortController();
    started.push(controller);
    return controller.signal;
  });
  return started;
}

async function until(condition: () => boolean) {
  while (!condition()) await new Promise((resolve) => setImmediate(resolve));
}

void describe("a request whose VM stopped", () => {
  beforeEach((t) => {
    // Each loss is logged.
    (t as TestContext).mock.method(console, "warn", () => undefined);
  });

  void it("is answered by another VM", async (t) => {
    const { host, asked } = language(t, { complete: CRASHED }, { complete: answered(COMPLETIONS) });
    assert.deepEqual(await host.request(COMPLETE), COMPLETIONS);
    assert.deepEqual(asked, [["complete"], ["complete"]]);
  });

  void it("is given up if the other VM stops, too, but the next request is not", async (t) => {
    const { host, asked } = language(
      t,
      { complete: CRASHED },
      { complete: CRASHED },
      { complete: answered(COMPLETIONS) },
    );
    assert.deepEqual(await host.request(COMPLETE), []);
    assert.equal(asked.length, 2);
    assert.deepEqual(await host.request(COMPLETE), COMPLETIONS);
  });

  void it("is not asked again if it is a check", async (t) => {
    const { host, asked } = language(t, { check: CRASHED }, { check: answered([]) });
    assert.equal(await host.request(CHECK), null);
    assert.equal(asked.length, 1);
    assert.deepEqual(await host.request(CHECK), []);
  });

  void it("is not asked again if the VM was stopped on purpose", async (t) => {
    const { host, asked } = language(t, { complete: NEVER }, { complete: answered(COMPLETIONS) });
    const stopped = host.request(COMPLETE);
    await until(() => asked[0]?.length === 1);
    host.stop();
    assert.deepEqual(await stopped, []);
    assert.equal(asked.length, 1);
    assert.deepEqual(await host.request(COMPLETE), COMPLETIONS);
  });

  void it("is not asked again if the VM was stopped while it started", async (t) => {
    const { host } = language(t, {}, { complete: answered(COMPLETIONS) });
    const stopped = host.request(COMPLETE);
    host.stop();
    assert.deepEqual(await stopped, []);
    assert.deepEqual(await host.request(COMPLETE), COMPLETIONS);
  });

  void it("is answered by another if one beside it took too long, which is not", async (t) => {
    const started = timeouts(t);
    const { host, asked } = language(
      t,
      { format: NEVER, complete: NEVER },
      { format: answered("b"), complete: answered(COMPLETIONS) },
    );
    const slow = host.request(FORMAT);
    await until(() => asked[0]?.length === 1);
    const beside = host.request(COMPLETE);
    await until(() => asked[0]?.length === 2);
    // The first is for starting the VM.
    started[1]?.abort(new Error("timeout"));
    assert.equal(await slow, null);
    assert.deepEqual(await beside, COMPLETIONS);
    assert.deepEqual(asked, [["format", "complete"], ["complete"]]);
  });
});

void it("keeps the VM if only the request failed", async (t) => {
  t.mock.method(console, "debug", () => undefined);
  const failed = { ok: true, value: { ok: false, error: "syntax error" } };
  const { host, asked } = language(t, { format: failed, complete: answered(COMPLETIONS) });
  assert.equal(await host.request(FORMAT), null);
  assert.deepEqual(await host.request(COMPLETE), COMPLETIONS);
  assert.deepEqual(asked, [["format", "complete"]]);
});
