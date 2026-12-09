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

void describe("RemoteVmProvider", () => {
  void it("takes a grader request as a breach when it runs no graders", async () => {
    const { port1, port2 } = new MessageChannel();
    const log: string[] = [];
    const provider = new RemoteVmProvider(messagePortChannel(port1), {
      graderRequests: 0,
      log: (message) => log.push(message),
    });
    const lost = new Promise((resolve) => {
      provider.onHostLost(resolve);
    });
    const client = new RpcPeer(messagePortChannel(port2), { maxIncomingRequests: Infinity });
    client.request("graderRequest", { vmId: 0, request: {} }).catch(() => undefined);
    assert.deepEqual(await lost, { student: "killed: request for an unknown method" });
    assert.deepEqual(log, ["killed a student host process: request for an unknown method"]);
    port2.close();
  });
});
