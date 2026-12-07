/**
 * Who disposes of a VM, and how its job ends, when what owns it closes just
 * before, just as, or just after the VM is handed over. Each ordering is
 * forced with promises the test settles itself.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type Channel,
  HostLostError,
  messagePortChannel,
  RemoteVmProvider,
  RpcPeer,
  serveVmProvider,
  TeardownError,
  type Vm,
  type VmExit,
  type VmOptions,
  type VmProvider,
} from "@dp-wasm/core";

import { Leases } from "../src/job/leases.ts";
import { leaseUnlessAborted } from "../src/vm.ts";

const UNLIMITED = { maxIncomingRequests: Infinity };
const options: VmOptions = {
  role: "student",
  memoryBytes: 1,
  outputBytes: 1,
  payloadBytes: 1,
  artifactBytes: 1,
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A VM that exits as `exit` says once disposed of (or at once, if `stopped`),
 * and records that it was disposed of; or, if `exit` is `"throws"`, whose
 * `dispose` throws.
 */
class ControlledVm implements Vm {
  readonly runtime = "fake";
  readonly exited: Promise<VmExit>;
  disposed = false;
  readonly #exit: (() => void) | undefined;

  constructor(
    exit: (() => Promise<VmExit>) | "throws" = () => Promise.resolve({ reason: "disposed" }),
    stopped = false,
  ) {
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
 * A provider whose leases settle when the test says, keeping to the lease
 * contract; or, `handedOver`, as if the VM had been handed over just before
 * the lease was abandoned (it settles as the test resolves it).
 */
class ControlledProvider implements VmProvider {
  readonly leases: PromiseWithResolvers<Vm>[] = [];
  readonly #handedOver: boolean;

  constructor(handedOver = false) {
    this.#handedOver = handedOver;
  }

  lease(_runtime: string, leaseOptions: VmOptions, signal?: AbortSignal): Promise<Vm> {
    const leasing = Promise.withResolvers<Vm>();
    this.leases.push(leasing);
    if (this.#handedOver) return leasing.promise;
    return leaseUnlessAborted(leasing.promise, signal, leaseOptions.role);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

/** A provider served over a channel, as to a host process. */
function served(provider: VmProvider) {
  const { port1, port2 } = new MessageChannel();
  const server = new RpcPeer(messagePortChannel(port1), UNLIMITED);
  serveVmProvider(server, provider);
  const client = new RemoteVmProvider(new RpcPeer(messagePortChannel(port2), UNLIMITED));
  return { server, client };
}

void describe("handing a VM from a provider to the host process serving it", () => {
  void it("has the provider dispose of it if the channel closed before", async () => {
    const provider = new ControlledProvider();
    const { server, client } = served(provider);
    const leasing = client.lease("fake", options);
    await tick();
    server.close();
    await assert.rejects(leasing, HostLostError);
    const vm = new ControlledVm();
    provider.leases[0]?.resolve(vm);
    await tick();
    assert.ok(vm.disposed);
  });

  void it("disposes of it if the channel closed as the lease settled", async () => {
    // The provider no longer owns it, and the host process doesn't have it yet.
    const provider = new ControlledProvider(true);
    const { server, client } = served(provider);
    const leasing = client.lease("fake", options);
    await tick();
    const vm = new ControlledVm();
    provider.leases[0]?.resolve(vm);
    server.close();
    await assert.rejects(leasing, HostLostError);
    await tick();
    assert.ok(vm.disposed);
  });

  void it("disposes of it if the channel closed after", async () => {
    const provider = new ControlledProvider();
    const { server, client } = served(provider);
    const leasing = client.lease("fake", options);
    await tick();
    const vm = new ControlledVm();
    provider.leases[0]?.resolve(vm);
    await leasing;
    server.close();
    await tick();
    assert.ok(vm.disposed);
  });
});

void describe("handing a VM from a host process to the coordinator", () => {
  void it("hands over how it ended, if it ended before the reply to its lease", async () => {
    // A VM that stopped, with output, before its lease was even answered.
    const provider = new ControlledProvider();
    const { server, client } = served(provider);
    const leasing = client.lease("fake", options);
    await tick();
    const exit: VmExit = { reason: "output_limit", output: [["stdout", "too much"]] };
    provider.leases[0]?.resolve(new ControlledVm(() => Promise.resolve(exit), true));
    const vm = await leasing;
    const timeout = new Promise((resolve) => setTimeout(resolve, 1_000, "pending"));
    assert.deepEqual(await Promise.race([vm.exited, timeout]), exit);
    server.close();
  });

  void it("reports it lost if the channel closed as its lease was answered", async () => {
    // A channel whose messages and closing the test delivers.
    let receive: (message: unknown) => void = () => undefined;
    const closeHandlers: (() => void)[] = [];
    const close = () => {
      for (const handler of closeHandlers.splice(0)) handler();
    };
    const sent: { id?: number }[] = [];
    const channel: Channel = {
      send: (message) => sent.push(message as { id?: number }),
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: (handler) => closeHandlers.push(handler),
      close,
    };
    const client = new RemoteVmProvider(new RpcPeer(channel, UNLIMITED));
    const leasing = client.lease("fake", options);
    receive({ t: "res", id: sent[0]?.id, ok: true, result: { vmId: 0 } });
    close();
    const vm = await leasing;
    assert.equal((await vm.exited).reason, "host_lost");
  });
});

void describe("handing a VM from a provider to a job's leases", () => {
  const orderings = {
    "closed before": async (provider: ControlledProvider, leases: Leases, vm: Vm) => {
      const closing = leases.close();
      provider.leases[0]?.resolve(vm);
      await closing;
    },
    "closed as the lease settled": async (provider: ControlledProvider, leases: Leases, vm: Vm) => {
      provider.leases[0]?.resolve(vm);
      await leases.close();
    },
    "closed after": async (provider: ControlledProvider, leases: Leases, vm: Vm) => {
      provider.leases[0]?.resolve(vm);
      await tick();
      await leases.close();
    },
  };
  for (const [ordering, run] of Object.entries(orderings)) {
    void it(`disposes of it, ${ordering}`, async () => {
      // As the lease settles, the provider no longer owns it, and the leases
      // don't have it yet.
      const provider = new ControlledProvider(ordering === "closed as the lease settled");
      const leases = new Leases(provider, "fake");
      void leases.lease(options).catch(() => undefined);
      const vm = new ControlledVm();
      await run(provider, leases, vm);
      assert.ok(vm.disposed);
    });
  }
});

void describe("how an abandoned lease ended", () => {
  const abandoned = async (settle: (leasing: PromiseWithResolvers<Vm>) => void) => {
    const leasing = Promise.withResolvers<Vm>();
    const giveUp = new AbortController();
    const lease = leaseUnlessAborted(leasing.promise, giveUp.signal, "student");
    giveUp.abort(new Error("gave up"));
    settle(leasing);
    return lease;
  };

  void it("is a lost host, if its host was lost", async () => {
    await assert.rejects(
      abandoned((leasing) => {
        leasing.reject(new HostLostError({ student: "exited" }));
      }),
      HostLostError,
    );
    await assert.rejects(
      abandoned((leasing) => {
        leasing.resolve(
          new ControlledVm(() => Promise.resolve({ reason: "host_lost", detail: "gone" })),
        );
      }),
      HostLostError,
    );
  });

  void it("is a failed teardown, if its teardown failed", async () => {
    await assert.rejects(
      abandoned((leasing) => {
        leasing.resolve(new ControlledVm(() => Promise.reject(new TeardownError("remains"))));
      }),
      TeardownError,
    );
  });
});

void describe("how a job's VMs ended", () => {
  /** Leases whose one VM ends as `exit`, and whose release ends as `release`. */
  const closed = async (exit: () => Promise<VmExit>, release: () => Promise<void>) => {
    const provider = new ControlledProvider();
    const leases = new Leases(provider, "fake", { release });
    const leasing = leases.lease(options);
    provider.leases[0]?.resolve(new ControlledVm(exit));
    await leasing;
    return leases.close();
  };
  const lost = () => Promise.resolve<VmExit>({ reason: "host_lost", detail: "gone" });
  const fine = () => Promise.resolve<VmExit>({ reason: "disposed" });

  void it("is a lost host only once what the VMs held is released", async () => {
    await assert.rejects(
      closed(lost, () => Promise.resolve()),
      HostLostError,
    );
    await assert.rejects(
      closed(lost, () => Promise.reject(new Error("not released"))),
      { message: "what the job's VMs held couldn't be released: not released" },
    );
    await assert.rejects(
      closed(lost, () => Promise.reject(new TeardownError("remains"))),
      TeardownError,
    );
  });

  void it("is not a lost host if releasing rejected, with whatever", async () => {
    for (const reason of [undefined, new HostLostError({ student: "gone" }), new Error("no")]) {
      await assert.rejects(
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- what any rejection means is tested
        closed(fine, () => Promise.reject(reason)),
        (error: unknown) => {
          assert.ok(error instanceof Error && !(error instanceof HostLostError));
          assert.match(error.message, /^what the job's VMs held couldn't be released/);
          return true;
        },
      );
    }
  });

  void it("releases what the VMs held even if one can't be disposed of", async () => {
    const provider = new ControlledProvider();
    let releases = 0;
    const leases = new Leases(provider, "fake", {
      release: () => {
        releases++;
        return Promise.resolve();
      },
    });
    const leasing = leases.lease(options);
    provider.leases[0]?.resolve(new ControlledVm("throws"));
    await leasing;
    await assert.rejects(leases.close(), TeardownError);
    assert.equal(releases, 1);
  });

  void it("is a failed teardown over anything else", async () => {
    await assert.rejects(
      closed(
        () => Promise.reject(new TeardownError("remains")),
        () => Promise.reject(new Error("not released")),
      ),
      TeardownError,
    );
    await assert.rejects(
      closed(fine, () => Promise.reject(new TeardownError("remains"))),
      TeardownError,
    );
  });
});
