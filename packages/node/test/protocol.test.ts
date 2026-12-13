/** Compare the coordinator's observations with the order of external events. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import * as z from "zod";

import {
  type Channel,
  type Clock,
  HOST_EXITED,
  HostLostError,
  type HostLosses,
  RemoteVmProvider,
  RpcClosedError,
  RpcPeer,
  vmOptions,
} from "@dp-wasm/core";
import { DEFAULT_LIMITS } from "@dp-wasm/model";
import { explore, simulate } from "../../core/test/simulation.ts";

/** All events are attempted, even if a previous one disconnected the host. */
async function race(clock: Clock, actions: Record<string, () => void>) {
  const order: string[] = [];
  await Promise.all(
    Object.entries(actions).map(
      ([name, act]) =>
        new Promise<void>((resolve) => {
          clock.after(1, () => {
            order.push(name);
            act();
            resolve();
          });
        }),
    ),
  );
  return order;
}

const Request = z.object({
  t: z.literal("req"),
  id: z.int(),
  method: z.string(),
  params: z.unknown(),
});

function connection(deferClose = false) {
  let receive: (message: unknown) => void;
  let end: () => void;
  let closed = false;
  const sent: z.infer<typeof Request>[] = [];
  const close = () => {
    if (closed) return;
    closed = true;
    end();
  };
  const channel: Channel = {
    send(message) {
      sent.push(Request.parse(message));
    },
    onMessage(handler) {
      receive = handler;
    },
    onClose(handler) {
      end = handler;
    },
    close() {
      if (!deferClose) close();
    },
  };
  const peer = new RpcPeer(channel, { maxIncomingRequests: 0 });
  const deliver = (message: unknown) => {
    if (!closed) receive(message);
  };
  const reply = (id: number, result: unknown) => {
    deliver({ t: "res", id, ok: true, result });
  };
  const report = (vmId: number, reason: string) => {
    deliver({ t: "evt", name: "exited", params: { vmId, exit: { reason } } });
  };
  return { peer, sent, close, reply, report };
}

function graderHost() {
  const { peer, sent, reply, report, close } = connection();
  const provider = new RemoteVmProvider(peer, { role: "grader" });
  const losses: HostLosses[] = [];
  provider.onHostLost((loss) => losses.push(loss));
  const lease = async () => {
    const leasing = provider.lease("fake", vmOptions("grader", DEFAULT_LIMITS), {
      signal: new AbortController().signal,
      adopt: (vm) => vm,
    });
    const request = sent.at(-1);
    assert.equal(request?.method, "lease");
    const { vmId } = z.object({ vmId: z.int().nonnegative() }).parse(request.params);
    reply(request.id, null);
    return { vm: await leasing, vmId };
  };
  return { peer, provider, losses, lease, report, close };
}

async function checkVmHistory(clock: Clock, references: readonly number[], id: number) {
  const { peer, provider, losses, lease, report } = graderHost();
  const first = await lease();
  report(first.vmId, "disposed");
  assert.equal((await first.vm.exited).reason, "disposed");
  const retired = [first.vmId];
  for (const ref of references) {
    const stale = retired[ref % retired.length];
    assert.ok(stale !== undefined);
    const { vm, vmId } = await lease();
    assert.ok(!retired.includes(vmId));
    await race(clock, {
      stale: () => {
        report(stale, "crashed");
      },
      current: () => {
        report(vmId, "disposed");
      },
    });
    assert.equal((await vm.exited).reason, "disposed");
    retired.push(vmId);
  }
  assert.equal(peer.closed, false);
  assert.equal(losses.length, 0);
  // Test both the first unissued id and distant ids up to MAX_SAFE_INTEGER.
  const next = Math.max(...retired) + 1;
  report(Math.max(next, id), "crashed");
  assert.equal(peer.closed, true);
  assert.deepEqual(losses, [{ grader: provider.lostReason }]);
}

void describe("sandbox protocol under determined", () => {
  void it("settles each pending RPC from only its first matching response or disconnect", async () => {
    const runs = await explore(async (clock) => {
      const { peer, sent, reply, close } = connection();
      const ask = () =>
        peer.request("call", null).catch((error: unknown) => {
          assert.ok(error instanceof RpcClosedError);
          return "disconnect";
        });
      const both = Promise.all([ask(), ask()]);
      const [a, b] = sent;
      assert.ok(a && b && a.id !== b.id);
      const order = await race(clock, {
        first: () => {
          reply(a.id, "first");
        },
        duplicate: () => {
          reply(a.id, "duplicate");
        },
        second: () => {
          reply(b.id, "second");
        },
        unrelated: () => {
          reply(Number.MAX_SAFE_INTEGER, "unrelated");
        },
        disconnect: close,
      });
      const results = await both;
      assert.deepEqual(
        results,
        [
          order.find((e) => ["first", "duplicate", "disconnect"].includes(e)),
          order.find((e) => ["second", "disconnect"].includes(e)),
        ],
        order.join(", "),
      );
      await assert.rejects(peer.request("call", null), RpcClosedError);
      assert.equal(sent.length, 2);
      return order;
    });
    assert.equal(new Set(runs.map((order) => order.join())).size, 120);
  });

  void it("abandoning a reply leaves other requests on the channel alone", async () => {
    const runs = await explore(async (clock) => {
      const { peer, sent, reply } = connection();
      const controller = new AbortController();
      const reason = new Error("VM ended");
      const first = peer.request("call", null, controller.signal).catch((error: unknown) => {
        assert.equal(error, reason);
        return "abort";
      });
      const second = peer.request("call", null);
      const [a, b] = sent;
      assert.ok(a && b);
      const order = await race(clock, {
        abort: () => {
          controller.abort(reason);
        },
        first: () => {
          reply(a.id, "first");
        },
        second: () => {
          reply(b.id, "second");
        },
      });
      assert.equal(
        await first,
        order.find((event) => event !== "second"),
      );
      assert.equal(await second, "second");
      await assert.rejects(peer.request("call", null, controller.signal), reason);
      assert.equal(sent.length, 2);
      peer.close();
      return order;
    });
    assert.equal(runs.length, 6);
  });

  void it("keeps the first shutdown cause while the channel drains", async () => {
    const runs = await explore(async (clock) => {
      const { peer, sent, close, reply } = connection(true);
      const provider = new RemoteVmProvider(peer, { role: "student" });
      const lease = () =>
        provider.lease("fake", vmOptions("student", DEFAULT_LIMITS), {
          signal: new AbortController().signal,
          adopt: (vm) => vm,
        });
      const first = lease();
      const request = sent[0];
      assert.ok(request);
      reply(request.id, null);
      const vm = await first;
      const waiting = lease().catch((error: unknown) => error);
      const losses: HostLosses[] = [];
      provider.onHostLost((loss) => losses.push(loss));
      const lose = (cause: string) => {
        provider.lose(cause);
        peer.close();
      };
      // Local close rejects RPCs immediately. The transport notifies both
      // ends of closure separately, when the last write finishes.
      const order = await race(clock, {
        heartbeat: () => {
          lose("heartbeat");
        },
        protocol: () => {
          lose("protocol");
        },
        stop: () => {
          provider.stop();
          peer.close();
        },
        disconnect: close,
      });
      const error = await waiting;
      const exit = await vm.exited;
      const trace = order.join();
      const cause = order[0] === "disconnect" ? HOST_EXITED : order[0];
      assert.ok(cause);
      if (cause === "stop") {
        assert.equal(exit.reason, "disposed", trace);
        assert.ok(error instanceof Error && !(error instanceof HostLostError), trace);
        assert.deepEqual(losses, [], trace);
      } else {
        const expected = { student: cause };
        assert.deepEqual(exit, { reason: "host_lost", detail: cause }, trace);
        assert.ok(error instanceof HostLostError, trace);
        assert.deepEqual(error.losses, expected, trace);
        assert.deepEqual(losses, [expected], trace);
      }
      await assert.rejects(lease());
      assert.equal(sent.length, 2, trace);
      return order;
    });
    assert.equal(new Set(runs.map((order) => order.join())).size, 24);
  });

  void it("ignores exits for retired VM ids but reports an unissued id even while idle", async () => {
    const history = fc.array(fc.nat(), { minLength: 1, maxLength: 32, size: "max" });
    const unknown = fc.oneof(fc.constant(0), fc.maxSafeNat());
    await fc.assert(
      fc.asyncProperty(history, unknown, fc.nat(), async (references, id, seed) => {
        await simulate(seed, (clock) => checkVmHistory(clock, references, id));
      }),
    );
  });

  for (const fault of ["malformed", "unknown", "duplicate"] as const) {
    void it(`keeps VM exits separate and attributes host loss once (${fault} report)`, async () => {
      const runs = await explore(async (clock) => {
        const { peer, provider, losses, lease, report, close } = graderHost();
        const a = await lease();
        const b = await lease();
        assert.notEqual(a.vmId, b.vmId);
        const order = await race(clock, {
          report: () => {
            report(a.vmId, "crashed");
          },
          fault: () => {
            if (fault === "unknown") report(Number.MAX_SAFE_INTEGER, "disposed");
            else report(a.vmId, fault === "malformed" ? "invalid" : "disposed");
          },
          stop: () => {
            provider.stop();
            peer.close();
          },
          disconnect: close,
        });
        // Only a valid report can leave the connection open. A bad report
        // naming a live VM also makes that VM's teardown unconfirmed.
        const terminal = order.find(
          (e) => e === "stop" || e === "disconnect" || (e === "fault" && fault !== "duplicate"),
        );
        const remaining = terminal === "stop" ? "disposed" : "host_lost";
        const first = order[0];
        let expected = remaining;
        if (first === "report") expected = "crashed";
        if (first === "fault" && fault === "malformed") expected = "unconfirmed";
        if (first === "fault" && fault === "duplicate") expected = "disposed";
        const trace = order.join(", ");
        assert.equal((await a.vm.exited).reason, expected, trace);
        assert.equal((await b.vm.exited).reason, remaining, trace);
        assert.equal(losses.length, terminal === "stop" ? 0 : 1, trace);
        if (losses.length) assert.deepEqual(Object.keys(losses[0] ?? {}), ["grader"], trace);
        const late: HostLosses[] = [];
        provider.onHostLost((loss) => late.push(loss));
        assert.deepEqual(late, losses, trace);
        return order;
      });
      assert.equal(new Set(runs.map((order) => order.join())).size, 24);
    });
  }
});
