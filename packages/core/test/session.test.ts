import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  HostSession,
  type RpcMessage,
  type SessionMessage,
  type SessionOptions,
  type SessionOutputs,
  type VmExit,
  type VmOptions,
} from "@dp-wasm/core";

const options: VmOptions = {
  role: "student",
  memoryBytes: 1 << 20,
  outputBytes: 1 << 10,
  payloadBytes: 1 << 10,
  artifactBytes: 1 << 10,
};

/** A session whose outputs are recorded, in order; `later` messages run at once. */
function session(settings: Partial<SessionOptions> = {}) {
  const done: string[] = [];
  const sent: RpcMessage[] = [];
  const exits = new Map<string, VmExit>();
  const lost: string[] = [];
  const log: string[] = [];
  const outputs: SessionOutputs<string> = {
    send: (message) => {
      sent.push(message);
      return true;
    },
    close: () => done.push("close"),
    tearDown: () => done.push("tearDown"),
    leased: (vm) => done.push(`leased ${vm}`),
    leaseFailed: (vm, failure) => done.push(`leaseFailed ${vm} ${failure.kind}`),
    exited: (vm, exit) => {
      done.push(`exited ${vm}`);
      exits.set(vm, exit);
    },
    rejected: (rejections) => {
      for (const rejection of rejections) {
        if ("exit" in rejection) {
          done.push(`exited ${rejection.ref}`);
          exits.set(rejection.ref, rejection.exit);
        } else {
          done.push(`leaseFailed ${rejection.ref} ${rejection.failure.kind}`);
        }
      }
    },
    lost: (reason) => lost.push(reason),
    operationDone: () => undefined,
    request: () => undefined,
    startTimer: (timer) => done.push(`start ${timer}`),
    stopTimer: (timer) => done.push(`stop ${timer}`),
    log: (message) => log.push(message),
    later: (message) => {
      core.receive(message);
    },
  };
  const core = new HostSession(outputs, { role: "student", graderRequests: 0, ...settings });
  /** Replies to the request `index` sent. */
  const reply = (index: number, ok = true) => {
    const request = sent[index];
    assert.ok(request?.t === "req", `request ${String(index)} was sent`);
    core.receive({
      type: "received",
      message: ok
        ? { t: "res", id: request.id, ok: true, result: null }
        : { t: "res", id: request.id, ok: false, error: "refused" },
    });
  };
  const receive = (message: SessionMessage<string>) => {
    core.receive(message);
  };
  return { core, receive, reply, done, sent, exits, lost, log };
}

/** A session with `vm` leased and handed out. */
function leased(settings: Partial<SessionOptions> = {}) {
  const s = session(settings);
  s.receive({ type: "lease", ref: "vm", runtime: "fake", options });
  s.reply(0);
  return s;
}

void describe("HostSession", () => {
  void it("kills its host if a disposed VM doesn't stop in time", () => {
    const { receive, done, lost, log } = leased({ vmStopMs: 10 });
    receive({ type: "dispose", ref: "vm" });
    receive({ type: "dispose", ref: "vm" });
    assert.deepEqual(done, ["leased vm", "start stop 0"]);
    receive({ type: "timeout", timer: "stop 0" });
    assert.deepEqual(lost, ["killed: a VM didn't stop within 10 ms"]);
    assert.deepEqual(log, ["killed a student host process: a VM didn't stop within 10 ms"]);
    assert.ok(done.includes("close") && done.includes("tearDown"));
  });

  void it("leaves its host alone if a disposed VM stops in time", () => {
    const { receive, reply, done, exits } = leased({ vmStopMs: 10 });
    receive({ type: "dispose", ref: "vm" });
    reply(1);
    assert.deepEqual(done, ["leased vm", "start stop 0", "stop stop 0", "exited vm"]);
    assert.deepEqual(exits.get("vm"), { reason: "disposed" });
  });

  void it("ends a single VM once its host is torn down", () => {
    const { receive, done, exits } = leased({ singleVm: true });
    const exit: VmExit = { reason: "crashed" };
    receive({ type: "received", message: { t: "evt", name: "exited", params: { vmId: 0, exit } } });
    // Its host is stopped, on purpose: not lost.
    assert.deepEqual(done, ["leased vm", "close", "tearDown"]);
    receive({ type: "torndown", teardown: { complete: true } });
    assert.deepEqual(exits.get("vm"), exit);
  });

  void it("ends a single VM unconfirmed if its host's teardown is incomplete", () => {
    const { receive, reply, exits } = leased({ singleVm: true });
    receive({ type: "dispose", ref: "vm" });
    reply(1);
    assert.equal(exits.get("vm"), undefined);
    receive({ type: "torndown", teardown: { complete: false, reason: "its cgroup remains" } });
    assert.deepEqual(exits.get("vm"), {
      reason: "unconfirmed",
      detail: "the sandbox host process may still run: its cgroup remains",
    });
  });

  void it("kills a host that doesn't answer its heartbeat", () => {
    const { receive, reply, done, sent, lost } = session({ heartbeatMs: 5 });
    receive({ type: "timeout", timer: "heartbeat" });
    assert.deepEqual(sent, [{ t: "req", id: 0, method: "ping", params: null }]);
    reply(0);
    assert.deepEqual(lost, []);
    receive({ type: "timeout", timer: "heartbeat" });
    receive({ type: "timeout", timer: "ping" });
    assert.deepEqual(lost, ["stopped answering"]);
    assert.deepEqual(done.slice(-4), ["close", "stop heartbeat", "stop ping", "tearDown"]);
  });

  void it("takes a grader request as a breach when it runs no graders", () => {
    const { receive, lost, log } = session();
    receive({
      type: "received",
      message: { t: "req", id: 0, method: "graderRequest", params: { vmId: 0, request: {} } },
    });
    assert.deepEqual(lost, ["killed: request for an unknown method"]);
    assert.deepEqual(log, ["killed a student host process: request for an unknown method"]);
  });

  void it("takes more grader requests at once than allowed as a breach", () => {
    const { receive, lost } = session({ graderRequests: 2 });
    const ask = (id: number) => {
      receive({
        type: "received",
        message: { t: "req", id, method: "graderRequest", params: { vmId: 0, request: {} } },
      });
    };
    ask(0);
    ask(1);
    receive({ type: "answer", id: 0, reply: { ok: true, result: null } });
    ask(2);
    assert.deepEqual(lost, []);
    ask(3);
    assert.deepEqual(lost, ["killed: more than 2 requests at once"]);
  });
});
