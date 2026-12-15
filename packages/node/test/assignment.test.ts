import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { jobSpec, loadAssignment } from "../src/assignment.ts";

void describe("loadAssignment", () => {
  let root: string;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "dp-wasm-assignment-"));
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  let n = 0;
  /** An assignment directory with `manifest`, merged into a minimal one, and its graders. */
  const assignment = async (manifest: Record<string, unknown> = {}): Promise<string> => {
    const dir = join(root, String(n++));
    await mkdir(dir);
    await writeFile(
      join(dir, "assignment.json"),
      JSON.stringify({
        runtime: "popcorn",
        submission: { fileName: "solution.exs" },
        graders: [
          { name: "public", file: "public.exs", visibility: "public" },
          { name: "hidden", file: "hidden.exs", visibility: "hidden", minScore: "40%" },
        ],
        ...manifest,
      }),
    );
    await writeFile(join(dir, "public.exs"), "# public");
    await writeFile(join(dir, "hidden.exs"), "# hidden");
    return dir;
  };

  void it("gives each selected grader its source and minimum score", async () => {
    const loaded = await loadAssignment(await assignment(), { graders: ["hidden", "public"] });
    const { graders } = jobSpec(loaded, "s.exs", "");
    assert.deepEqual(
      graders.map((g) => [g.name, g.source, g.minScore]),
      [
        ["hidden", "# hidden", { kind: "percent", percent: 40 }],
        ["public", "# public", undefined],
      ],
    );
  });

  void it("passes on the manifest's limits and isolation read-only", async () => {
    const spec = jobSpec(await loadAssignment(await assignment()), "s.exs", "");
    assert.throws(() => {
      // @ts-expect-error The limits are read-only.
      spec.limits.memoryBytes = 1;
    }, TypeError);
    assert.throws(() => {
      // @ts-expect-error The isolation is read-only.
      spec.isolation.student = "none";
    }, TypeError);
  });

  void it("refuses a file a grader would compile twice", async () => {
    const dir = await assignment({
      allGraders: { include: ["public.exs"] },
      graders: [{ name: "twice", file: "hidden.exs", include: ["./public.exs"] }],
    });
    await assert.rejects(loadAssignment(dir), {
      name: "ManifestError",
      message: /^grader twice: public\.exs is listed more than once/,
    });
  });

  void it("refuses a runtime host processes don't run", async () => {
    await assert.rejects(loadAssignment(await assignment({ runtime: "unsupported" })), {
      name: "ManifestError",
      message: "unknown runtime: unsupported (dp-wasm has: popcorn, swipl)",
    });
  });

  void it("refuses memory the runtime wouldn't enforce as configured", async () => {
    const takes = "popcorn takes 64 MiB to 2 GiB, in multiples of 1 MiB";
    for (const [limits, message] of [
      [{ memory: "32 MiB" }, `limits.memory: ${takes}, not 32 MiB`],
      [{ graderMemory: "3 GiB" }, `limits.graderMemory: ${takes}, not 3 GiB`],
      [{ memory: "100 MB" }, `limits.memory: ${takes}, not 100000000 bytes`],
      [
        { memory: "1 GB", graderMemory: 1 },
        `limits.memory: ${takes}, not 1000000000 bytes\n` +
          `limits.graderMemory: ${takes}, not 1 bytes`,
      ],
    ] as const) {
      await assert.rejects(loadAssignment(await assignment({ limits })), {
        name: "ManifestError",
        message,
      });
    }
  });

  void it("accepts the runtime's least and most memory", async () => {
    const loaded = await loadAssignment(
      await assignment({ limits: { memory: "64 MiB", graderMemory: "2 GiB" } }),
    );
    assert.equal(loaded.manifest.limits.memoryBytes, 64 * 1024 * 1024);
    assert.equal(loaded.manifest.limits.graderMemoryBytes, 2 * 1024 * 1024 * 1024);
  });
});
