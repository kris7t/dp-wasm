/**
 * What the page and a host frame (see `host.ts`) say to each other, besides
 * the VM provider's protocol.
 *
 * The frame tells its parent it is ready with a window message, or that its
 * worker failed; the parent answers with a `MessagePort`, over which the
 * page and the host worker speak `RpcPeer`. Window messages to the frame
 * can't name its origin (it is opaque), so each side checks where a message
 * comes from instead.
 */
import { LanguageRequest } from "@dp-wasm/core";
import * as z from "zod";

import { SANDBOX_FAILED } from "./sandbox.ts";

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

/** Starts the host worker's language VM for the runtime named. */
export const LANGUAGE_START = "language-start";
/** Passes a request on to it; replies with its `LanguageVm.request`'s outcome. */
export const LANGUAGE_REQUEST = "language";
export const LanguageParams = z.strictObject({
  request: LanguageRequest,
  timeoutMs: z.number().positive(),
});
