import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { describe, it } from "node:test";

import { RemoteVmProvider, RpcPeer, serveVmProvider, type Vm, type VmExit } from "@dp-wasm/core";

import { encodeFrame } from "../src/frames.ts";
import { streamChannel } from "../src/ipc-channel.ts";

const limits = { maxMessageBytes: 1_000_000, maxQueuedBytes: 1_000_000 };
const UNLIMITED = { maxIncomingRequests: Infinity };
const options = {
  role: "student",
  memoryBytes: 1,
  outputBytes: 1,
  payloadBytes: 1,
  artifactBytes: 1,
} as const;

/**
 * A pipe whose writes complete later, as writes to a file descriptor do:
 * what is written waits in the writable's queue until then.
 */
function pipe() {
  const readable = new PassThrough();
  const writable = new Writable({
    write(chunk: Buffer, _encoding, done) {
      setImmediate(() => {
        readable.write(chunk);
        done();
      });
    },
    final(done) {
      setImmediate(() => {
        readable.end();
        done();
      });
    },
  });
  return { readable, writable };
}

/** Two ends of a channel over such pipes. */
function pair() {
  const toB = pipe();
  const toA = pipe();
  return {
    a: streamChannel(toA.readable, toB.writable, limits),
    b: streamChannel(toB.readable, toA.writable, limits),
  };
}

void describe("streamChannel", () => {
  void it("stops at a local close at every chunk boundary", async () => {
    const bytes = Buffer.concat([encodeFrame({ n: 1 }), encodeFrame({ n: 2 })]);
    for (let i = 0; i <= bytes.length; i++) {
      const input = new PassThrough();
      const receiver = streamChannel(input, new PassThrough(), limits);
      const seen: unknown[] = [];
      const closed = Promise.withResolvers<undefined>();
      receiver.onClose(() => {
        closed.resolve(undefined);
      });
      receiver.onMessage((message) => {
        seen.push(message);
        receiver.close();
      });
      input.write(bytes.subarray(0, i));
      if (!input.destroyed) input.end(bytes.subarray(i));
      await closed.promise;
      assert.deepEqual(seen, [{ n: 1 }]);
    }
  });

  void it("delivers what was sent before it was closed, then closes", async () => {
    const { a, b } = pair();
    const events: unknown[] = [];
    const closed = Promise.withResolvers<undefined>();
    b.onMessage((message) => events.push(message));
    b.onClose(() => {
      events.push("closed");
      closed.resolve(undefined);
    });
    let aClosed = false;
    a.onClose(() => {
      aClosed = true;
    });
    a.send({ last: "report" });
    a.close();
    assert.throws(() => {
      a.send({ too: "late" });
    }, /channel closed/);
    await closed.promise;
    assert.deepEqual(events, [{ last: "report" }, "closed"]);
    assert.ok(aClosed);
  });

  void it("drops what wasn't written when it aborts on an invalid message", async () => {
    const toB = new PassThrough();
    const toA = new PassThrough();
    const invalid: string[] = [];
    const a = streamChannel(toA, toB, {
      ...limits,
      maxMessageBytes: 10,
      onInvalid: (reason) => invalid.push(reason),
    });
    const closed = Promise.withResolvers<undefined>();
    a.onClose(() => {
      closed.resolve(undefined);
    });
    const b = streamChannel(toB, toA, limits);
    b.send({ far: "more than ten bytes" });
    await closed.promise;
    assert.equal(invalid.length, 1);
  });
});

void describe("a host process's last report", () => {
  void it("reaches the coordinator though the host closes the channel right after", async () => {
    const toClient = pipe();
    const toServer = pipe();
    const server = new RpcPeer(
      streamChannel(toServer.readable, toClient.writable, limits),
      UNLIMITED,
    );
    const client = new RemoteVmProvider(
      new RpcPeer(streamChannel(toClient.readable, toServer.writable, limits), UNLIMITED),
    );
    // A VM whose teardown its host can't confirm: it reports that, and closes.
    const ended = Promise.withResolvers<VmExit>();
    const vm = {
      runtime: "fake",
      exited: ended.promise,
      dispose: () => {
        ended.resolve({ reason: "unconfirmed", detail: "its worker may still run" });
      },
    } as unknown as Vm;
    serveVmProvider(server, {
      lease: (_runtime, _options, owner) => Promise.resolve(owner.adopt(vm)),
      close: () => Promise.resolve(),
    });
    const leased = await client.lease("fake", options, {
      signal: new AbortController().signal,
      adopt: (created) => created,
    });
    leased.dispose();
    assert.deepEqual(await leased.exited, {
      reason: "unconfirmed",
      detail: "its worker may still run",
    });
  });
});
