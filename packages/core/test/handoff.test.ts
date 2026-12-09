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
  type HostControl,
  HostLostError,
  type JobHosts,
  LocalVmProvider,
  TeardownError,
  type Vm,
  type VmExit,
  type VmOptions,
  type VmOwner,
  type VmProvider,
  type VmRole,
} from "@dp-wasm/core";

import { Leases } from "../src/job/leases.ts";
import { TestHosts, type TestHostsOptions } from "./hosts.ts";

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

/** A job whose hosts serve `provider` over channels (see `TestHosts`). */
function job(provider: VmProvider, hostOptions: TestHostsOptions = {}) {
  const hosts = new TestHosts(provider, hostOptions);
  return { hosts, leases: new Leases(hosts.forJob(), "fake") };
}

/** A channel whose messages, and closing, the test delivers. */
function controlledChannel(closes = true) {
  let receive: (message: unknown) => void = () => undefined;
  const closeHandlers: (() => void)[] = [];
  const sent: { id?: number; params?: { vmId?: number } }[] = [];
  const close = () => {
    if (closes) for (const handler of closeHandlers.splice(0)) handler();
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

/**
 * A job whose one host, of `role`, the test scripts over a controlled
 * channel; started ahead. `closes`: whether closing the channel ends it.
 */
async function scripted(role: VmRole = "student", closes = true) {
  const { channel, sent, deliver, close } = controlledChannel(closes);
  let control: HostControl | undefined;
  const hosts: JobHosts = {
    turn: () => Promise.resolve(),
    start: () => ({
      ready: Promise.resolve({
        channel,
        session: { graderRequests: Infinity },
        attach: (session: HostControl) => {
          control = session;
        },
        tearDown: () => undefined,
      }),
      gone: new Promise(() => undefined),
    }),
    release: () => Promise.resolve(),
  };
  const leases = new Leases(hosts, "fake");
  leases.prepare(role);
  await tick();
  const host = () => {
    assert.ok(control, "the host started");
    return control;
  };
  return { leases, sent, deliver, close, host };
}

/** How the job's first VM ended, as far as the job knows. */
function firstExit(leases: Leases): VmExit | undefined {
  return leases.core.leases()[0]?.exit;
}

void describe("a job's VMs", () => {
  const orderings = {
    "before it exists": async (giveUp: AbortController) => {
      giveUp.abort(new Error("given up"));
      await tick();
    },
    "while it boots": async (giveUp: AbortController, provider: ControlledProvider) => {
      await asked(provider);
      giveUp.abort(new Error("given up"));
    },
    "once it was handed out": async (giveUp: AbortController, provider: ControlledProvider) => {
      await asked(provider);
      provider.leases[0]?.ready.resolve(undefined);
      await tick();
      giveUp.abort(new Error("given up"));
    },
  };
  for (const [ordering, giveUp] of Object.entries(orderings)) {
    void it(`disposes of a VM if it gives up ${ordering}`, async () => {
      const provider = new ControlledProvider();
      const { leases } = job(provider);
      const controller = new AbortController();
      const lease = leases.lease(options, controller.signal);
      void lease.vm.then(
        (vm) => {
          // Handed out: the job disposes of it once it gives up.
          controller.signal.addEventListener("abort", () => {
            vm.dispose();
          });
        },
        () => undefined,
      );
      await giveUp(controller, provider);
      await lease.gone;
      assert.ok(provider.leases.every(({ vm }) => vm.disposed));
      await leases.close();
    });
  }

  void it("disposes of a VM whose lease failed", async () => {
    const provider = new ControlledProvider();
    const { leases } = job(provider);
    const lease = leases.lease(options);
    await asked(provider);
    provider.leases[0]?.ready.reject(new Error("no boot"));
    await assert.rejects(lease.vm, { message: /no boot/ });
    await lease.gone;
    assert.ok(provider.leases[0]?.vm.disposed);
    await leases.close();
  });
});

void describe("a host serving VMs", () => {
  const orderings = {
    "before its lease is answered": async (hangUp: () => void, provider: ControlledProvider) => {
      await asked(provider);
      hangUp();
    },
    after: async (hangUp: () => void, provider: ControlledProvider) => {
      await asked(provider);
      provider.leases[0]?.ready.resolve(undefined);
      await tick();
      hangUp();
    },
  };
  for (const [ordering, close] of Object.entries(orderings)) {
    void it(`disposes of a VM if its channel closes ${ordering}`, async () => {
      const provider = new ControlledProvider();
      const { hosts, leases } = job(provider);
      void leases.lease(options).vm.catch(() => undefined);
      await close(() => {
        hosts.started[0]?.hangUp();
      }, provider);
      await tick();
      assert.equal(provider.leases.length, 1);
      assert.ok(provider.leases[0]?.vm.disposed);
      await leases.close();
    });
  }

  void it("disposes of a VM given up before its lease is answered", async () => {
    const provider = new ControlledProvider();
    const { leases } = job(provider);
    const giveUp = new AbortController();
    const lease = leases.lease(options, giveUp.signal);
    void lease.vm.catch(() => undefined);
    await asked(provider);
    giveUp.abort(new Error("given up"));
    await lease.gone;
    assert.equal(firstExit(leases)?.reason, "disposed");
    assert.ok(provider.leases[0]?.vm.disposed);
    await leases.close();
  });
});

void describe("the coordinator's end of a host", () => {
  void it("keeps how a VM ended, reported before the reply to its lease", async () => {
    const exit: VmExit = { reason: "output_limit", output: [["stdout", "too much"]] };
    const provider = new ControlledProvider(() => new ControlledVm(() => exit, true));
    const { leases } = job(provider);
    const leasing = leases.lease(options).vm;
    await asked(provider);
    provider.leases[0]?.ready.resolve(undefined);
    const vm = await leasing;
    assert.deepEqual(await Promise.race([vm.exited, pending()]), exit);
    await leases.close();
  });

  void it("keeps how a VM ended if its channel closes before its lease is answered", async () => {
    const { leases, sent, deliver, close } = await scripted();
    const leasing = leases.lease(options).vm;
    const exit: VmExit = { reason: "output_limit", output: [["stderr", "too much"]] };
    deliver({ t: "evt", name: "exited", params: { vmId: sent[0]?.params?.vmId, exit } });
    close();
    await assert.rejects(leasing, HostLostError);
    assert.deepEqual(firstExit(leases), exit);
  });

  void it("keeps that a VM's teardown is unconfirmed, as its host reports it", async () => {
    const unconfirmed: VmExit = { reason: "unconfirmed", detail: "its worker may still run" };
    const provider = new ControlledProvider(() => new ControlledVm(() => unconfirmed));
    const { leases } = job(provider);
    const leasing = leases.lease(options).vm;
    await asked(provider);
    provider.leases[0]?.ready.resolve(undefined);
    const vm = await leasing;
    vm.dispose();
    // The host then closes its channel, which doesn't make it a lost host.
    assert.deepEqual(await vm.exited, unconfirmed);
    await leases.close();
  });

  void it("takes a channel it closed on purpose as no lost host", async () => {
    for (const stopped of [true, false]) {
      const { leases, sent, deliver, close, host } = await scripted();
      const leasing = leases.lease(options).vm;
      deliver({ t: "res", id: sent[0]?.id, ok: true, result: null });
      const vm = await leasing;
      const waiting = leases.lease(options).vm;
      // Recorded before the channel closes, whatever closes it.
      if (stopped) host().stop();
      close();
      assert.equal((await vm.exited).reason, stopped ? "disposed" : "host_lost");
      if (stopped) await assert.rejects(waiting, { message: "its host was stopped" });
      else await assert.rejects(waiting, HostLostError);
    }
  });

  void it("keeps an unconfirmed end whose diagnostic is too long to send", async () => {
    const detail = "x".repeat(20_000);
    const provider = new ControlledProvider(
      () => new ControlledVm(() => ({ reason: "unconfirmed", detail })),
    );
    const { leases } = job(provider);
    const leasing = leases.lease(options).vm;
    await asked(provider);
    provider.leases[0]?.ready.resolve(undefined);
    const vm = await leasing;
    vm.dispose();
    const exit = await vm.exited;
    assert.equal(exit.reason, "unconfirmed");
    // Its own diagnostic, cut to fit: not one standing in for a lost report.
    assert.match(exit.detail ?? "", /^x+\n… \(truncated\)$/);
    await leases.close();
  });

  void it("keeps how a VM ended, whose diagnostic is too long to send", async () => {
    const detail = "x".repeat(20_000);
    const provider = new ControlledProvider(
      () => new ControlledVm(() => ({ reason: "crashed", detail })),
    );
    const { leases } = job(provider);
    const leasing = leases.lease(options).vm;
    await asked(provider);
    provider.leases[0]?.ready.resolve(undefined);
    const vm = await leasing;
    vm.dispose();
    const exit = await vm.exited;
    assert.equal(exit.reason, "crashed");
    assert.match(exit.detail ?? "", /^x+\n… \(truncated\)$/);
    await leases.close();
  });

  void it("takes a report it can't read as an unconfirmed end", async () => {
    const { leases, sent, deliver } = await scripted();
    void leases.lease(options).vm.catch(() => undefined);
    const vmId = sent[0]?.params?.vmId;
    deliver({ t: "evt", name: "exited", params: { vmId, exit: { reason: "gone missing" } } });
    await tick();
    assert.equal(firstExit(leases)?.reason, "unconfirmed");
  });

  void it("gives a VM and its lease the same cause when its host is lost", async () => {
    const { leases, close, host } = await scripted();
    const leasing = leases.lease(options).vm;
    // Lost, and only then stopped, e.g. as its VM is cleaned up.
    close();
    host().stop();
    await assert.rejects(leasing, HostLostError);
    assert.equal(firstExit(leases)?.reason, "host_lost");
  });

  void it("counts a host that reports a VM it wasn't asked for as lost", async () => {
    const { leases, deliver } = await scripted();
    void leases.lease(options).vm.catch(() => undefined);
    deliver({ t: "evt", name: "exited", params: { vmId: 7, exit: { reason: "disposed" } } });
    await tick();
    assert.equal(firstExit(leases)?.reason, "host_lost");
  });

  void it("counts a VM its host didn't confirm disposing of as unconfirmed", async () => {
    const { leases, sent, deliver } = await scripted();
    const leasing = leases.lease(options).vm;
    deliver({ t: "res", id: sent[0]?.id, ok: true, result: null });
    const vm = await leasing;
    vm.dispose();
    deliver({ t: "res", id: sent[1]?.id, ok: false, error: "couldn't" });
    assert.equal((await vm.exited).reason, "unconfirmed");
  });
});

void describe("what a job's VMs' ends mean", () => {
  /** A job whose one VM ends as `exit` says, and whose release ends as `release`. */
  const closed = async (exit: (() => VmExit) | "throws", release: () => Promise<void>) => {
    const provider = new ControlledProvider(() => new ControlledVm(exit));
    const { leases } = job(provider, { release });
    const lease = leases.lease(options);
    await asked(provider);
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
    const { leases, deliver } = await scripted();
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
    const { leases, host } = await scripted("grader", false);
    host().kill("killed: stopped answering");
    host().stop();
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
    const { leases } = job(provider);
    const giveUp = new AbortController();
    const lease = leases.lease(options, giveUp.signal);
    await asked(provider);
    giveUp.abort(new Error("gave up"));
    await assert.rejects(lease.vm, { message: "gave up" });
    const cleanup = await leases.close();
    assert.deepEqual(cleanup.kind, "failed");
    assert.match((cleanup as { detail: string }).detail, /couldn't be disposed of/);
  });

  void it("waits for a VM its runtime creates after its lease was given up", async () => {
    // A runtime that creates its VM, which can't be disposed of, late.
    const booting = Promise.withResolvers<undefined>();
    const late = new LocalVmProvider({
      adapters: [
        {
          id: "fake",
          boot: async (_options, own) => {
            booting.resolve(undefined);
            await new Promise((resolve) => setTimeout(resolve, 50));
            own.adopt(new ControlledVm("throws"));
            throw new Error("given up");
          },
        },
      ],
    });
    const { leases } = job(late);
    const giveUp = new AbortController();
    const lease = leases.lease(options, giveUp.signal);
    await booting.promise;
    giveUp.abort(new Error("gave up"));
    await assert.rejects(lease.vm, { message: "gave up" });
    assert.equal((await leases.close()).kind, "failed");
  });

  void it("stops the job at once when a VM ends badly", async () => {
    const provider = new ControlledProvider(
      () => new ControlledVm(() => ({ reason: "unconfirmed" }), true),
    );
    const { leases } = job(provider);
    const lease = leases.lease(options);
    await asked(provider);
    await lease.gone;
    assert.throws(() => {
      leases.throwIfStopped();
    }, TeardownError);
    await assert.rejects(leases.lease(options).vm, TeardownError);
    assert.equal((await leases.close()).kind, "failed");
  });
});
