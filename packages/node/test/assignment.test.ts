import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { jobSpec, loadAssignment } from "../src/assignment.ts";

void describe("loadAssignment", () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "dp-wasm-assignment-"));
    await writeFile(
      join(dir, "assignment.json"),
      JSON.stringify({
        runtime: "popcorn",
        submission: { fileName: "solution.exs" },
        graders: [
          { name: "public", file: "public.exs", visibility: "public" },
          { name: "hidden", file: "hidden.exs", visibility: "hidden", minScore: "40%" },
        ],
      }),
    );
    await writeFile(join(dir, "public.exs"), "# public");
    await writeFile(join(dir, "hidden.exs"), "# hidden");
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  void it("gives each selected grader its source and minimum score", async () => {
    const assignment = await loadAssignment(dir, { graders: ["hidden", "public"] });
    const { graders } = jobSpec(assignment, "s.exs", "");
    assert.deepEqual(
      graders.map((g) => [g.name, g.source, g.minScore]),
      [
        ["hidden", "# hidden", { kind: "percent", percent: 40 }],
        ["public", "# public", undefined],
      ],
    );
  });
});
