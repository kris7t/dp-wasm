/**
 * What the page and the runner's frame say to each other.
 *
 * The frame tells its parent it is ready with a window message; the parent
 * answers with a `MessagePort`, over which the two speak `RpcPeer`. Window
 * messages to the frame can't name its origin (it is opaque), so each side
 * checks where a message comes from instead.
 */
import { CompiledGraderData, JobSpec, LanguageRequest } from "@dp-wasm/core";
import * as z from "zod";

import { BootstrapUrls } from "./bootstrap.ts";
import { SANDBOX_FAILED } from "./sandbox.ts";

export const FRAME_READY = "dp-wasm:frame-ready";
export const CONNECT = "dp-wasm:connect";

export const FrameReady = z.strictObject({ type: z.literal(FRAME_READY) });
/** With the bootstrap URL patterns of the host frames, if any (see `bootstrap.ts`). */
export const Connect = z.strictObject({
  type: z.literal(CONNECT),
  bootstrap: BootstrapUrls.omit({ workbench: true }).optional(),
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

/**
 * Opens the editor in the workbench's frame, which the page then shows. The
 * frame can't store anything, so it sends the page each change of the text.
 */
export const OPEN_EDITOR = "open-editor";
export const OpenEditorParams = z.strictObject({ runtime: z.string(), source: z.string() });
/** Replies with the editor's text as it is now. */
export const EDITOR_SOURCE = "editor-source";
/** The event with the editor's text, once it has changed. */
export const EDITOR_CHANGED = "editor-changed";
/** The editor's text, as the page takes it: it only stores and grades it. */
export const EditorSource = z.string().max(4 * 1024 * 1024);

/** A job with graders compiled ahead, from a grading package. */
export const GradeParams = JobSpec(CompiledGraderData);

/** Starts the host worker's language VM for the runtime named. */
export const LANGUAGE_START = "language-start";
/** Passes a request on to it; replies with its `LanguageVm.request`'s outcome. */
export const LANGUAGE_REQUEST = "language";
export const LanguageParams = z.strictObject({
  request: LanguageRequest,
  timeoutMs: z.number().positive(),
});
