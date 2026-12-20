/**
 * The coordinator's side: runs in a sandbox frame (see `sandbox.ts`), whose
 * origin is opaque, so that what escapes a VM into JavaScript has none of
 * the page's: its cookies, storage, or same-origin access to its server; nor
 * may it make any request. The VMs run in host frames inside it (see
 * `host.ts`), with opaque origins of their own.
 */
import { compiledGrader, messagePortChannel, RpcPeer, runJob } from "@dp-wasm/core";

import { HostFrames } from "./host-frames.ts";
import { Connect, FRAME_READY, GRADE, GradeParams } from "./protocol.ts";
import { sandbox } from "./sandbox.ts";

/**
 * Serves the parent page: tells it the frame is ready, and grades the jobs
 * it sends over the port it answers with, one at a time.
 */
export function serveFrame(): void {
  const provider = new HostFrames({
    files: sandbox().files,
    log: (message) => {
      console.warn(message);
    },
  });

  const onMessage = (event: MessageEvent) => {
    if (event.source !== window.parent || !Connect.safeParse(event.data).success) return;
    const [port] = event.ports;
    if (port === undefined) return;
    removeEventListener("message", onMessage);
    // The page is trusted; it sends one job at a time.
    const peer = new RpcPeer(messagePortChannel(port), { maxIncomingRequests: 1 });
    peer.handle(GRADE, (params) => {
      const job = GradeParams.parse(params);
      const { graderArtifactBytes } = job.limits;
      const graders = job.graders.map((grader) => compiledGrader(grader, graderArtifactBytes));
      return runJob(provider, { ...job, graders });
    });
  };
  addEventListener("message", onMessage);
  window.parent.postMessage({ type: FRAME_READY }, "*");
}
