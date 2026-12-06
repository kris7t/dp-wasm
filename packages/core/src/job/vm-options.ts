/**
 * The VMs a job needs, by role.
 */
import type { Limits } from "@dp-wasm/protocol";

import { MAX_LOG } from "../bounds.ts";
import type { VmOptions, VmRole } from "../vm.ts";

/**
 * Options of a job's VMs: student VMs (compilation and tests) under the
 * assignment's limits; grader VMs with their own memory and artifact limits,
 * and output kept as the grader log.
 */
export function vmOptions(role: VmRole, limits: Limits): VmOptions {
  return role === "student"
    ? {
        role,
        memoryBytes: limits.memoryBytes,
        outputBytes: limits.outputBytes,
        payloadBytes: limits.payloadBytes,
        artifactBytes: limits.payloadBytes,
      }
    : {
        role,
        memoryBytes: limits.graderMemoryBytes,
        outputBytes: MAX_LOG,
        payloadBytes: limits.payloadBytes,
        artifactBytes: limits.graderArtifactBytes,
      };
}
