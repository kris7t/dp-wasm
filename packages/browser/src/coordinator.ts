/**
 * The coordinator, in a worker of the sandbox frame (see `sandbox.ts`): it
 * runs jobs and the editor's language VMs, each in host workers it starts
 * (see `host-workers.ts`), for the page (see `runner.ts`). It runs none of
 * the student's code, and off the page's thread, what that code makes it do
 * can't hold the page up.
 */
import {
  compiledGrader,
  maxMessageBytes,
  messagePortChannel,
  RpcPeer,
  runJob,
} from "@dp-wasm/core";
import type { Isolation, IsolationMode } from "@dp-wasm/model";

import { HostWorkers } from "./host-workers.ts";
import { LanguageHost } from "./language-host.ts";
import {
  GRADE,
  GradeParams,
  LANGUAGE,
  LANGUAGE_CHECKS,
  LANGUAGE_STOP,
  LanguageChecksParams,
  LanguageParams,
  LanguageStopParams,
} from "./protocol.ts";

/**
 * The isolation a job gets: all workers of the frame share a process, so
 * the browser runs `process` as `vm`, and the result says so.
 */
function browserIsolation({ student, grader }: Isolation): Isolation {
  const mode = (wanted: IsolationMode) => (wanted === "process" ? "vm" : wanted);
  return { student: mode(student), grader: mode(grader) };
}

/** Serves the page, which is trusted, over the port the frame passes on. */
export function serveCoordinator(): void {
  addEventListener(
    "message",
    (event: MessageEvent<unknown>) => {
      if (!(event.data instanceof MessagePort)) throw new Error("expected the page's port");
      const peer = new RpcPeer(messagePortChannel(event.data), { maxIncomingRequests: Infinity });
      peer.handle("ping", () => "pong");
      peer.handle(GRADE, async (params) => {
        const job = GradeParams.parse(params);
        const { graderArtifactBytes } = job.limits;
        const graders = job.graders.map((grader) => compiledGrader(grader, graderArtifactBytes));
        // Host workers for the job, which may send what its limits allow.
        const provider = new HostWorkers({ maxMessageBytes: maxMessageBytes(job.limits) });
        const isolation = browserIsolation(job.isolation);
        return await runJob(provider, { ...job, graders, isolation });
      });

      const languages = new Map<string, LanguageHost>();
      peer.handle(LANGUAGE, (params) => {
        const { runtime, request } = LanguageParams.parse(params);
        let host = languages.get(runtime);
        if (host === undefined) {
          host = new LanguageHost(runtime);
          languages.set(runtime, host);
        }
        return host.request(request);
      });
      peer.handle(LANGUAGE_CHECKS, (params) => {
        const { runtime, ...action } = LanguageChecksParams.parse(params);
        languages.get(runtime)?.checks(action);
        return null;
      });
      peer.handle(LANGUAGE_STOP, (params) => {
        const { runtime } = LanguageStopParams.parse(params);
        languages.get(runtime)?.stop();
        languages.delete(runtime);
        return null;
      });
    },
    { once: true },
  );
}
