import assert from "node:assert/strict";
import { it } from "node:test";
import { RecordingTraceSource, ReplayingTraceSource } from "determined";

import { explore, simulate, type SimulationClock } from "./simulation.ts";

/** The first timer cancels the other, then schedules a follow-up. */
async function race(clock: SimulationClock) {
  assert.equal(clock.now(), 0);
  const winner = await new Promise<string>((resolve) => {
    const cancelA = clock.after(1, () => {
      cancelB();
      resolve("a");
    });
    const cancelB = clock.after(1, () => {
      cancelA();
      resolve("b");
    });
  });
  assert.equal(clock.pendingTimers, 0);
  await new Promise<void>((resolve) => {
    clock.after(2, resolve);
  });
  assert.equal(clock.now(), 3);
  return winner;
}

void it("runs once per simulation and reproduces the same timer choice from a seed", async () => {
  let runs = 0;
  const scenario = (clock: SimulationClock) => {
    runs++;
    return race(clock);
  };
  const winner = await simulate(42, scenario);
  assert.equal(runs, 1);
  assert.equal(await simulate(42, scenario), winner);
  assert.equal(runs, 2);
});

void it("explores each timer choice once", async () => {
  let runs = 0;
  const winners = await explore((clock) => {
    runs++;
    return race(clock);
  });
  assert.deepEqual(new Set(winners), new Set(["a", "b"]));
  assert.equal(runs, 2);
});

void it("replays every entropy draw, timer firing and cancellation", async () => {
  const recording = new RecordingTraceSource({ random: () => 0.75 });
  const winner = await simulate(recording, race);
  assert.equal(winner, "b");
  const playback = new ReplayingTraceSource(recording.getTrace());
  assert.equal(await simulate(playback, race), winner);
  playback.assertFullyConsumed();
});
