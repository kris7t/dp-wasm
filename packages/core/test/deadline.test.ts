import assert from "node:assert/strict";
import { it } from "node:test";

import { ExecutionBudget, EXPIRED } from "@dp-wasm/core";
import { explore } from "./simulation.ts";

void it("rejects completion exactly at the cumulative budget in either timer order", async () => {
  const runs = await explore(async (clock) => {
    const budget = new ExecutionBudget(5, clock);
    function wait(ms: number) {
      return new Promise<void>((resolve) => {
        clock.after(ms, resolve);
      });
    }
    await budget.run(() => wait(2));
    await wait(10);
    assert.equal(budget.elapsedMs, 2);

    let completed = false;
    const final = Promise.withResolvers<undefined>();
    const cancel = clock.after(3, () => {
      completed = true;
      final.resolve(undefined);
    });
    const result = await budget.run(() => final.promise);
    cancel();
    assert.equal(result, EXPIRED);
    assert.equal(budget.elapsedMs, 5);
    assert.equal(await budget.run(() => assert.fail("ran after expiry")), EXPIRED);
    assert.equal(clock.pendingTimers, 0);
    return completed;
  });
  assert.deepEqual(new Set(runs), new Set([true, false]));
});
