/** Observe VM identity, state and output across test boundaries in one job. */
import assert from "node:assert/strict";
import { it } from "node:test";
import * as fc from "fast-check";

import { runJob, type VmRole } from "@dp-wasm/core";
import { DEFAULT_LIMITS, type Isolation, IsolationMode, type TestStatus } from "@dp-wasm/model";
import {
  bytes,
  FakeRuntime,
  type FakeVm,
  type GraderScript,
  str,
} from "../../core/test/fake-runtime.ts";
import { simulate, type SimulationClock } from "../../core/test/simulation.ts";
import { assertJobResult, serveRuntime, simulatedPool } from "./simulated-pool.ts";

const recycleLimit = 5;
const endings = [
  "pass",
  "fail",
  "student reset refused",
  "grader reset refused",
  "slow recycle",
  "crash",
  "timeout",
  "interrupted",
  "left open",
  "idle exit",
] as const;
type Ending = (typeof endings)[number];

const failures: Partial<Record<Ending, TestStatus>> = {
  fail: "failed",
  crash: "crashed",
  timeout: "timeout",
  "left open": "error",
};

// A negative verdict is a normal end for both VMs. Student failures don't
// invalidate the grader that reported them.
function reusable(role: VmRole, mode: IsolationMode, last: Ending | undefined) {
  if (!last || last === "left open" || mode === "vm" || mode === "process") return false;
  if (mode === "reset" && last === `${role} reset refused`) return false;
  return (
    role === "grader" ||
    !["crash", "timeout", "interrupted", "idle exit", "slow recycle"].includes(last)
  );
}

interface Observation {
  student: FakeVm;
  grader: FakeVm;
  memory: string;
  interrupted?: { recycled: boolean; tornDown: boolean; replies: string[] };
}

function grader(steps: readonly Ending[], processes: FakeRuntime[]) {
  const observed: Observation[] = [];
  function live(role: VmRole) {
    const active = processes.flatMap((runtime) =>
      runtime.vms
        .filter((vm) => vm.options.role === role && vm.alive)
        .map((vm) => ({ runtime, vm })),
    );
    assert.equal(active.length, 1);
    const [match] = active;
    assert.ok(match);
    return match;
  }

  const script: GraderScript = steps.map((ending, i) => ({
    name: String(i),
    reset: ending !== "grader reset refused",
    async run(host, index) {
      const name = String(i);
      const started = await host.beginTest({ type: "beginTest", index });
      assert.ok(started.ok);
      const { testId } = started;
      const call = (command: string) =>
        host.call({ type: "call", testId, payload: bytes(command) });
      const { vm: student, runtime } = live("student");
      runtime.canReset = ending !== "student reset refused";
      runtime.recycleMs = ending === "slow recycle" ? recycleLimit + 1 : 0;
      const got = await call("get");
      assert.equal(got.outcome, "ok");
      const observation: Observation = {
        student,
        grader: live("grader").vm,
        memory: str(got.payload),
      };
      observed.push(observation);
      await call(`put:${name}`);
      await call(`print:${name}`);
      if (ending === "left open") return;
      if (ending === "crash") await call("crash");
      if (ending === "timeout") await call("hang");
      // End with a running call and a second one still queued.
      const recycles = student.recycles;
      const pending = ending === "interrupted" ? [call("hang"), call("print:late")] : [];
      if (pending.length) await runtime.delay(1);
      await host.endTest({
        type: "endTest",
        testId,
        outcome: { kind: ending === "fail" ? "fail" : "pass" },
      });
      if (pending.length) {
        // Check before awaiting the calls. A later timeout could hide premature reuse.
        observation.interrupted = {
          recycled: student.recycles !== recycles,
          tornDown: student.torndown,
          replies: (await Promise.all(pending)).map((reply) => reply.outcome),
        };
      }
      if (ending === "idle exit") student.dispose();
    },
  }));
  return { script, observed };
}

async function checkHistory(
  clock: SimulationClock,
  isolation: Isolation,
  history: readonly Ending[],
) {
  // The final test observes the last generated transition too.
  const steps: Ending[] = [...history, "pass"];
  const processes: FakeRuntime[] = [];
  const { script, observed } = grader(steps, processes);
  const { pool, events } = simulatedPool(clock, {}, 1, (_pid, _events, options) => {
    const runtime = new FakeRuntime(clock);
    processes.push(runtime);
    runtime.teardownMs.student = 2;
    runtime.teardownMs.grader = 2;
    runtime.graders.set("g", script);
    return serveRuntime(runtime, options).client;
  });
  const result = await runJob(
    pool,
    {
      runtime: "fake",
      submission: "s",
      source: "s",
      fileName: "s",
      maxBytes: 100,
      isolation,
      limits: { ...DEFAULT_LIMITS, testTimeoutMs: 5, loadTimeoutMs: recycleLimit },
      graders: [{ kind: "source", name: "g", source: "g", fileName: "g", include: [] }],
    },
    clock,
  );
  await pool.close();
  assertJobResult(result);
  assert.equal(result.status, "graded", result.error ?? "job failed");
  assert.equal(result.retried, undefined);
  assert.equal(observed.length, steps.length);
  assert.equal(result.tests.length, steps.length);
  for (const [i, ending] of steps.entries()) {
    const record = result.tests[i];
    const current = observed[i];
    assert.ok(record && current);
    assert.equal(record.name, String(i));
    assert.equal(record.stdout, String(i));
    assert.equal(record.stderr, ending === "crash" ? "crash report\n" : undefined);
    assert.equal(record.status, failures[ending] ?? "passed");
    assert.equal(record.calls, ["crash", "timeout", "interrupted"].includes(ending) ? 4 : 3);
    assert.equal(record.studentVmMs, ending === "timeout" ? 5 : ending === "interrupted" ? 1 : 0);
    if (ending === "interrupted") {
      assert.deepEqual(current.interrupted, {
        recycled: false,
        tornDown: true,
        replies: ["crashed", "crashed"],
      });
    }

    const previous = observed[i - 1];
    const keepStudent = reusable("student", isolation.student, steps[i - 1]);
    const keepGrader = reusable("grader", isolation.grader, steps[i - 1]);
    assert.equal(
      current.student === previous?.student,
      keepStudent,
      `student VM at test ${String(i)}`,
    );
    assert.equal(current.grader === previous?.grader, keepGrader, `grader VM at test ${String(i)}`);
    assert.equal(current.memory, keepStudent && isolation.student === "none" ? String(i - 1) : "");
  }

  for (const role of ["student", "grader"] as const) {
    const hosts = processes.filter((p) => p.vms.some((vm) => vm.options.role === role));
    // Compiling uses a VM of its own too.
    assert.equal(hosts.length, isolation[role] === "process" ? steps.length + 1 : 1);
    if (isolation[role] === "process") assert.ok(hosts.every((host) => host.vms.length === 1));
  }
  for (const runtime of processes) {
    assert.equal(runtime.overlapping, 0);
    assert.ok(runtime.vms.every((vm) => vm.torndown));
  }
  assert.equal(events.filter((e) => e === "release").length, processes.length);
  assert.equal(clock.pendingTimers, 0);
}

for (const mode of IsolationMode.options) {
  void it(`checks each test ending with ${mode} isolation for both roles`, async () => {
    await simulate(1, (clock) => checkHistory(clock, { student: mode, grader: mode }, endings));
  });
}

void it("isolates successive tests with independent student and grader policies", async () => {
  const mode = fc.constantFrom(...IsolationMode.options);
  const isolation = fc.record({ student: mode, grader: mode });
  const history = fc.array(fc.constantFrom(...endings), {
    minLength: 1,
    maxLength: 8,
    size: "max",
  });
  await fc.assert(
    fc.asyncProperty(isolation, history, fc.nat(), async (modes, steps, seed) => {
      await simulate(seed, (clock) => checkHistory(clock, modes, steps));
    }),
  );
});
