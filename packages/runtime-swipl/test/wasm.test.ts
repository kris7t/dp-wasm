import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import initialize from "swipl-wasm/dist/swipl/swipl-web.js";

import { verifySwiplEngine } from "@dp-wasm/runtime-swipl";
import { prologSources } from "../scripts/prolog-sources.ts";
import { cookRuntime, installQlf } from "../src/qlf.ts";
import { assertQlfSources, bootOptions, data, loader, MiB, runtime, wasm } from "./vm-harness.ts";

const page = 64 * 1024;

void describe("SWI-Prolog Wasm", () => {
  void it("pins the loader alongside the checked Wasm and library image", async () => {
    // On upgrades, review the Wasm import-to-JS map, especially EM_ASM,
    // eval, exits, the filesystem backends, and auto-loading of assets.
    const hash = createHash("sha256")
      .update(await readFile(loader))
      .digest("hex");
    assert.equal(hash, "07050d7aa315678cb5f50bd5ff06cf55a84fc9c34f588328a1ac4c95b91b8e17");
  });

  void it("reproduces each role's runtime QLF across clocks and source enumeration orders", async (t) => {
    const library = await prologSources(["lib/shared", "lib/grading"]);
    let now = Date.UTC(2001, 0, 1);
    t.mock.method(Date, "now", () => now);
    for (const entry of ["student_bridge", "grader"] as const) {
      const expected = await readFile(new URL("../dist/" + entry + ".qlf", import.meta.url));
      for (const sources of [library, library.toReversed()]) {
        const bytes = await cookRuntime(runtime, initialize, entry, sources);
        assert.ok(expected.equals(bytes), entry + " differs from the built runtime");
        now += 5 * 365 * 86400000;
      }
    }
  });

  void it("cooks only the support files needed by each role and fails on source errors", async () => {
    const shared = ["shared/bridge_io", "grading/bridge_term", "grading/bridge_handles"];
    const { module } = await runtime.boot(initialize, bootOptions(64 * MiB));
    for (const [entry, files] of [
      ["student_bridge", [...shared, "shared/diagnostics", "grading/student_bridge"]],
      [
        "grader",
        [
          ...shared,
          "grading/grader",
          "grading/grader_bridge",
          "grading/grader_verdict",
          "grading/grader_compiler",
          "grading/grader_qlf",
          "grading/grader_cases",
          "grading/grader_validator",
        ],
      ],
    ] as const) {
      const qlf = await readFile(new URL("../dist/" + entry + ".qlf", import.meta.url));
      const path = installQlf(module.FS, entry, qlf);
      assertQlfSources(
        module,
        path,
        files.map((name) => "/dp/lib/" + name + ".pl"),
      );
    }
    await assert.rejects(
      cookRuntime(runtime, initialize, "student_bridge", [
        { fileName: "lib/grading/student_bridge.pl", source: ":- module(broken, []).\nbroken(." },
      ]),
      /Could not compile student_bridge.qlf: .*Syntax error/is,
    );
  });

  void it("rejects the upstream binary and damaged build assets", async () => {
    const upstream = await readFile(new URL("swipl-web.wasm", loader));
    await verifySwiplEngine(wasm, data);
    await assert.rejects(verifySwiplEngine(upstream, data), /swipl-web\.wasm/);
    await assert.rejects(verifySwiplEngine(wasm.subarray(1), data), /swipl-web\.wasm/);
    await assert.rejects(verifySwiplEngine(wasm, data.subarray(1)), /swipl-web\.data/);
  });

  void it("links each instance to its own host-capped memory and filesystem", async () => {
    const first = await runtime.boot(initialize, bootOptions(32 * MiB));
    const second = await runtime.boot(initialize, bootOptions(64 * MiB));
    first.module.FS.writeFile("/local.pl", "first.");
    assert.equal(first.module.FS.analyzePath("/local.pl").exists, true);
    assert.equal(second.module.FS.analyzePath("/local.pl").exists, false);

    for (const [memory, maxBytes] of [
      [first.memory, 32 * MiB],
      [second.memory, 64 * MiB],
    ] as const) {
      memory.grow((maxBytes - memory.buffer.byteLength) / page);
      assert.equal(memory.buffer.byteLength, maxBytes);
      assert.throws(() => memory.grow(1), RangeError);
    }

    await assert.rejects(runtime.boot(initialize, bootOptions(32 * MiB + 1)), RangeError);
  });
});
