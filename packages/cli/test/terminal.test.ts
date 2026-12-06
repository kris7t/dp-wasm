import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { forTerminal, jsonForTerminal, linesForTerminal } from "../src/terminal.ts";

// ESC, CSI (C1), CR, a line break, DEL, and a right-to-left override.
const NASTY = "a\u001b[2Jb\u009b31mc\rd\ne\u007ff\u202eg\u2066h";

void describe("forTerminal", () => {
  void it("shows control and bidirectional characters as escapes", () => {
    assert.equal(forTerminal(NASTY), "a\\x1b[2Jb\\x9b31mc\\rd\\ne\\x7ff\\u202eg\\u2066h");
    assert.equal(
      forTerminal("fib.ex: ok, \u00fcn\u00efc\u00f6d\u00e9"),
      "fib.ex: ok, \u00fcn\u00efc\u00f6d\u00e9",
    );
  });

  void it("keeps line breaks between lines", () => {
    assert.equal(linesForTerminal("a\u001b\nb\rc"), "a\\x1b\nb\\rc");
  });
});

void describe("jsonForTerminal", () => {
  void it("escapes what JSON.stringify leaves, and decodes to the same value", () => {
    const value = { submission: NASTY, tests: [{ feedback: NASTY }] };
    const json = jsonForTerminal(value);
    // Only its own line breaks are left.
    assert.doesNotMatch(json.replaceAll("\n", ""), /[\p{Cc}\p{Bidi_Control}]/u);
    assert.match(json, /\\u009b31m/);
    assert.match(json, /\\u202e/);
    assert.deepEqual(JSON.parse(json), value);
  });
});
