/**
 * The workbench: the coordinator and, once the page opens it, the editor.
 * Neither runs any of the student's code. Runs in a sandbox frame (see `sandbox.ts`), whose
 * origin is opaque, so that what escapes a VM into JavaScript has none of
 * the page's: its cookies, storage, or same-origin access to its server; nor
 * may it make any request. The VMs run in host frames inside it (see
 * `host.ts`), with opaque origins of their own, loaded from the bootstrap
 * URLs the page gives, if any.
 */
import {
  compiledGrader,
  maxMessageBytes,
  messagePortChannel,
  RpcPeer,
  runJob,
} from "@dp-wasm/core";

import type { Editor, MountEditor } from "./editor.ts";
import { ENTRIES } from "./files.ts";
import { HostFrames } from "./host-frames.ts";
import { LanguageHost } from "./language-host.ts";
import {
  Connect,
  EDITOR_CHANGED,
  EDITOR_SOURCE,
  FRAME_READY,
  GRADE,
  GradeParams,
  OPEN_EDITOR,
  OpenEditorParams,
} from "./protocol.ts";
import { sandbox, sandboxUrl } from "./sandbox.ts";

/**
 * Serves the parent page: tells it the frame is ready, and grades the jobs
 * it sends over the port it answers with, one at a time. Opens the editor if
 * the page asks for it.
 */
export function serveFrame(): void {
  const onMessage = (event: MessageEvent) => {
    if (event.source !== window.parent) return;
    const connect = Connect.safeParse(event.data);
    const [port] = event.ports;
    if (!connect.success || port === undefined) return;
    removeEventListener("message", onMessage);
    // The page is trusted; it sends one job at a time, besides the editor's requests.
    const peer = new RpcPeer(messagePortChannel(port), { maxIncomingRequests: Infinity });
    let editor: Editor | undefined;
    peer.handle(OPEN_EDITOR, async (params) => {
      if (editor !== undefined) throw new Error("the editor is open already");
      const { runtime, source } = OpenEditorParams.parse(params);
      // Loaded only now: a page that only grades doesn't need it.
      const { mountEditor } = (await sandbox().import(sandboxUrl(ENTRIES.editor))) as {
        mountEditor: MountEditor;
      };
      const language = new LanguageHost({
        runtime,
        files: sandbox().files,
        bootstrap: connect.data.bootstrap?.language,
      });
      editor = mountEditor(document.body, {
        runtime,
        source,
        language,
        onChange: (changed) => {
          peer.emit(EDITOR_CHANGED, changed);
        },
      });
      return null;
    });
    peer.handle(EDITOR_SOURCE, () => {
      if (editor === undefined) throw new Error("the editor isn't open");
      return editor.source();
    });
    peer.handle(GRADE, async (params) => {
      const job = GradeParams.parse(params);
      const { graderArtifactBytes } = job.limits;
      const graders = job.graders.map((grader) => compiledGrader(grader, graderArtifactBytes));
      // Host frames for the job, which may send what its limits allow.
      const provider = new HostFrames({
        files: sandbox().files,
        bootstrap: connect.data.bootstrap ?? {},
        maxMessageBytes: maxMessageBytes(job.limits),
        log: (message) => {
          console.warn(message);
        },
      });
      try {
        return await runJob(provider, { ...job, graders });
      } finally {
        await provider.close();
      }
    });
  };
  addEventListener("message", onMessage);
  window.parent.postMessage({ type: FRAME_READY }, "*");
}
