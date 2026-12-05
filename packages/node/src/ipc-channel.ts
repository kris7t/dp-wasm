import type { ChildProcess } from "node:child_process";

import type { Channel } from "@dp-wasm/core";

/** The parent's end of a child process's IPC channel (advanced serialization). */
export function childProcessChannel(child: ChildProcess): Channel {
  return {
    send: (message) => {
      if (!child.connected) throw new Error("child process is disconnected");
      child.send(message as never);
    },
    onMessage: (handler) => child.on("message", handler),
    onClose: (handler) => {
      child.once("exit", handler);
      child.once("disconnect", handler);
    },
    close: () => {
      child.kill("SIGKILL");
      if (child.connected) child.disconnect();
    },
  };
}

/** A child process's end of its IPC channel to the parent. */
export function parentProcessChannel(): Channel {
  const send = process.send?.bind(process);
  if (send === undefined) throw new Error("not started with an IPC channel");
  return {
    send: (message) => {
      send(message);
    },
    onMessage: (handler) => process.on("message", handler),
    onClose: (handler) => process.once("disconnect", handler),
    close: () => {
      process.disconnect();
    },
  };
}
