import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostServer, type RpcMessage, type ServerOutputs, type VmOptions } from "@dp-wasm/core";

const options: VmOptions = {
  role: "student",
  memoryBytes: 1,
  outputBytes: 1,
  payloadBytes: 1,
  artifactBytes: 1,
};

/** A server whose outputs are recorded: what it sent, and what else it did, in order. */
function server() {
  const sent: RpcMessage[] = [];
  const done: string[] = [];
  const outputs: ServerOutputs = {
    send: (message) => {
      sent.push(message);
      return true;
    },
    close: () => done.push("close"),
    boot: (vmId) => done.push(`boot ${String(vmId)}`),
    abortBoot: (vmId) => done.push(`abortBoot ${String(vmId)}`),
    disposeVm: (vmId) => done.push(`dispose ${String(vmId)}`),
    operate: (id, vmId, method) => done.push(`${method} ${String(vmId)} (${String(id)})`),
    replied: () => undefined,
    closed: () => done.push("closed"),
  };
  const core = new HostServer(outputs);
  const request = (id: number, method: string, params: unknown) => {
    core.receive({ type: "received", message: { t: "req", id, method, params } });
  };
  /** What it sent, in short. */
  const said = () =>
    sent.map((m) =>
      m.t === "res" ? `${m.ok ? "ok" : "err"} ${String(m.id)}` : m.t === "evt" ? m.name : m.method,
    );
  return { core, request, sent, said, done };
}

void describe("HostServer", () => {
  void it("reports a disposed VM's exit before confirming its disposal", () => {
    const { core, request, said, done } = server();
    request(0, "lease", { vmId: 0, runtime: "fake", options });
    core.receive({ type: "created", vmId: 0 });
    core.receive({ type: "booted", vmId: 0 });
    request(1, "dispose", { vmId: 0 });
    assert.deepEqual(said(), ["ok 0"]);
    core.receive({ type: "exited", vmId: 0, exit: { reason: "disposed" } });
    assert.deepEqual(said(), ["ok 0", "exited", "ok 1"]);
    assert.deepEqual(done, ["boot 0", "dispose 0"]);
  });

  void it("disposes of a VM given up while it boots, and fails its lease after its exit", () => {
    const { core, request, said, done } = server();
    request(0, "lease", { vmId: 0, runtime: "fake", options });
    request(1, "dispose", { vmId: 0 });
    // Created once given up: disposed of at once.
    core.receive({ type: "created", vmId: 0 });
    core.receive({ type: "bootFailed", vmId: 0, error: "Error: disposed of" });
    assert.deepEqual(said(), []);
    core.receive({ type: "exited", vmId: 0, exit: { reason: "disposed" } });
    assert.deepEqual(said(), ["exited", "ok 1", "err 0"]);
    assert.deepEqual(done, ["boot 0", "abortBoot 0", "dispose 0"]);
  });

  void it("refuses an id used before, and disposing of a VM never leased", () => {
    const { request, said } = server();
    request(0, "lease", { vmId: 3, runtime: "fake", options });
    request(1, "lease", { vmId: 3, runtime: "fake", options });
    request(2, "dispose", { vmId: 4 });
    // Never booted, as its id was skipped: there is nothing to dispose of.
    request(3, "dispose", { vmId: 1 });
    assert.deepEqual(said(), ["err 1", "err 2", "ok 3"]);
  });

  void it("closes its channel once it reports a VM whose teardown is unconfirmed", () => {
    const { core, request, said, done } = server();
    request(0, "lease", { vmId: 0, runtime: "fake", options });
    core.receive({ type: "created", vmId: 0 });
    core.receive({ type: "exited", vmId: 0, exit: { reason: "unconfirmed", detail: "x" } });
    assert.deepEqual(said(), ["exited"]);
    assert.ok(done.includes("close"));
  });

  void it("runs operations only on VMs it has, and cuts errors to fit", () => {
    const { core, request, sent, done } = server();
    request(0, "call", { vmId: 0, payload: new Uint8Array() });
    request(1, "lease", { vmId: 0, runtime: "fake", options });
    core.receive({ type: "created", vmId: 0 });
    request(2, "call", { vmId: 0, payload: new Uint8Array() });
    core.receive({ type: "answer", id: 2, reply: { ok: false, error: "e".repeat(100_000) } });
    assert.deepEqual(done, ["boot 0", "call 0 (2)"]);
    const [noVm, failed] = sent;
    assert.ok(noVm?.t === "res" && !noVm.ok && noVm.error === "Error: no such VM: 0");
    assert.ok(failed?.t === "res" && !failed.ok && failed.error.length < 11_000);
    assert.match(failed.error, /truncated/);
  });

  void it("gives up every lease, and disposes of every VM, when its channel closes", () => {
    const { core, request, said, done } = server();
    request(0, "lease", { vmId: 0, runtime: "fake", options });
    core.receive({ type: "created", vmId: 0 });
    core.receive({ type: "booted", vmId: 0 });
    request(1, "lease", { vmId: 1, runtime: "fake", options });
    core.receive({ type: "ended" });
    assert.deepEqual(done, ["boot 0", "boot 1", "close", "dispose 0", "abortBoot 1", "closed"]);
    assert.deepEqual(said(), ["ok 0"]);
  });
});
