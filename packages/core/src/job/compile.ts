/**
 * Compiling the submission in a fresh student VM.
 */
import type { CompileDiagnostic, CompileResult } from "@dp-wasm/model";

import { MAX_DIAGNOSTICS, MAX_TEXT } from "../bounds.ts";
import { Deadline, EXPIRED, truncate, within } from "../deadline.ts";
import { type Artifact, HOST_EXITED, HostLostError } from "../vm.ts";
import type { Leases } from "./leases.ts";
import type { JobSpec } from "./spec.ts";
import { vmOptions } from "./vm-options.ts";
import { describeFailure, stopVm, studentOutput } from "./vm-results.ts";

export type Compiled =
  { ok: true; result: CompileResult; artifact: Artifact } | { ok: false; result: CompileResult };

export async function compile(
  leases: Leases,
  spec: JobSpec,
  jobDeadline: Deadline,
): Promise<Compiled> {
  const { limits } = spec;
  const vm = await leases.lease(vmOptions("student", limits)).vm;
  const deadline = new Deadline(
    Math.min(limits.compileTimeoutMs, jobDeadline.remaining()),
    undefined,
    jobDeadline.clock,
  );
  let outcome;
  let exit;
  try {
    outcome = await within(
      vm.compile(spec.source, spec.fileName, deadline.remaining()),
      deadline,
      jobDeadline,
    );
  } finally {
    deadline.cancel();
    exit = await stopVm(vm);
  }

  const output = studentOutput(exit.output, limits.outputBytes);
  const failed = (diagnostics: CompileDiagnostic[]): Compiled => ({
    ok: false,
    result: { ok: false, diagnostics, ...output },
  });
  const refused = (message: string) => failed([{ severity: "error", message }]);
  if (outcome === EXPIRED) {
    return refused(`Compilation timed out after ${String(limits.compileTimeoutMs)} ms.`);
  }
  if (!outcome.ok && outcome.failure.kind === "host_lost") {
    throw new HostLostError({ student: outcome.failure.detail ?? HOST_EXITED });
  }
  if (!outcome.ok) return refused(`Compilation failed: ${describeFailure(outcome.failure)}.`);
  if (exit.reason === "output_limit") return refused("Compilation failed: output limit exceeded.");

  const compiled = outcome.value;
  const diagnostics = compiled.diagnostics
    .slice(0, MAX_DIAGNOSTICS)
    .map((d) => ({ ...d, message: truncate(d.message, MAX_TEXT) }));
  if (!compiled.ok) return failed(diagnostics);
  if (compiled.artifact.byteLength > limits.payloadBytes) {
    return refused(`The compiled submission exceeds ${String(limits.payloadBytes)} bytes.`);
  }
  return {
    ok: true,
    result: { ok: true, diagnostics, ...output },
    artifact: compiled.artifact,
  };
}
