/** Deterministic time for one coordinator. Leave Node's globals and microtasks alone. */
import assert from "node:assert/strict";
import {
  type EntropySource,
  RecordingTraceSource,
  ReplayingTraceSource,
  SimulationImpl,
  type SimulationTask,
} from "determined";

import type { Clock } from "@dp-wasm/core";

function simulationClock(task: SimulationTask): Clock {
  return {
    now: () => task.monotonicNow(),
    after(ms, handler) {
      const timer = task.createDeadline(ms, "timer");
      // determined forbids scheduling from its abort listeners. Dispatch after the
      // listener returns, before the next timer is chosen at quiescence.
      timer.signal.addEventListener(
        "abort",
        () => {
          queueMicrotask(() => {
            timer.cancel();
            handler();
          });
        },
        { once: true },
      );
      return () => {
        timer.cancel();
      };
    },
  };
}

/** Run a scenario, then replay every entropy draw and timer event on a fresh instance. */
export async function replay<T>(seed: number, scenario: (clock: Clock) => Promise<T>): Promise<T> {
  const run = async (entropy: EntropySource) => {
    const simulation = new SimulationImpl(
      { log: () => undefined, error: () => undefined },
      entropy,
      () => 0,
      {
        maxSchedulingSteps: 200,
        maxVirtualDurationMs: 300_000,
        // A far-off timeout mustn't preempt an already-due message. Vary ties.
        pickTimerIndex(timers, _now, random) {
          const first = Math.min(...timers.map((t) => t.deadline));
          const ready = timers.flatMap((t, i) => (t.deadline === first ? [i] : []));
          const choice =
            ready.length === 1 ? 0 : Math.floor(random("simultaneous events") * ready.length);
          const index = ready[choice];
          assert.ok(index !== undefined);
          return index;
        },
      },
    );
    const result = await simulation.runTasks([
      { name: "coordinator", f: (task: SimulationTask) => scenario(simulationClock(task)) },
    ] as const);
    if (result.isErr()) throw result.error;
    return result.value[0];
  };

  let state = seed;
  const recording = new RecordingTraceSource({
    random: () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 2 ** 32;
    },
  });
  const result = await run(recording);
  const playback = new ReplayingTraceSource(recording.getTrace());
  assert.deepEqual(await run(playback), result);
  playback.assertFullyConsumed();
  return result;
}
