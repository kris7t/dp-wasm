import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  messagePortChannel,
  RemoteVmProvider,
  RpcClosedError,
  RpcPeer,
  type RpcPeerOptions,
} from "@dp-wasm/core";

/** Two connected peers; `server` gets `options`. */
function peers(options: RpcPeerOptions = { maxIncomingRequests: Infinity }) {
  const { port1, port2 } = new MessageChannel();
  const server = new RpcPeer(messagePortChannel(port1), options);
  const client = new RpcPeer(messagePortChannel(port2), { maxIncomingRequests: Infinity });
  const closed = new Promise<void>((resolve) => {
    server.onClose(resolve);
  });
  return {
    server,
    client,
    closed,
    close: () => {
      port2.close();
    },
  };
}

void describe("RpcPeer", () => {
  void it("closes on a request for an unknown method, reporting why", async () => {
    const reasons: string[] = [];
    const { client, closed, close } = peers({
      maxIncomingRequests: Infinity,
      onViolation: (reason) => reasons.push(reason),
    });
    const reply = client.request("x".repeat(100_000), null);
    await closed;
    assert.deepEqual(reasons, ["request for an unknown method"]);
    close();
    await assert.rejects(reply, RpcClosedError);
  });

  void it("closes on more requests at once than allowed", async () => {
    const reasons: string[] = [];
    const { server, client, closed, close } = peers({
      maxIncomingRequests: 2,
      onViolation: (reason) => reasons.push(reason),
    });
    let served = 0;
    server.handle("wait", () => {
      served++;
      return new Promise(() => undefined);
    });
    for (let i = 0; i < 3; i++) client.request("wait", null).catch(() => undefined);
    await closed;
    assert.equal(served, 2);
    assert.deepEqual(reasons, ["more than 2 requests at once"]);
    close();
  });

  void it("serves any number of requests one after another", async () => {
    const { server, client, close } = peers({ maxIncomingRequests: 1 });
    server.handle("double", (n) => (n as number) * 2);
    for (let i = 0; i < 5; i++) assert.equal(await client.request("double", i), i * 2);
    assert.equal(server.closed, false);
    close();
  });

  void it("truncates error messages in replies", async () => {
    const { server, client, close } = peers();
    server.handle("fail", () => {
      throw new Error("e".repeat(100_000));
    });
    const error = await client.request("fail", null).then(
      () => assert.fail("expected an error"),
      (failure: unknown) => failure as Error,
    );
    assert.ok(error.message.length < 11_000);
    assert.match(error.message, /truncated/);
    close();
  });
});

void describe("RpcPeer", () => {
  /** A peer with `options`, and the raw port to its other end. */
  function rawPeer() {
    const { port1, port2 } = new MessageChannel();
    const reasons: string[] = [];
    const peer = new RpcPeer(messagePortChannel(port1), {
      maxIncomingRequests: Infinity,
      onViolation: (reason) => reasons.push(reason),
    });
    const closed = new Promise<void>((resolve) => {
      peer.onClose(resolve);
    });
    const requests: { id: number }[] = [];
    port2.onmessage = (event: { data: { m?: { t: string; id: number } } }) => {
      if (event.data.m?.t === "req") requests.push(event.data.m);
    };
    const deliver = (message: unknown) => {
      port2.postMessage({ m: message });
    };
    return {
      peer,
      reasons,
      closed,
      requests,
      deliver,
      close: () => {
        port2.close();
      },
    };
  }

  for (const [reason, message] of [
    ["an invalid message", { t: "res", id: 0 }],
    ["a reply to no request", { t: "res", id: 0, ok: true, result: null }],
    ["an unknown event", { t: "evt", name: "x", params: null }],
  ] as const) {
    void it(`closes on ${reason}`, async () => {
      const { reasons, closed, deliver, close } = rawPeer();
      deliver(message);
      await closed;
      assert.deepEqual(reasons, [reason]);
      close();
    });
  }

  void it("takes one late reply to a request it abandoned", async () => {
    const { peer, reasons, closed, requests, deliver, close } = rawPeer();
    const controller = new AbortController();
    const abandoned = peer.request("x", null, controller.signal).catch(() => "aborted");
    controller.abort(new Error("aborted"));
    assert.equal(await abandoned, "aborted");
    const answered = peer.request("x", null);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const [first, second] = requests;
    assert.ok(first && second);
    deliver({ t: "res", id: first.id, ok: true, result: "late" });
    deliver({ t: "res", id: second.id, ok: true, result: "answer" });
    assert.equal(await answered, "answer");
    assert.equal(peer.closed, false);
    deliver({ t: "res", id: first.id, ok: true, result: "again" });
    await closed;
    assert.deepEqual(reasons, ["a reply to no request"]);
    close();
  });
});

void describe("messagePortChannel", () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

  void it("closes on a message over its limit, or that transfers a port, unread", async () => {
    for (const [message, transfer] of [
      [{ text: "x".repeat(1_000) }, []],
      [{ bytes: new Uint8Array(1_000) }, []],
      [new Uint8Array(new ArrayBuffer(1_000), 0, 1), []],
      [new Map(), []],
      [null, [new MessageChannel().port1]],
    ] as const) {
      const { port1, port2 } = new MessageChannel();
      const reasons: string[] = [];
      const received: unknown[] = [];
      const channel = messagePortChannel(port1, {
        maxMessageBytes: 100,
        onInvalid: (reason) => reasons.push(reason),
      });
      const closed = new Promise<void>((resolve) => {
        channel.onClose(resolve);
      });
      channel.onMessage((message) => received.push(message));
      port2.postMessage({ m: message }, [...transfer]);
      await closed;
      assert.deepEqual(received, []);
      assert.match(reasons[0] ?? "", /over 100 bytes/);
      port2.close();
    }
  });

  void it("closes when the other end doesn't read, but not while it does", async () => {
    const sender = (port: MessagePort, reasons: string[]) => {
      const channel = messagePortChannel(port, {
        maxQueuedBytes: 1_000,
        onInvalid: (reason) => reasons.push(reason),
      });
      channel.onMessage(() => undefined);
      return channel;
    };
    const chunk = "x".repeat(400);

    const reading = new MessageChannel();
    const reasons: string[] = [];
    const channel = sender(reading.port1, reasons);
    const receiver = messagePortChannel(reading.port2);
    let received = 0;
    receiver.onMessage(() => received++);
    for (let i = 0; i < 20; i++) {
      for (let j = 0; j < 3; j++) channel.send(chunk);
      await tick();
    }
    assert.equal(received, 60);
    assert.deepEqual(reasons, []);
    channel.close();

    // Its other end never starts, so it acknowledges nothing: 1000 bytes
    // may wait behind the oldest message.
    const idle = new MessageChannel();
    const stuck = sender(idle.port1, reasons);
    for (let j = 0; j < 3; j++) stuck.send(chunk);
    assert.throws(() => {
      stuck.send(chunk);
    }, /channel closed/);
    assert.deepEqual(reasons, ["the other end is not reading its messages"]);
    idle.port2.close();
  });

  void it("closes on an acknowledgement of messages it didn't send", async () => {
    const { port1, port2 } = new MessageChannel();
    const reasons: string[] = [];
    const channel = messagePortChannel(port1, {
      maxQueuedBytes: 1_000,
      onInvalid: (reason) => reasons.push(reason),
    });
    const closed = new Promise<void>((resolve) => {
      channel.onClose(resolve);
    });
    channel.onMessage(() => undefined);
    channel.send("one");
    port2.postMessage({ ack: 2 });
    await closed;
    assert.deepEqual(reasons, ["an acknowledgement of messages it wasn't sent"]);
    port2.close();
  });
});

void describe("RemoteVmProvider", () => {
  void it("closes on a grader request when it runs no graders", async () => {
    const reasons: string[] = [];
    const { server, client, closed, close } = peers({
      maxIncomingRequests: Infinity,
      onViolation: (reason) => reasons.push(reason),
    });
    const provider = new RemoteVmProvider(server, { graderRequests: false });
    client.request("graderRequest", { vmId: 0, request: {} }).catch(() => undefined);
    await closed;
    assert.deepEqual(reasons, ["request for an unknown method"]);
    await provider.close();
    close();
  });
});
