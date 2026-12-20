/**
 * What the page and the runner's frame say to each other.
 *
 * The frame tells its parent it is ready with a window message; the parent
 * answers with a `MessagePort`, over which the two speak `RpcPeer`. Window
 * messages to the frame can't name its origin (it is opaque), so each side
 * checks where a message comes from instead.
 */
import { CompiledGraderData, JobSpec } from "@dp-wasm/core";
import * as z from "zod";

import { BootstrapUrls } from "./bootstrap.ts";
import { SANDBOX_FAILED } from "./sandbox.ts";

export const FRAME_READY = "dp-wasm:frame-ready";
export const CONNECT = "dp-wasm:connect";

export const FrameReady = z.strictObject({ type: z.literal(FRAME_READY) });
/** With the bootstrap URL patterns of the host frames, if any (see `bootstrap.ts`). */
export const Connect = z.strictObject({
  type: z.literal(CONNECT),
  bootstrap: BootstrapUrls.omit({ coordinator: true }).optional(),
});

/**
 * The same handshake between the coordinator's frame and a host frame (see
 * `host.ts`), whose page may also report that its worker failed.
 */
export const HOST_READY = "dp-wasm:host-ready";
export const HOST_CONNECT = "dp-wasm:host-connect";
export const HOST_FAILED = "dp-wasm:host-failed";

export const HostReady = z.strictObject({ type: z.literal(HOST_READY) });
export const HostConnect = z.strictObject({ type: z.literal(HOST_CONNECT) });
export const HostFailed = z.strictObject({ type: z.literal(HOST_FAILED), detail: z.string() });

/** A sandbox frame's entry module failed to load (see `sandbox.ts`). */
export const SandboxFailed = z.strictObject({
  type: z.literal(SANDBOX_FAILED),
  detail: z.string(),
});

/** The RPC method that grades one job; its result is a `JobResult`. */
export const GRADE = "grade";

/** A job with graders compiled ahead, from a grading package. */
export const GradeParams = JobSpec(CompiledGraderData);
