import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Checks } from "../src/checks.ts";

void describe("checks of a language VM", () => {
  function start() {
    const checks = new Checks();
    const cancelled = new Set<number>();
    const finish = new Map<number, () => void>();
    const check = (epoch: number, keep?: boolean) =>
      checks.run(
        { epoch, keep },
        () => cancelled.add(epoch),
        () =>
          new Promise<string>((resolve) =>
            finish.set(epoch, () => {
              resolve("done");
            }),
          ),
      );
    return { checks, check, finish, cancelled: () => [...cancelled] };
  }

  void it("are superseded by those of higher epochs", async () => {
    const { check, finish, cancelled } = start();
    void check(1);
    const second = check(2);
    assert.deepEqual(cancelled(), [1]);
    // Came late: the higher epoch goes on.
    assert.equal(await check(1), undefined);
    assert.deepEqual(cancelled(), [1]);
    finish.get(2)?.();
    assert.equal(await second, "done");
  });

  void it("are cancelled up to an epoch", async () => {
    const { checks, check, cancelled } = start();
    void check(1);
    checks.cancel(1);
    assert.deepEqual(cancelled(), [1]);
    assert.equal(await check(1), undefined);
    void check(2);
    checks.cancel(1);
    assert.deepEqual(cancelled(), [1]);
  });

  void it("go on if kept, from the start or later, while others don't", () => {
    const { checks, check, cancelled } = start();
    void check(1);
    checks.keep(1);
    void check(2);
    void check(3, true);
    assert.deepEqual(cancelled(), [2]);
    void check(4);
    checks.cancel(4);
    assert.deepEqual(cancelled(), [2, 4]);
  });

  void it("start although superseded if kept, without cancelling later ones", () => {
    const { check, finish, cancelled } = start();
    void check(2);
    void check(1, true);
    assert.ok(finish.has(1));
    assert.deepEqual(cancelled(), []);
  });

  void it("aren't cancelled once done", async () => {
    const { checks, check, finish, cancelled } = start();
    const first = check(1);
    finish.get(1)?.();
    await first;
    checks.keep(1);
    checks.cancel(1);
    assert.deepEqual(cancelled(), []);
  });
});
