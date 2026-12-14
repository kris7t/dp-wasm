/** Deterministic time for one coordinator. Leave Node's globals and microtasks alone. */
import assert from "node:assert/strict";
import { type Deadline, type EntropySource, SimulationImpl, type SimulationTask } from "determined";

import type { Clock } from "@dp-wasm/core";

export interface SimulationClock extends Clock {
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

function seeded(state: number): EntropySource {
  return {
    random() {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 2 ** 32;
    },
  };
}

/** A path fixes the first few timer choices for exhaustive exploration. */
async function run<T>(entropy: EntropySource, scenario: Scenario<T>, path?: readonly number[]) {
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
          if (path === undefined) choice = Math.floor(random("simultaneous events") * ready.length);
          else {
            choice = path[widths.length] ?? 0;
            widths.push(ready.length);
          }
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
}

/** Run once on a fresh clock. Only replay tests supply a trace source. */
export async function simulate<T>(
  source: number | EntropySource,
  scenario: Scenario<T>,
): Promise<T> {
  const entropy = typeof source === "number" ? seeded(source) : source;
  return (await run(entropy, scenario)).value;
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
    const { value, widths } = await run(seeded(1), scenario, path).catch((cause: unknown) => {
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

/** All events are attempted, even if a previous one closed the system under test. */
export async function race(clock: Clock, actions: Record<string, () => void>) {
  const order: string[] = [];
  await Promise.all(
    Object.entries(actions).map(
      ([name, act]) =>
        new Promise<void>((resolve) => {
          clock.after(1, () => {
            order.push(name);
            act();
            resolve();
          });
        }),
    ),
  );
  return order;
}
