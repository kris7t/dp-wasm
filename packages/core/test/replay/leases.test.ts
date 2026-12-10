/**
 * Replays traces of the `leases` model (spec/leases.qnt) against the
 * coordinator's code, over a channel the replay scripts, with the host's
 * messages taken from the trace (an honest host's, or a compromised one's).
 * After each step, and once no microtask is left, what the code shows of its
 * state must be what the model's state says (see `leases-observed.ts`; the
 * code is driven and read in `coordinator.ts`).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Coordinator } from "./coordinator.ts";
import { modelTraces, type Trace } from "./itf.ts";
import { type C2H, Picks, State } from "./leases-model.ts";
import { type Driver, expected } from "./leases-observed.ts";

/** Lets the code run until no microtask is left. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function step(driver: Driver, action: string, picks: Picks): void {
  const actions = driver as unknown as Record<string, (picks: Picks) => void>;
  const handler = actions[action];
  assert.ok(handler, `an action of the model: ${action}`);
  handler.call(driver, picks);
}

async function replay(trace: Trace): Promise<void> {
  const coordinator: Driver = new Coordinator();
  const sent: C2H[] = [];
  let before: State | undefined;
  for (const [index, raw] of trace.states.entries()) {
    const state = State.parse(raw.vars);
    const picks = Picks.parse(raw.picks);
    if (before !== undefined) {
      coordinator.before = before;
      step(coordinator, raw.action, picks);
      // A coordinator step (not the host's) appends what it sends to `c2h`.
      if (!/^[hx]/.test(raw.action)) sent.push(...state.c2h.slice(before.c2h.length));
    }
    await settle();
    assert.deepEqual(
      coordinator.observe(),
      expected(state, sent),
      `step ${String(index)} (${raw.action} ${JSON.stringify(raw.picks)}) of ${trace.file}`,
    );
    before = state;
  }
}

void describe("replaying the leases model against the coordinator", () => {
  const traces = modelTraces("leases_sim", 1);
  for (const [index, trace] of traces.entries()) {
    const honest = trace.states[0]?.vars["honest"] === true;
    void it(`trace ${String(index)} (${honest ? "honest" : "compromised"} host)`, () =>
      replay(trace));
  }
});
