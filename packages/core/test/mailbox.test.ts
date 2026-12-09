import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type Core, Mailbox } from "../src/mailbox.ts";

/** Records what it receives; on `forward`, posts `then` to `to`. */
class Recorder implements Core<string> {
  readonly seen: string[];
  readonly #name: string;
  forward: ((message: string) => void) | undefined;

  constructor(name: string, seen: string[]) {
    this.#name = name;
    this.seen = seen;
  }

  receive(message: string): void {
    this.seen.push(`${this.#name}:${message}`);
    if (message.startsWith("ping")) this.forward?.(`pong after ${message}`);
  }
}

void describe("Mailbox", () => {
  void it("processes a message, and all it causes, before post returns", () => {
    const mailbox = new Mailbox();
    const seen: string[] = [];
    const a = new Recorder("a", seen);
    const b = new Recorder("b", seen);
    a.forward = mailbox.addressOf(b);
    mailbox.addressOf(a)("ping");
    assert.deepEqual(seen, ["a:ping", "b:pong after ping"]);
    assert.equal(mailbox.processing, false);
  });

  void it("queues what is posted while processing after what is queued already", () => {
    const mailbox = new Mailbox();
    const seen: string[] = [];
    const a = new Recorder("a", seen);
    const b = new Recorder("b", seen);
    const toA = mailbox.addressOf(a);
    const toB = mailbox.addressOf(b);
    a.forward = toB;
    // An outside event arriving while the first is processed (e.g. from a
    // synchronous callback of I/O a core asked for) waits for its turn.
    mailbox.post(() => {
      toA("ping 1");
      toA("ping 2");
      seen.push("first done");
    });
    assert.deepEqual(seen, [
      "first done",
      "a:ping 1",
      "a:ping 2",
      "b:pong after ping 1",
      "b:pong after ping 2",
    ]);
  });

  void it("processes the rest of the queue when a delivery throws, then throws", () => {
    const mailbox = new Mailbox();
    const seen: string[] = [];
    assert.throws(
      () => {
        mailbox.post(() => {
          mailbox.post(() => seen.push("after"));
          throw new Error("a bug");
        });
      },
      { message: "a bug" },
    );
    assert.deepEqual(seen, ["after"]);
    mailbox.post(() => seen.push("next"));
    assert.deepEqual(seen, ["after", "next"]);
  });
});
