/**
 * What the page, the coordinator and the host workers say to each other over
 * `RpcPeer`s, besides the VM provider's protocol. Each serves `ping` too
 * (see `heartbeat.ts`).
 */
import {
  CompiledGraderData,
  Completions,
  Diagnostics,
  FormattedSource,
  Hover,
  JobSpec,
  LanguageRequest,
  SignatureHelp,
} from "@dp-wasm/core";
import * as z from "zod";

// The page asks the coordinator:

/** Grades one job, with graders compiled ahead; replies with its `JobResult`. */
export const GRADE = "grade";
export const GradeParams = JobSpec(CompiledGraderData);

/** Asks a runtime's language VM, started if it isn't running; replies as `LanguageReplies` says. */
export const LANGUAGE = "language";
export const LanguageParams = z.strictObject({ runtime: z.string(), request: LanguageRequest });
/** Stops a runtime's language VM, until it is asked again. */
export const LANGUAGE_STOP = "language-stop";
/** Calls the `LanguageVm`'s methods of these names, if it has them. */
export const LANGUAGE_CHECKS = "language-checks";
const CheckAction = z.strictObject({
  action: z.enum(["keepCheck", "cancelChecks"]),
  epoch: z.int().nonnegative(),
});
export type CheckAction = z.infer<typeof CheckAction>;
export const LanguageChecksParams = CheckAction.extend({ runtime: z.string() });
export const LanguageStopParams = z.strictObject({ runtime: z.string() });

/**
 * The replies to each kind of request. One that failed has the reply that
 * tells nothing: no completions, or `null`.
 */
export const LanguageReplies = {
  complete: Completions,
  hover: Hover,
  signature: SignatureHelp,
  format: FormattedSource.nullable(),
  check: Diagnostics.nullable(),
} as const;

// The coordinator asks a host worker, besides VMs:

/** Starts the host worker's language VM, for the runtime named. */
export const HOST_LANGUAGE_START = "language-start";
/** Passes a request on to it; replies with its `LanguageVm.request`'s outcome. */
export const HOST_LANGUAGE = "language";
/** As `LANGUAGE_CHECKS`. */
export const HOST_LANGUAGE_CHECKS = "language-checks";
export const HostLanguageChecksParams = CheckAction;
export const HostLanguageParams = z.strictObject({
  request: LanguageRequest,
  timeoutMs: z.number().positive(),
});
