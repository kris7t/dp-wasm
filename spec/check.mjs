// Checks the Quint models (see docs/formal-verification.md):
// - type checks them, and runs their scenario tests (`*_test.qnt`);
// - samples each simulated instance (`*_sim.json`) as its plan says, checking
//   its invariants on every trace;
// - checks that the sample takes every action of `step`, and reaches every
//   value its state's types allow but those the instance lists as
//   `unreachable` (see `mbt.mjs`), so that a change to the model or to the
//   weights that stops reaching something fails, and that it reaches none of
//   those;
// - checks that the simulation reaches each witness (a state an invariant
//   rules out), so that the invariants don't pass for want of reaching
//   anything.
//
// Option --estimate: also samples ten times as much, half uniform, and
// reports which features (see `mbt.mjs`) the plan misses of what that
// reaches: whether the weights need tuning. Option --bail: stops at the first
// check that fails (for `mutants.mjs`).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  coverage,
  generate,
  readConfig,
  readPlanTraces,
  readTraces,
  sample,
  samplePlan,
  spec,
} from "./mbt.mjs";

const quint = join(spec, "..", "node_modules", ".bin", "quint");
const estimate = process.argv.includes("--estimate");
const bail = process.argv.includes("--bail");
const SEED = 1;

let failed = false;
/** The work directory, removed also when stopping at the first failure. */
let work;

function report(ok, what, output = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) {
    failed = true;
    if (output !== "") console.log(output);
    if (bail) {
      if (work !== undefined) rmSync(work, { recursive: true, force: true });
      process.exit(1);
    }
  }
}

function run(args) {
  const result = spawnSync(quint, args, { cwd: spec, encoding: "utf8" });
  if (result.error !== undefined) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}

const files = readdirSync(spec).filter((name) => name.endsWith(".qnt"));
for (const file of files) {
  const result = run(["typecheck", file]);
  report(result.status === 0, `${file}: typecheck`, result.output);
}
for (const file of files.filter((name) => name.endsWith("_test.qnt"))) {
  const result = run(["test", file]);
  report(result.status === 0, `${file}: tests`, result.output);
}

work = mkdtempSync(join(tmpdir(), "dp-wasm-spec-"));
try {
  for (const name of readdirSync(spec).filter((n) => n.endsWith("_sim.json"))) {
    const config = readConfig(name.replace(/\.json$/, ""));
    const out = join(work, config.name);
    const sampled = samplePlan(config, { seed: SEED, out, invariant: "allInvariants" });
    report(sampled.ok, `${config.name}: allInvariants on the sampling plan`, sampled.output);
    if (!sampled.ok) continue;

    const covered = coverage(readPlanTraces(out));
    const { actions, values } = generate(config);
    const unreachable = new Set(config.unreachable);
    const required = [...actions.map((action) => `A ${action}`), ...values].filter(
      (feature) => !unreachable.has(feature),
    );
    const missed = required.filter((feature) => !covered.has(feature));
    report(
      missed.length === 0,
      `${config.name}: takes every action, and reaches every value its types allow ` +
        `(${String(required.length - missed.length)} of ${String(required.length)})`,
      `not reached (if they can't be, list them as unreachable in ${config.name}.json):\n` +
        missed.map((f) => `  ${f}`).join("\n"),
    );
    const stale = [...unreachable].filter(
      (feature) => covered.has(feature) || !values.has(feature),
    );
    report(
      stale.length === 0,
      `${config.name}: lists as unreachable only values it doesn't reach`,
      `reached, or not a value of the state:\n${stale.map((f) => `  ${f}`).join("\n")}`,
    );

    for (const witness of config.witnesses) {
      const result = sample(config, {
        seed: SEED,
        traces: config.plan.samples[0].traces,
        maxSteps: config.plan.maxSteps,
        invariant: witness,
      });
      report(
        !result.ok && result.output.includes("[violation]"),
        `${config.name}: reaches ${witness}`,
        result.output,
      );
    }

    if (estimate) {
      const all = new Set(covered);
      for (const step of ["simStep", "step"]) {
        for (let batch = 0; batch < 5; batch++) {
          const dir = join(work, `${config.name}-estimate-${step}-${String(batch)}`);
          const result = sample(config, {
            seed: 1000 + batch,
            traces: 2000,
            maxSteps: config.plan.maxSteps,
            out: dir,
            step,
          });
          if (!result.ok) throw new Error(result.output);
          for (const feature of coverage(readTraces(dir))) all.add(feature);
          rmSync(dir, { recursive: true });
        }
      }
      const missed = [...all].filter((feature) => !covered.has(feature));
      console.log(
        `     ${config.name}: the plan covers ${String(covered.size)} of the ${String(all.size)} features ` +
          `that 20000 more traces reach; it misses:`,
      );
      for (const feature of missed) console.log(`       ${feature}`);
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

process.exitCode = failed ? 1 : 0;
