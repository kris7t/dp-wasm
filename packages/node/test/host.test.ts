import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SandboxCgroup } from "../src/cgroup.ts";
import { type HostLaunch, HostProcess, type HostSandbox } from "../src/host.ts";
import { installationRoot, nodeHost } from "../src/node-host.ts";

const launch: HostLaunch = {
  readPaths: [installationRoot()],
  inheritStderr: false,
  maxMessageBytes: 1_000_000,
  log: () => undefined,
};

interface Fake {
  /** The uid to hand out, if switching users. */
  uid?: number;
  /** Called when the cgroup is acquired; throws to fail. */
  cgroup?: (host: HostProcess) => void;
  /** Whether a process can be added to the cgroup. */
  confines?: boolean;
  /** Whether the cgroup can be removed. */
  removable?: boolean;
}

/** A sandbox that records what is acquired and released, in order. */
function fakeSandbox(host: () => HostProcess, fake: Fake) {
  const events: string[] = [];
  const sandbox: HostSandbox = {
    user: () => {
      if (fake.uid === undefined) return Promise.resolve(undefined);
      events.push("user");
      // The gid of this process, so that a process that isn't root can switch to its own user.
      return Promise.resolve({ uid: fake.uid, gid: process.getgid?.() ?? fake.uid });
    },
    releaseUser: () => events.push("releaseUser"),
    cgroup: () => {
      events.push("cgroup");
      fake.cgroup?.(host());
      return Promise.resolve(new FakeCgroup("/nonexistent", fake.confines ?? true));
    },
    removeCgroup: () => {
      events.push("removeCgroup");
      return Promise.resolve(fake.removable ?? true);
    },
  };
  return { sandbox, events };
}

/** A cgroup that confines nothing. */
class FakeCgroup extends SandboxCgroup {
  readonly #confines: boolean;

  constructor(path: string, confines: boolean) {
    super(path);
    this.#confines = confines;
  }

  override add(): Promise<void> {
    return this.#confines ? Promise.resolve() : Promise.reject(new Error("not added"));
  }
}

/** Starts a host with a fake sandbox; resolves with the error, if any, and what happened. */
async function start(fake: Fake) {
  const host = new HostProcess("student", "job", nodeHost);
  const { sandbox, events } = fakeSandbox(() => host, fake);
  const error = await host.start(launch, sandbox).then(
    () => undefined,
    (failure: unknown) => failure as Error,
  );
  return { host, events, error };
}

void describe("HostProcess", () => {
  void it("releases its user when it gets no cgroup", async () => {
    const { host, events, error } = await start({
      uid: 5,
      cgroup: () => {
        throw new Error("no cgroup");
      },
    });
    assert.equal(error?.message, "no cgroup");
    assert.deepEqual(events, ["user", "cgroup", "releaseUser"]);
    assert.deepEqual(await host.torndown, { complete: true });
  });

  void it("releases its cgroup, then its user, when stopped before it is spawned", async () => {
    const { events, error } = await start({
      uid: 5,
      cgroup: (host) => {
        host.kill();
      },
    });
    assert.equal(error?.message, "the host process was stopped before it started");
    assert.deepEqual(events, ["user", "cgroup", "removeCgroup", "releaseUser"]);
  });

  void it(
    "releases its cgroup, then its user, when it can't be spawned",
    { skip: process.getuid?.() === 0 && "runs as root" },
    async () => {
      // A process that isn't root can't switch to uid 1.
      const { events, error } = await start({ uid: 1 });
      assert.match(error?.message ?? "", /^the host process didn't start: spawn EPERM/);
      assert.deepEqual(events, ["user", "cgroup", "removeCgroup", "releaseUser"]);
    },
  );

  void it("keeps its user, and tears down incompletely, if its cgroup can't be removed", async () => {
    const { host, events } = await start({
      uid: 5,
      removable: false,
      cgroup: (host) => {
        host.kill();
      },
    });
    assert.deepEqual(events, ["user", "cgroup", "removeCgroup"]);
    assert.deepEqual(await host.torndown, {
      complete: false,
      reason: "its cgroup couldn't be removed",
    });
  });

  void it(
    "releases its user only once its process has exited if it wasn't confined",
    { skip: process.getuid === undefined && "no uids" },
    async () => {
      // A process may switch to its own user.
      const { host, events, error } = await start({
        uid: process.getuid?.() ?? 0,
        confines: false,
      });
      assert.equal(error?.message, "not added");
      assert.deepEqual(await host.torndown, { complete: true });
      // Given back once both the cgroup's removal and the exit are seen.
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(events, ["user", "cgroup", "removeCgroup", "releaseUser"]);
    },
  );

  void it("releases everything once, after its process exits", async () => {
    const { host, events, error } = await start({});
    assert.equal(error, undefined);
    assert.ok(host.alive);
    assert.deepEqual(events, ["cgroup"]);
    host.kill();
    host.kill();
    assert.deepEqual(await host.torndown, { complete: true });
    assert.equal(host.alive, false);
    assert.deepEqual(events, ["cgroup", "removeCgroup"]);
  });

  void it("tears down incompletely if its running process's cgroup can't be removed", async () => {
    const { host, error } = await start({ removable: false });
    assert.equal(error, undefined);
    host.kill();
    assert.deepEqual(await host.torndown, {
      complete: false,
      reason: "its cgroup couldn't be removed",
    });
  });
});
