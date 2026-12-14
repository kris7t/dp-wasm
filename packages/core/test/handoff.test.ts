/**
 * Who owns a VM, and what comes of how it ended, whatever the order in
 * which things happen: each ordering is forced with promises and channels
 * the test controls, and each test checks what comes out of it.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  abortable,
  type Channel,
  type GraderHost,
  HostLostError,
  LocalVmProvider,
  messagePortChannel,
  RemoteVmProvider,
  RpcPeer,
  serveVmProvider,
  TeardownError,
  type Vm,
  type VmExit,
  type VmOptions,
  type VmOwner,
  type VmProvider,
} from "@dp-wasm/core";

import { Leases } from "../src/job/leases.ts";
import { VmScope } from "../src/owner.ts";

const UNLIMITED = { maxIncomingRequests: Infinity };
const options: VmOptions = {
  role: "student",
  memoryBytes: 1,
  outputBytes: 1,
  payloadBytes: 1,
  artifactBytes: 1,
};
const tick = () => new Promise((resolve) => setImmediate(resolve));
const pending = (ms = 1_000) => new Promise((resolve) => setTimeout(resolve, ms, "pending"));

/** Waits until `provider` has been asked for a lease (across a channel, that takes a while). */
async function asked(provider: ControlledProvider): Promise<void> {
  while (provider.leases.length === 0) await tick();
}

/**
 * A VM that ends as `exit` says once disposed of (or at once, if `stopped`),
 * and records that it was disposed of; or, if `exit` is `"throws"`, whose
 * `dispose` throws, and which never ends.
 */
class ControlledVm implements Vm {
  readonly runtime = "fake";
  readonly exited: Promise<VmExit>;
  disposed = false;
  readonly #exit: (() => void) | undefined;

  constructor(exit: (() => VmExit) | "throws" = () => ({ reason: "disposed" }), stopped = false) {
    const { promise, resolve } = Promise.withResolvers<VmExit>();
    this.exited = promise;
    if (exit === "throws") return;
    this.#exit = () => {
      resolve(exit());
    };
    if (stopped) this.#exit();
  }

  dispose(): void {
    if (this.#exit === undefined) throw new Error("can't dispose");
    if (this.disposed) return;
    this.disposed = true;
    this.#exit();
  }

  compile(): never {
    throw new Error("not used");
  }
  load(): never {
    throw new Error("not used");
  }
  call(): never {
    throw new Error("not used");
  }
  compileGrader(): never {
    throw new Error("not used");
  }
  runGrader(): never {
    throw new Error("not used");
  }
  recycle(): never {
    throw new Error("not used");
  }
}

/**
 * A provider whose VMs exist, and are adopted, as soon as they are leased,
 * and are ready (or fail) when the test says.
 */
class ControlledProvider implements VmProvider {
  readonly leases: { vm: ControlledVm; ready: PromiseWithResolvers<undefined> }[] = [];
  readonly #create: () => ControlledVm;

  constructor(create: () => ControlledVm = () => new ControlledVm()) {
    this.#create = create;
  }

  async lease(_runtime: string, _options: VmOptions, owner: VmOwner): Promise<Vm> {
    const vm = this.#create();
    const ready = Promise.withResolvers<undefined>();
    this.leases.push({ vm, ready });
    const adopted = owner.adopt(vm);
    await abortable(ready.promise, owner.signal);
    return adopted;
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

/** Owns a VM leased directly: takes it on as it is, and records it. */
function owner(signal: AbortSignal = new AbortController().signal) {
  const adopted: Vm[] = [];
  const own: VmOwner = {
    signal,
    adopt: (vm) => {
      adopted.push(vm);
      return vm;
    },
  };
  return { own, adopted };
}

/** A provider served over a channel, as by a host process. */
function served(provider: VmProvider) {
  const { port1, port2 } = new MessageChannel();
  const server = new RpcPeer(messagePortChannel(port1), UNLIMITED);
  serveVmProvider(server, provider);
  const client = new RemoteVmProvider(new RpcPeer(messagePortChannel(port2), UNLIMITED));
  return { server, client };
}

/** A channel whose messages, and closing, the test delivers. */
function controlledChannel() {
  let receive: (message: unknown) => void = () => undefined;
  const closeHandlers: (() => void)[] = [];
  const sent: { id?: number; params?: { vmId?: number } }[] = [];
  const close = () => {
    for (const handler of closeHandlers.splice(0)) handler();
  };
  const channel: Channel = {
    send: (message) => sent.push(message as (typeof sent)[number]),
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: (handler) => closeHandlers.push(handler),
    close,
  };
  return {
    channel,
    sent,
    deliver: (message: unknown) => {
      receive(message);
    },
    close,
  };
}

void describe("a VM's owner", () => {
  const orderings = {
    "before it exists": async (scope: VmScope) => {
      scope.close();
      await tick();
    },
    "while it boots": async (scope: VmScope) => {
      await tick();
      scope.close();
    },
    "once it was handed out": async (scope: VmScope, provider: ControlledProvider) => {
      await tick();
      provider.leases[0]?.ready.resolve(undefined);
      await tick();
      scope.close();
    },
  };
  for (const [ordering, giveUp] of Object.entries(orderings)) {
    void it(`disposes of it if it gives up ${ordering}`, async () => {
      const scope = new VmScope();
      const provider = new ControlledProvider();
      const lease = scope.lease(provider, "fake", options);
      void lease.vm.catch(() => undefined);
      await giveUp(scope, provider);
      await lease.gone;
      assert.ok(provider.leases.every(({ vm }) => vm.disposed));
    });
  }

  void it("disposes of a VM whose lease failed", async () => {
    const scope = new VmScope();
    const provider = new ControlledProvider();
    const lease = scope.lease(provider, "fake", options);
    await tick();
    provider.leases[0]?.ready.reject(new Error("no boot"));
    await assert.rejects(lease.vm, { message: "no boot" });
    await lease.gone;
    assert.ok(provider.leases[0]?.vm.disposed);
  });
});

void describe("a host process serving VMs", () => {
  const orderings = {
    "before its lease is answered": async (server: RpcPeer, provider: ControlledProvider) => {
      await asked(provider);
      server.close();
    },
    after: async (server: RpcPeer, provider: ControlledProvider) => {
      await asked(provider);
      provider.leases[0]?.ready.resolve(undefined);
      await tick();
      server.close();
    },
  };
  for (const [ordering, close] of Object.entries(orderings)) {
    void it(`disposes of a VM if its channel closes ${ordering}`, async () => {
      const provider = new ControlledProvider();
      const { server, client } = served(provider);
      void client.lease("fake", options, owner().own).catch(() => undefined);
      await close(server, provider);
      await tick();
      assert.equal(provider.leases.length, 1);
      assert.ok(provider.leases[0]?.vm.disposed);
    });
  }

  void it("disposes of a VM its owner disposes of as it adopts it", async () => {
    const provider = new ControlledProvider();
    const { server, client } = served(provider);
    const adopted: Vm[] = [];
    const disposing: VmOwner = {
      signal: new AbortController().signal,
      adopt: (vm) => {
        adopted.push(vm);
        vm.dispose();
        return vm;
      },
    };
    void client.lease("fake", options, disposing).catch(() => undefined);
    await asked(provider);
    assert.equal((await adopted[0]?.exited)?.reason, "disposed");
    assert.ok(provider.leases[0]?.vm.disposed);
    server.close();
  });

  void it("disposes of a VM it is asked to before its lease is answered", async () => {
    const provider = new ControlledProvider();
    const { server, client } = served(provider);
    const { own, adopted } = owner();
    void client.lease("fake", options, own).catch(() => undefined);
    await asked(provider);
    adopted[0]?.dispose();
    assert.equal((await adopted[0]?.exited)?.reason, "disposed");
    assert.ok(provider.leases[0]?.vm.disposed);
    server.close();
  });
});

void describe("the coordinator's end of a host process", () => {
  void it("abandons a cancelled lease RPC without losing the next lease or the VM's exit", async () => {
    // Observe the RPC itself, independently of the promise returned to the owner.
    class Peer extends RpcPeer {
      pending = 0;
      override async request(...args: Parameters<RpcPeer["request"]>) {
        this.pending++;
        try {
          return await super.request(...args);
        } finally {
          this.pending--;
        }
      }
    }
    const { channel, sent, deliver, close } = controlledChannel();
    const peer = new Peer(channel, UNLIMITED);
    const client = new RemoteVmProvider(peer);
    const controller = new AbortController();
    const { own, adopted } = owner(controller.signal);
    const first = client.lease("fake", options, own);
    const reason = new Error("cancelled");
    controller.abort(reason);
    await assert.rejects(first, reason);
    assert.equal(peer.pending, 0);
    await assert.rejects(client.lease("fake", options, own), reason);
    assert.equal(sent.length, 1);
    const [vm] = adopted;
    assert.ok(vm);
    vm.dispose();
    deliver({
      t: "evt",
      name: "exited",
      params: { vmId: sent[0]?.params?.vmId, exit: { reason: "disposed" } },
    });
    assert.equal((await vm.exited).reason, "disposed");
    const next = client.lease("fake", options, owner().own);
    deliver({ t: "res", id: sent[0]?.id, ok: false, error: "late failure" });
    deliver({ t: "res", id: sent[2]?.id, ok: true, result: null });
    const live = await next;
    assert.equal(peer.pending, 0);
    assert.equal(peer.closed, false);
    close();
    assert.equal((await live.exited).reason, "host_lost");
  });

  void it("validates the reply for each VM operation and ignores a late correction", async () => {
    const { channel, sent, deliver, close } = controlledChannel();
    const client = new RemoteVmProvider(new RpcPeer(channel, UNLIMITED));
    const reply = (result: unknown) => {
      deliver({ t: "res", id: sent.at(-1)?.id, ok: true, result });
    };
    const lease = async (role: VmOptions["role"]) => {
      const leasing = client.lease("fake", { ...options, role }, owner().own);
      reply(null);
      return leasing;
    };
    const student = await lease("student");
    const grader = await lease("grader");
    const unused = () => assert.fail("unexpected grader request");
    const host: GraderHost = {
      beginTest: unused,
      call: unused,
      endTest: unused,
      rejectReply: unused,
    };
    const bytes = new Uint8Array([1]);
    const bad = [
      [
        "compile",
        () => student.compile("s", "s", 1),
        { ok: true, artifact: bytes, diagnostics: [] },
      ],
      ["load", () => student.load(bytes, 1, 1), null],
      ["call", () => student.call(bytes), "not bytes"],
      [
        "compileGrader",
        () => grader.compileGrader({ source: "g", fileName: "g", include: [] }, 1),
        { ok: true, artifact: bytes, tests: [{}] },
      ],
      ["runGrader", () => grader.runGrader(bytes, 0, host, 1), { ok: false }],
      ["recycle", () => student.recycle(true, 1), { reusable: true, studentVmMs: -1 }],
    ] as const;
    for (const [method, run, value] of bad) {
      const result = run();
      reply({ ok: true, value });
      reply({ ok: false, failure: { kind: "timeout" } });
      assert.deepEqual(await result, {
        ok: false,
        failure: { kind: "protocol_error", detail: `invalid ${method} reply` },
      });
    }
    // A previous run's late reply must not end the next run of the same VM.
    const first = grader.runGrader(bytes, 0, host, 1);
    const id = sent.at(-1)?.id;
    const success = { ok: true, value: { ok: true } };
    reply(success);
    assert.deepEqual(await first, success);
    const second = grader.runGrader(bytes, 1, host, 1);
    deliver({ t: "res", id, ok: true, result: { ok: false, failure: { kind: "timeout" } } });
    reply(success);
    assert.deepEqual(await second, success);
    close();
  });

  void it("requires a null acknowledgement for lease and disposal", async () => {
    const { channel, sent, deliver, close } = controlledChannel();
    const client = new RemoteVmProvider(new RpcPeer(channel, UNLIMITED));
    const { own, adopted } = owner();
    const leasing = client.lease("fake", options, own);
    const reply = (id: number | undefined) => {
      deliver({ t: "res", id, ok: true, result: { ok: true } });
    };
    reply(sent[0]?.id);
    await assert.rejects(leasing, /invalid lease reply/);
    const [vm] = adopted;
    assert.ok(vm);
    vm.dispose();
    reply(sent[1]?.id);
    assert.equal((await vm.exited).reason, "unconfirmed");
    close();
  });

  void it("keeps how a VM ended, reported before the reply to its lease", async () => {
    const exit: VmExit = { reason: "output_limit", output: [["stdout", "too much"]] };
    const provider = new ControlledProvider(() => new ControlledVm(() => exit, true));
    const { server, client } = served(provider);
    const leasing = client.lease("fake", options, owner().own);
    await asked(provider);
    provider.leases[0]?.ready.resolve(undefined);
    const vm = await leasing;
    assert.deepEqual(await Promise.race([vm.exited, pending()]), exit);
    server.close();
  });

  void it("keeps how a VM ended if its channel closes before its lease is answered", async () => {
    const { channel, sent, deliver, close } = controlledChannel();
    const client = new RemoteVmProvider(new RpcPeer(channel, UNLIMITED));
    const { own, adopted } = owner();
    const leasing = client.lease("fake", options, own);
    const exit: VmExit = { reason: "output_limit", output: [["stderr", "too much"]] };
    deliver({ t: "evt", name: "exited", params: { vmId: sent[0]?.params?.vmId, exit } });
    close();
    await assert.rejects(leasing, HostLostError);
    assert.deepEqual(await adopted[0]?.exited, exit);
  });

  void it("keeps that a VM's teardown is unconfirmed, as its host reports it", async () => {
    const unconfirmed: VmExit = { reason: "unconfirmed", detail: "its worker may still run" };
    const provider = new ControlledProvider(() => new ControlledVm(() => unconfirmed));
    const { server, client } = served(provider);
    const leasing = client.lease("fake", options, owner().own);
    await asked(provider);
    provider.leases[0]?.ready.resolve(undefined);
    const vm = await leasing;
    vm.dispose();
    // The host then closes its channel, which doesn't make it a lost host.
    assert.deepEqual(await vm.exited, unconfirmed);
    server.close();
  });

  void it("takes a channel it closed on purpose as no lost host", async () => {
    for (const stopped of [true, false]) {
      const { channel, sent, deliver, close } = controlledChannel();
      const client = new RemoteVmProvider(new RpcPeer(channel, UNLIMITED));
      const leasing = client.lease("fake", options, owner().own);
      deliver({ t: "res", id: sent[0]?.id, ok: true, result: null });
      const vm = await leasing;
      const pending = client.lease("fake", options, owner().own);
      // Recorded before the channel closes, whatever closes it.
      if (stopped) client.stop();
      close();
      assert.equal((await vm.exited).reason, stopped ? "disposed" : "host_lost");
      if (stopped) await assert.rejects(pending, { message: "its host was stopped" });
      else await assert.rejects(pending, HostLostError);
    }
  });

  void it("keeps an unconfirmed end whose diagnostic is too long to send", async () => {
    const detail = "x".repeat(20_000);
    const provider = new ControlledProvider(
      () => new ControlledVm(() => ({ reason: "unconfirmed", detail })),
    );
    const { server, client } = served(provider);
    const leasing = client.lease("fake", options, owner().own);
    await asked(provider);
    provider.leases[0]?.ready.resolve(undefined);
    const vm = await leasing;
    vm.dispose();
    const exit = await vm.exited;
    assert.equal(exit.reason, "unconfirmed");
    // Its own diagnostic, cut to fit: not one standing in for a lost report.
    assert.match(exit.detail ?? "", /^x+\n… \(truncated\)$/);
    server.close();
  });

  void it("keeps how a VM ended, whose diagnostic is too long to send", async () => {
    const detail = "x".repeat(20_000);
    const provider = new ControlledProvider(
      () => new ControlledVm(() => ({ reason: "crashed", detail })),
    );
    const { server, client } = served(provider);
    const leasing = client.lease("fake", options, owner().own);
    await asked(provider);
    provider.leases[0]?.ready.resolve(undefined);
    const vm = await leasing;
    vm.dispose();
    const exit = await vm.exited;
    assert.equal(exit.reason, "crashed");
    assert.match(exit.detail ?? "", /^x+\n… \(truncated\)$/);
    server.close();
  });

  void it("takes a report it can't read as an unconfirmed end", async () => {
    const { channel, sent, deliver } = controlledChannel();
    const client = new RemoteVmProvider(new RpcPeer(channel, UNLIMITED));
    const { own, adopted } = owner();
    void client.lease("fake", options, own).catch(() => undefined);
    const vmId = sent[0]?.params?.vmId;
    deliver({ t: "evt", name: "exited", params: { vmId, exit: { reason: "gone missing" } } });
    assert.equal((await adopted[0]?.exited)?.reason, "unconfirmed");
  });

  void it("gives a VM and its lease the same cause when its host is lost", async () => {
    const { channel, close } = controlledChannel();
    const client = new RemoteVmProvider(new RpcPeer(channel, UNLIMITED));
    const { own, adopted } = owner();
    const leasing = client.lease("fake", options, own);
    // Lost, and only then stopped, e.g. as its VM is cleaned up.
    close();
    client.stop();
    await assert.rejects(leasing, HostLostError);
    assert.equal((await adopted[0]?.exited)?.reason, "host_lost");
  });

  void it("disposes of a VM its owner refused to take", async () => {
    const provider = new ControlledProvider();
    const { server, client } = served(provider);
    const refusing: VmOwner = {
      signal: new AbortController().signal,
      adopt: () => {
        throw new Error("refused");
      },
    };
    await assert.rejects(client.lease("fake", options, refusing), { message: "refused" });
    await asked(provider);
    while (!provider.leases[0]?.vm.disposed) await tick();
    server.close();
  });

  void it("counts a host that reports a VM it wasn't asked for as lost", async () => {
    const { channel, deliver } = controlledChannel();
    const client = new RemoteVmProvider(new RpcPeer(channel, UNLIMITED));
    const { own, adopted } = owner();
    void client.lease("fake", options, own).catch(() => undefined);
    deliver({ t: "evt", name: "exited", params: { vmId: 7, exit: { reason: "disposed" } } });
    assert.equal((await adopted[0]?.exited)?.reason, "host_lost");
  });

  void it("counts a VM its host didn't confirm disposing of as unconfirmed", async () => {
    const { channel, sent, deliver } = controlledChannel();
    const client = new RemoteVmProvider(new RpcPeer(channel, UNLIMITED));
    const leasing = client.lease("fake", options, owner().own);
    deliver({ t: "res", id: sent[0]?.id, ok: true, result: null });
    const vm = await leasing;
    vm.dispose();
    deliver({ t: "res", id: sent[1]?.id, ok: false, error: "couldn't" });
    assert.equal((await vm.exited).reason, "unconfirmed");
  });
});

void describe("what a job's VMs' ends mean", () => {
  /** Leases whose one VM ends as `exit`, and whose release ends as `release`. */
  const closed = async (exit: (() => VmExit) | "throws", release: () => Promise<void>) => {
    const provider = new ControlledProvider(() => new ControlledVm(exit));
    const leases = new Leases(provider, "fake", { release });
    const lease = leases.lease(options);
    await tick();
    provider.leases[0]?.ready.resolve(undefined);
    await lease.vm;
    return leases.close();
  };
  const ended = (reason: VmExit["reason"]) => () => ({ reason, detail: reason });
  const released = () => Promise.resolve();

  void it("is clean, lost or failed by how the VMs ended", async () => {
    assert.deepEqual(await closed(ended("disposed"), released), { kind: "clean" });
    assert.deepEqual(await closed(ended("host_lost"), released), {
      kind: "lost",
      losses: { student: "host_lost" },
    });
    assert.equal((await closed(ended("unconfirmed"), released)).kind, "failed");
  });

  void it("is failed if releasing rejected, with whatever, also after a lost host", async () => {
    for (const reason of [undefined, new HostLostError({ student: "gone" }), new Error("no")]) {
      for (const exit of [ended("disposed"), ended("host_lost")]) {
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- any rejection
        const cleanup = await closed(exit, () => Promise.reject(reason));
        assert.equal(cleanup.kind, "failed");
      }
    }
  });

  void it("is lost if its host breaks the protocol while no VM is there", async () => {
    const { channel, deliver } = controlledChannel();
    const client = new RemoteVmProvider(new RpcPeer(channel, UNLIMITED));
    const leases = new Leases(client, "fake", { release: released });
    deliver({ t: "evt", name: "exited", params: { vmId: 7, exit: { reason: "disposed" } } });
    await tick();
    assert.throws(() => {
      leases.throwIfStopped();
    }, HostLostError);
    assert.deepEqual(await leases.close(), {
      kind: "lost",
      losses: { student: "reported a VM it wasn't asked for" },
    });
  });

  void it("is lost if its host is lost with no VM there, released before its channel closes", async () => {
    // The channel never closes: the loss is reported when it is recorded.
    const channel: Channel = {
      send: () => undefined,
      onMessage: () => undefined,
      onClose: () => undefined,
      close: () => undefined,
    };
    const client = new RemoteVmProvider(new RpcPeer(channel, UNLIMITED), { role: "grader" });
    const leases = new Leases(client, "fake", { release: released });
    client.lose("killed: stopped answering");
    client.stop();
    assert.deepEqual(await leases.close(), {
      kind: "lost",
      losses: { grader: "killed: stopped answering" },
    });
  });

  void it("releases even if a VM can't be disposed of, and is failed", async () => {
    let releases = 0;
    const cleanup = await closed("throws", () => {
      releases++;
      return Promise.resolve();
    });
    assert.equal(cleanup.kind, "failed");
    assert.equal(releases, 1);
  });

  void it("is failed if a VM given up while it boots can't be disposed of", async () => {
    const provider = new ControlledProvider(() => new ControlledVm("throws"));
    const leases = new Leases(provider, "fake");
    const giveUp = new AbortController();
    const lease = leases.lease(options, giveUp.signal);
    await tick();
    giveUp.abort(new Error("gave up"));
    await assert.rejects(lease.vm, { message: "gave up" });
    const cleanup = await leases.close();
    assert.deepEqual(cleanup.kind, "failed");
    assert.match((cleanup as { detail: string }).detail, /couldn't be disposed of/);
  });

  void it("waits for a VM its runtime creates after its lease was given up", async () => {
    // A runtime that creates its VM, which can't be disposed of, late.
    const late = new LocalVmProvider({
      adapters: [
        {
          id: "fake",
          boot: async (_options, own) => {
            await new Promise((resolve) => setTimeout(resolve, 50));
            own.adopt(new ControlledVm("throws"));
            throw new Error("given up");
          },
        },
      ],
    });
    const leases = new Leases(late, "fake");
    const giveUp = new AbortController();
    const lease = leases.lease(options, giveUp.signal);
    giveUp.abort(new Error("gave up"));
    await assert.rejects(lease.vm, { message: "gave up" });
    assert.equal((await leases.close()).kind, "failed");
  });

  void it("stops the job at once when a VM ends badly", async () => {
    const provider = new ControlledProvider(
      () => new ControlledVm(() => ({ reason: "unconfirmed" }), true),
    );
    const leases = new Leases(provider, "fake");
    const lease = leases.lease(options);
    await lease.gone;
    assert.throws(() => {
      leases.throwIfStopped();
    }, TeardownError);
    await assert.rejects(leases.lease(options).vm, TeardownError);
    assert.equal((await leases.close()).kind, "failed");
  });
});
