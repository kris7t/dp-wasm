/**
 * Seeds each bug of `mutants.json` into the code, one at a time, and checks
 * that the replay fails with it: that the replay, and the observation layer
 * it reads the code through, still catch what they should. A mutant whose
 * text isn't found must be ported to the code as it is now. Each source file
 * is restored afterwards, also when interrupted.
 *
 *     node packages/core/test/replay/mutants.ts [name...]
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface Mutant {
  name: string;
  file: string;
  old: string;
  new: string;
}

const root = join(import.meta.dirname, "..", "..", "..", "..");
const all = JSON.parse(readFileSync(join(import.meta.dirname, "mutants.json"), "utf8")) as Mutant[];
const only = process.argv.slice(2);
const mutants = only.length === 0 ? all : all.filter((m) => only.includes(m.name));

let restore: (() => void) | undefined;
process.on("SIGINT", () => {
  restore?.();
  process.exit(130);
});

let survived = 0;
for (const mutant of mutants) {
  const file = join(root, mutant.file);
  const original = readFileSync(file, "utf8");
  const found = original.split(mutant.old).length - 1;
  if (found !== 1) {
    console.log(`${mutant.name}: its text is found ${String(found)} times in ${mutant.file}`);
    survived++;
    continue;
  }
  restore = () => {
    writeFileSync(file, original);
  };
  try {
    writeFileSync(file, original.replace(mutant.old, mutant.new));
    const run = spawnSync(
      process.execPath,
      ["--conditions=source", "--test", "packages/core/test/replay/leases.test.ts"],
      { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 },
    );
    const failed = /^ℹ fail (\d+)$/m.exec(run.stdout)?.[1] ?? "?";
    const caught = run.status !== 0 && failed !== "0";
    console.log(`${mutant.name}: ${caught ? `caught (${failed} traces fail)` : "SURVIVED"}`);
    if (!caught) survived++;
  } finally {
    restore();
    restore = undefined;
  }
}
if (survived > 0) {
  console.log(`${String(survived)} of ${String(mutants.length)} mutants not caught`);
  process.exitCode = 1;
}
