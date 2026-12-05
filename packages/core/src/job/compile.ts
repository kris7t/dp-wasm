/**
 * Compiling the submission in a fresh student VM.
 */
import type { CompileResult } from "@dp-wasm/protocol";

import { MAX_DIAGNOSTICS, MAX_TEXT } from "../bounds.ts";
import { Deadline, EXPIRED, truncate, within } from "../deadline.ts";
import { HostLostError } from "../vm.ts";
import type { Leases } from "./leases.ts";
import type { JobSpec } from "./spec.ts";
import { describeFailure, stopVm, studentOutput } from "./vm-results.ts";

export type Compiled =
  { ok: true; result: CompileResult; artifact: Uint8Array } | { ok: false; result: CompileResult };

export async function compile(
  leases: Leases,
  spec: JobSpec,
  jobDeadline: Deadline,
): Promise<Compiled> {
  const { limits } = spec;
  const vm = await leases.lease({
    role: "student",
    memoryBytes: limits.memoryBytes,
    outputBytes: limits.outputBytes,
    payloadBytes: limits.payloadBytes,
  });
  const deadline = new Deadline(Math.min(limits.compileTimeoutMs, jobDeadline.remaining()));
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

  const output = studentOutput(exit?.output, limits.outputBytes);
  const failed = (diagnostics: string[]): Compiled => ({
    ok: false,
    result: { ok: false, diagnostics, ...output },
  });
  if (outcome === EXPIRED) {
    return failed([`Compilation timed out after ${String(limits.compileTimeoutMs)} ms.`]);
  }
  if (!outcome.ok && outcome.failure.kind === "host_lost") {
    throw new HostLostError(outcome.failure.detail ?? "the host process exited");
  }
  if (!outcome.ok) return failed([`Compilation failed: ${describeFailure(outcome.failure)}.`]);
  if (exit?.reason === "output_limit")
    return failed(["Compilation failed: output limit exceeded."]);

  const compiled = outcome.value;
  const diagnostics = compiled.diagnostics
    .slice(0, MAX_DIAGNOSTICS)
    .map((d) => truncate(d, MAX_TEXT));
  if (!compiled.ok) return failed(diagnostics);
  if (compiled.artifact.byteLength > limits.payloadBytes) {
    return failed([`The compiled submission exceeds ${String(limits.payloadBytes)} bytes.`]);
  }
  return {
    ok: true,
    result: { ok: true, diagnostics, ...output },
    artifact: compiled.artifact,
  };
}
