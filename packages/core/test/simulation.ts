/** Deterministic time for one coordinator. Leave Node's globals and microtasks alone. */
import assert from "node:assert/strict";
import {
  type Deadline,
  type EntropySource,
  RecordingTraceSource,
  ReplayingTraceSource,
  SimulationImpl,
  type SimulationTask,
} from "determined";

import type { Clock } from "@dp-wasm/core";

interface SimulationClock extends Clock {
  /** Check before determined cleans up timers belonging to a finished task. */
  readonly pendingTimers: number;
}

function simulationClock(task: SimulationTask): SimulationClock {
  const pending = new Set<Deadline>();
  return {
    get pendingTimers() {
      return pending.size;
    },
    now: () => task.monotonicNow(),
    after(ms, handler) {
      const timer = task.createDeadline(ms, "timer");
      pending.add(timer);
      // determined forbids scheduling from its abort listeners. Dispatch after the
      // listener returns, before the next timer is chosen at quiescence.
      timer.signal.addEventListener(
        "abort",
        () => {
          queueMicrotask(() => {
            if (!pending.delete(timer)) return;
            timer.cancel();
            handler();
          });
        },
        { once: true },
      );
      return () => {
        pending.delete(timer);
        timer.cancel();
      };
    },
  };
}

type Scenario<T> = (clock: SimulationClock) => Promise<T>;

/** A seed samples ties. A path chooses one timer at each tie, defaulting to the first. */
async function checkTrace<T>(schedule: number | readonly number[], scenario: Scenario<T>) {
  const run = async (entropy: EntropySource) => {
    const widths: number[] = [];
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
          let choice = 0;
          if (ready.length > 1) {
            choice =
              typeof schedule === "number"
                ? Math.floor(random("simultaneous events") * ready.length)
                : (schedule[widths.length] ?? 0);
            widths.push(ready.length);
          }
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
    return { value: result.value[0], widths };
  };

  let state = typeof schedule === "number" ? schedule : 1;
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

/** Run a scenario, then replay every entropy draw and timer event on a fresh instance. */
export async function replay<T>(seed: number, scenario: Scenario<T>): Promise<T> {
  return (await checkTrace(seed, scenario)).value;
}

/**
 * Enumerate all choices among equally early timers until the scenario returns.
 * Discover branches anew on each run since earlier choices may cancel or add
 * timers. Exceeding the bound fails the test rather than silently sampling.
 */
export async function explore<T>(scenario: Scenario<T>, limit = 256): Promise<T[]> {
  const pending: number[][] = [[]];
  const results: T[] = [];
  while (pending.length > 0) {
    const path = pending.pop();
    assert.ok(path);
    assert.ok(results.length < limit, `more than ${String(limit)} schedules`);
    const { value, widths } = await checkTrace(path, scenario).catch((cause: unknown) => {
      throw new Error(`failed at timer choices ${JSON.stringify(path)} (then first at each tie)`, {
        cause,
      });
    });
    results.push(value);
    assert.ok(widths.length >= path.length, "the chosen prefix must be reachable");
    // The path fixed the earlier choices. This run took branch zero for the rest.
    for (const width of widths.slice(path.length)) {
      for (let i = 1; i < width; i++) pending.push([...path, i]);
      path.push(0);
    }
  }
  return results;
}
