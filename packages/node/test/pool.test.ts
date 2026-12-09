import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Pool, type PoolMessage } from "../src/pool.ts";

/** A pool of `jobs` turns whose outputs are recorded, in order. */
function pool(jobs: number) {
  const done: string[] = [];
  const core = new Pool(
    {
      granted: (turn) => done.push(`granted ${String(turn)}`),
      refused: (turn, error) => done.push(`refused ${String(turn)}: ${(error as Error).message}`),
      ended: (turn, failure) =>
        done.push(`ended ${String(turn)}${failure === undefined ? "" : " (failed)"}`),
      killHost: (host, reason) => done.push(`kill ${String(host)}: ${reason}`),
      stopHost: (host) => done.push(`stop ${String(host)}`),
      failed: () => done.push("failed"),
      closed: () => done.push("closed"),
      log: () => undefined,
    },
    jobs,
  );
  const receive = (...messages: PoolMessage[]) => {
    for (const message of messages) core.receive(message);
  };
  return { core, receive, done };
}

void describe("Pool", () => {
  void it("gives turns in the order asked, as many at once as it may", () => {
    const { receive, done } = pool(1);
    receive(
      { type: "askTurn", turn: 0 },
      { type: "askTurn", turn: 1 },
      { type: "askTurn", turn: 2 },
    );
    receive({ type: "cancelTurn", turn: 1, reason: new Error("given up") });
    assert.deepEqual(done, ["granted 0", "refused 1: given up"]);
    receive({ type: "releasing", turn: 0 }, { type: "jobReleased", turn: 0, removed: true });
    assert.deepEqual(done.slice(2), ["ended 0", "granted 2"]);
  });

  void it("fails once a teardown can't be confirmed: kills its hosts, and starts nothing", () => {
    const { core, receive, done } = pool(1);
    receive({ type: "askTurn", turn: 0 }, { type: "askTurn", turn: 1 });
    receive({ type: "hostStarted", host: 0 }, { type: "hostStarted", host: 1 });
    receive({ type: "hostTorndown", host: 0, remains: "its cgroup remains" });
    assert.deepEqual(done, [
      "granted 0",
      "failed",
      "kill 1: killed: its cgroup remains",
      "refused 1: its cgroup remains",
    ]);
    assert.equal(core.refusal?.name, "TeardownError");
    receive({ type: "releasing", turn: 0 }, { type: "jobReleased", turn: 0, removed: true });
    assert.equal(done.at(-1), "ended 0 (failed)");
  });

  void it("fails if a job's cgroup can't be removed", () => {
    const { receive, done } = pool(1);
    receive({ type: "askTurn", turn: 0 }, { type: "releasing", turn: 0 });
    receive({ type: "jobReleased", turn: 0, removed: false });
    assert.deepEqual(done, ["granted 0", "failed", "ended 0 (failed)"]);
  });

  void it("closes once its hosts are torn down and its jobs released", () => {
    const { core, receive, done } = pool(1);
    receive({ type: "askTurn", turn: 0 }, { type: "askTurn", turn: 1 });
    receive({ type: "hostStarted", host: 0 }, { type: "releasing", turn: 0 }, { type: "close" });
    assert.deepEqual(done, ["granted 0", "stop 0", "refused 1: process pool is closed"]);
    assert.equal(core.refusal?.message, "process pool is closed");
    receive({ type: "hostTorndown", host: 0 });
    assert.equal(done.at(-1), "refused 1: process pool is closed");
    receive({ type: "jobReleased", turn: 0, removed: true });
    assert.deepEqual(done.slice(-2), ["ended 0", "closed"]);
  });
});
