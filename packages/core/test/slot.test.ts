import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Slot } from "@dp-wasm/core";

const tick = () => new Promise((resolve) => setImmediate(resolve));

void describe("Slot", () => {
  void it("has one holder at a time, in the order they asked, until what each holds is gone", async () => {
    const slot = new Slot();
    const order: string[] = [];
    const first = await slot.take();
    const second = slot.take().then((free) => {
      order.push("second");
      return free;
    });
    const third = slot.take().then((free) => {
      order.push("third");
      free(Promise.resolve());
    });
    const gone = Promise.withResolvers<undefined>();
    first(gone.promise);
    await tick();
    assert.deepEqual(order, []);
    gone.resolve(undefined);
    (await second)(Promise.reject(new Error("gone all the same")));
    await third;
    assert.deepEqual(order, ["second", "third"]);
    await slot.drained();
  });

  void it("passes the slot on past a holder that gave up waiting", async () => {
    const slot = new Slot();
    const first = await slot.take();
    const giveUp = new AbortController();
    const abandoned = slot.take(giveUp.signal);
    const next = slot.take();
    giveUp.abort(new Error("gave up"));
    await assert.rejects(abandoned, { message: "gave up" });
    let drained = false;
    void slot.drained().then(() => (drained = true));
    first(Promise.resolve());
    (await next)(Promise.resolve());
    await tick();
    assert.ok(drained);
  });
});
