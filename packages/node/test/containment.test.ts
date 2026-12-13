/** Exercise both ends of the sandbox protocol, including the Node frame codec. */
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import * as z from "zod";

import {
  type Channel,
  type Clock,
  type JobSpec,
  LocalVmProvider,
  RpcPeer,
  runJob,
  serveVmProvider,
  vmOptions,
  type VmOutputChunk,
  type VmProvider,
} from "@dp-wasm/core";
import { DEFAULT_ISOLATION, DEFAULT_LIMITS } from "@dp-wasm/model";
import { bytes, FakeRuntime, str } from "../../core/test/fake-runtime.ts";
import { explore, simulate } from "../../core/test/simulation.ts";
import { streamChannel, type StreamChannelOptions } from "../src/ipc-channel.ts";
import { simulatedPool } from "./simulated-pool.ts";

const spec = (source: string): JobSpec => ({
  runtime: "fake",
  source,
  submission: source,
  fileName: "s",
  maxBytes: 100,
  limits: DEFAULT_LIMITS,
  isolation: DEFAULT_ISOLATION,
  graders: [{ kind: "source", name: "g", source: "g", fileName: "g", include: [] }],
});

const Request = z.object({
  t: z.literal("req"),
  method: z.string(),
  id: z.int(),
  params: z.object({ vmId: z.int(), artifactId: z.int().optional() }),
});

interface Traffic {
  /** Artifact references sent to each process, including any rejected by its server. */
  loads: Map<number, number[]>;
  /** Pids in the order that the simulation delivered student calls. */
  calls: number[];
  /** Pids that received replies from the coordinator. */
  replies: number[];
}

const Reply = z.object({ t: z.literal("res") });

type Fault =
  "student request" | "disconnect" | "invalid reply" | "invalid exit" | { output: VmOutputChunk[] };

/** Only the first student call on the designated channel is disturbed. */
function connect(
  runtime: FakeRuntime,
  options: StreamChannelOptions,
  pid: number,
  traffic: Traffic,
  fault?: Fault,
): Channel {
  const loads: number[] = [];
  traffic.loads.set(pid, loads);
  const toHost = new PassThrough();
  const toCoordinator = new PassThrough();
  const client = streamChannel(toCoordinator, toHost, options);
  const server = streamChannel(toHost, toCoordinator, {
    maxMessageBytes: Infinity,
    maxQueuedBytes: Infinity,
  });
  const peer = new RpcPeer(server, { maxIncomingRequests: Infinity });
  serveVmProvider(peer, new LocalVmProvider({ adapters: [runtime] }));
  return {
    ...client,
    send(message) {
      if (Reply.safeParse(message).success) traffic.replies.push(pid);
      const request = Request.safeParse(message);
      if (request.success && request.data.method === "load") {
        const { artifactId } = request.data.params;
        if (artifactId !== undefined) loads.push(artifactId);
      }
      if (!request.success || request.data.method !== "call") {
        client.send(message);
        return;
      }
      const {
        id,
        params: { vmId },
      } = request.data;
      runtime.clock.after(1, () => {
        if (peer.closed) return;
        traffic.calls.push(pid);
        const action = fault;
        fault = undefined;
        switch (action) {
          case "student request":
            server.send({
              t: "req",
              id,
              method: "graderRequest",
              params: {
                vmId,
                request: { type: "endTest", testId: "g:1", outcome: { kind: "pass" } },
              },
            });
            break;
          case "disconnect":
            server.close();
            break;
          case "invalid reply":
            server.send({ t: "res", id, ok: true, result: { ok: true, value: "not bytes" } });
            break;
          case "invalid exit":
            server.send({
              t: "evt",
              name: "exited",
              params: { vmId, exit: { reason: "invalid" } },
            });
            break;
          case undefined:
            client.send(message);
            break;
          default:
            server.send({
              t: "evt",
              name: "exited",
              params: { vmId, exit: { reason: "output_limit", output: action.output } },
            });
            server.send({
              t: "res",
              id,
              ok: true,
              result: { ok: false, failure: { kind: "output_limit" } },
            });
        }
      });
    },
  };
}

function fixture(clock: Clock, fault?: Fault, parallelCalls = 1) {
  const traffic: Traffic = { loads: new Map(), calls: [], replies: [] };
  const runtimes: FakeRuntime[] = [];
  const { pool, events } = simulatedPool(
    clock,
    { confinement: "none" },
    2,
    (pid, _events, options) => {
      const runtime = new FakeRuntime(clock);
      runtimes.push(runtime);
      runtime.graders.set("g", [
        {
          name: "check",
          maxScore: 3,
          required: true,
          async run(host) {
            const started = await host.beginTest({
              type: "beginTest",
              name: "check",
              maxScore: 3,
              required: true,
            });
            assert.ok(started.ok);
            const { testId } = started;
            const answers = await Promise.all(
              Array.from({ length: parallelCalls }, () =>
                host.call({ type: "call", testId, payload: bytes("print:student output") }),
              ),
            );
            const pass = answers.every(
              (answer) => answer.outcome === "ok" && str(answer.payload) === "loaded=blue",
            );
            await host.endTest({
              type: "endTest",
              testId,
              outcome: { kind: pass ? "pass" : "fail" },
            });
          },
        },
      ]);
      return connect(runtime, options, pid, traffic, pid === 1 ? fault : undefined);
    },
  );
  async function finish() {
    await pool.close();
    assert.equal(pool.failed.aborted, false);
    assert.ok(runtimes.every((runtime) => runtime.vms.every((vm) => vm.torndown)));
    assert.equal(events.filter((e) => e === "release").length, runtimes.length);
  }
  return { pool, traffic, finish };
}

function lease(job: VmProvider) {
  return job.lease("fake", vmOptions("student", DEFAULT_LIMITS), {
    signal: new AbortController().signal,
    adopt: (vm) => vm,
  });
}

async function compile(job: VmProvider, source: string) {
  const compiler = await lease(job);
  const result = await compiler.compile(source, "s", 100);
  compiler.dispose();
  await compiler.exited;
  assert.ok(result.ok && result.value.ok);
  const { artifact } = result.value;
  assert.ok(!(artifact instanceof Uint8Array));
  return artifact;
}

function retainedOutput(output: VmOutputChunk[], outputBytes: number) {
  return simulate(1, async (clock) => {
    const { pool, finish } = fixture(clock, { output });
    const limits = { ...DEFAULT_LIMITS, outputBytes };
    const result = await runJob(pool, { ...spec("blue"), limits }, clock);
    await finish();
    const [test] = result.tests;
    assert.equal(test?.status, "crashed");
    assert.equal(test.score, 0);
    return [test.stdout, test.stderr];
  });
}

void describe("sandbox containment under determined", () => {
  void it("rejects foreign and stale references locally even with identical artifact ids", async () => {
    await simulate(1, async (clock) => {
      const {
        pool,
        traffic: { loads },
        finish,
      } = fixture(clock);
      const a = pool.forJob();
      const b = pool.forJob();
      const first = await compile(a, "left");
      const second = await compile(b, "blue");
      assert.equal(first.byteLength, second.byteLength);
      const original = await lease(a);
      assert.ok((await original.load(first, 100, 100)).ok);
      const loader = await lease(b);
      async function rejectForeign() {
        const result = await loader.load(first, 100, 100);
        assert.equal(result.ok, false);
        assert.deepEqual(loads.get(2), []);
      }
      await rejectForeign();
      await a.close();
      await rejectForeign();
      assert.ok((await loader.load(second, 100, 100)).ok);
      assert.deepEqual(loads.get(1), [0]);
      assert.deepEqual(loads.get(2), [0]);
      const answer = await loader.call(bytes("state"));
      assert.ok(answer.ok);
      assert.equal(str(answer.value), "loaded=blue");
      await b.close();
      await finish();
    });
  });

  for (const fault of ["student request", "disconnect", "invalid reply", "invalid exit"] as const) {
    void it(`isolates concurrent grades during a student call (${fault})`, async () => {
      const baseline = await simulate(1, async (clock) => {
        const { pool, finish } = fixture(clock);
        const alone = await runJob(pool, spec("blue"), clock);
        await finish();
        return alone;
      });
      assert.equal(baseline.status, "graded");
      assert.equal(baseline.score, 3);
      assert.equal(baseline.tests[0]?.stdout, "student output");
      const runs = await explore(async (clock) => {
        const { pool, traffic, finish } = fixture(clock, fault);
        const [affected, neighbor] = await Promise.all([
          runJob(pool, spec("red"), clock),
          runJob(pool, spec("blue"), clock),
        ]);
        await finish();
        assert.deepEqual(neighbor, baseline);
        assert.equal(affected.score, 0);
        const retry = fault === "student request" || fault === "disconnect";
        assert.equal(affected.retried !== undefined, retry);
        assert.equal(traffic.loads.size, retry ? 6 : 4);
        // Both student hosts have local artifact zero. Neither may direct
        // grader operations, even when VM and request ids also coincide.
        assert.deepEqual(traffic.loads.get(1), [0]);
        assert.deepEqual(traffic.loads.get(2), [0]);
        assert.ok(!traffic.replies.includes(1) && !traffic.replies.includes(2));
        assert.equal(affected.status, fault === "invalid exit" ? "infrastructure_error" : "graded");
        if (retry) assert.equal(affected.tests[0]?.status, "failed");
        if (fault === "invalid reply") assert.equal(affected.tests[0]?.status, "crashed");
        return traffic.calls.slice(0, 2).join();
      });
      assert.deepEqual(new Set(runs), new Set(["1,2", "2,1"]));
    });
  }

  void it("retains one UTF-8 prefix across both student output streams", async () => {
    const output: VmOutputChunk[] = [
      ["stdout", "aé"],
      ["stderr", "😀z"],
      ["stdout", "end"],
    ];
    for (const [outputBytes, stdout, stderr] of [
      [1, "a", undefined],
      [2, "a", undefined],
      [3, "aé", undefined],
      [6, "aé", undefined],
      [7, "aé", "😀"],
      [8, "aé", "😀z"],
      [9, "aée", "😀z"],
    ] as const) {
      assert.deepEqual(await retainedOutput(output, outputBytes), [stdout, stderr]);
    }
  });

  void it("stops both streams at the first character that exceeds the shared budget", async () => {
    const chunk = fc.tuple(
      fc.constantFrom("stdout", "stderr"),
      fc.string({ unit: "binary", maxLength: 8 }),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(chunk, { maxLength: 12 }),
        fc.integer({ min: 1, max: 64 }),
        async (output, limit) => {
          // Count complete code points in arrival order, independently of the VM's chunks.
          const kept = { stdout: "", stderr: "" };
          let used = 0;
          chunks: for (const [stream, text] of output) {
            for (const character of text) {
              used += Buffer.byteLength(character);
              if (used > limit) break chunks;
              kept[stream] += character;
            }
          }
          assert.deepEqual(await retainedOutput(output, limit), [
            kept.stdout || undefined,
            kept.stderr || undefined,
          ]);
        },
      ),
    );
  });

  for (const count of [16, 17]) {
    void it(`enforces the grader channel limit with ${String(count)} simultaneous requests`, async () => {
      await simulate(1, async (clock) => {
        const { pool, finish } = fixture(clock, undefined, count);
        const result = await runJob(pool, spec("blue"), clock);
        await finish();
        if (count === 16) {
          assert.equal(result.status, "graded");
          assert.equal(result.score, 3);
          assert.equal(result.tests[0]?.calls, 16);
          assert.equal(result.retried, undefined);
        } else {
          assert.equal(result.status, "infrastructure_error");
          assert.equal(result.score, 0);
          assert.match(result.retried ?? "", /more than 16 requests/);
          assert.match(result.error ?? "", /more than 16 requests/);
        }
      });
    });
  }
});
