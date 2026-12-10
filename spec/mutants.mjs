// Seeds each bug of mutants.json into the models, one at a time, and checks
// that `check.mjs` fails with it: that the models' tests, invariants and
// coverage still catch what they should. A mutant whose text isn't found
// must be ported to the model as it is now. Each file is restored
// afterwards, also when interrupted.
//
//     node spec/mutants.mjs [name...]
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const all = JSON.parse(readFileSync(join(import.meta.dirname, "mutants.json"), "utf8"));
const only = process.argv.slice(2);
const mutants = only.length === 0 ? all : all.filter((m) => only.includes(m.name));

let restore;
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
  restore = () => writeFileSync(file, original);
  try {
    writeFileSync(file, original.replace(mutant.old, mutant.new));
    const run = spawnSync(process.execPath, [join(root, "spec", "check.mjs"), "--bail"], {
      encoding: "utf8",
      maxBuffer: 1 << 28,
    });
    const failure = run.stdout.split("\n").find((line) => line.startsWith("FAIL"));
    console.log(
      `${mutant.name}: ${failure === undefined ? "SURVIVED" : `caught (${failure.slice(5)})`}`,
    );
    if (failure === undefined) survived++;
  } finally {
    restore();
    restore = undefined;
  }
}
if (survived > 0) {
  console.log(`${String(survived)} of ${String(mutants.length)} mutants not caught`);
  process.exitCode = 1;
}
