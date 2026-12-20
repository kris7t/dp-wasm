/**
 * The sandboxes' runtime sealing workers: a host frame whose host worker
 * starts a VM's worker, which starts workers of its own through the host
 * worker until the VM is sealed. Each module is given as a file; the VM's
 * workers count in a shared buffer, by slot, while they run.
 */
import { afterEach, describe, expect, it } from "vitest";

import { sandboxUrl, startSandboxFrame } from "../../src/sandbox.ts";

/** What each worker checks is gone, in itself and in `navigator`. */
const PROBE = String.raw`
const probe = () => [
  ...["XMLHttpRequest", "WebSocket", "WebSocketStream", "WebTransport", "EventSource", "importScripts",
    "indexedDB", "caches", "BroadcastChannel", "SharedWorker", "OffscreenCanvas"].filter((name) => name in globalThis),
  ...["storage", "locks", "gpu", "ml"].filter((name) => name in navigator).map((name) => "navigator." + name),
  ...("createObjectURL" in URL ? ["URL.createObjectURL"] : []),
];
`;

const SOURCES: Record<string, string> = {
  // The host frame: relays between the page and its host worker.
  "sandbox/frame.js": String.raw`
    const worker = new Worker("https://dp-wasm.invalid/sandbox/host-worker.js", { type: "module" });
    worker.onmessage = (event) => parent.postMessage(event.data, "*");
    worker.onerror = (event) => parent.postMessage({ op: "host-failed", message: event.message }, "*");
    addEventListener("message", (event) => {
      if (event.source === parent) worker.postMessage(event.data);
    });
  `,
  // The host worker: starts, seals and terminates VMs' workers, by id.
  "sandbox/host-worker.js": String.raw`
    ${PROBE}
    const vms = new Map();
    const counters = new Map();
    onmessage = ({ data }) => {
      const { op, id } = data;
      switch (op) {
        case "probe":
          postMessage({ op, apis: probe(), worker: String(Worker) });
          return;
        case "start": {
          const vm = new Worker(new URL(data.url, "https://dp-wasm.invalid/"), { type: "module", name: "vm" });
          const counter = new SharedArrayBuffer(16);
          vms.set(id, vm);
          counters.set(id, counter);
          vm.onmessage = (event) => postMessage({ ...event.data, id });
          vm.onerror = (event) => postMessage({ op: "vm-failed", id, message: event.message });
          vm.postMessage({ op: "init", counter });
          return;
        }
        case "post":
          vms.get(id).postMessage(data.message);
          return;
        case "seal":
          globalThis.__dpWasmSandbox.seal(vms.get(id));
          postMessage({ op, id });
          return;
        case "terminate":
          vms.get(id).terminate();
          postMessage({ op, id });
          return;
        case "counts":
          postMessage({ op, id, counts: [...new Int32Array(counters.get(id))] });
          return;
      }
    };
    // The frame listens for the page's messages by now.
    postMessage({ op: "host-ready" });
  `,
  // A VM's worker: counts in slot 3, and starts workers that count.
  "vm/vm.js": String.raw`
    ${PROBE}
    let counter;
    const children = [];
    onmessage = async ({ data }) => {
      switch (data.op) {
        case "init": {
          counter = data.counter;
          setInterval(() => Atomics.add(new Int32Array(counter), 3, 1), 5);
          const fetched = await (await fetch(new URL("data.txt", import.meta.url))).text();
          postMessage({ op: "ready", apis: probe(), worker: String(Worker), fetched });
          return;
        }
        case "spawn": {
          const child = new Worker(new URL(data.url, import.meta.url), { type: "module", name: "child" });
          // Before the child listens: it gets it once it does.
          child.postMessage({ op: "init", counter, slot: 0, depth: data.depth });
          child.onmessage = (event) => postMessage({ ...event.data, op: "child" });
          child.addEventListener("error", (event) => postMessage({ op: "child-failed", message: event.message }));
          children.push(child);
          return;
        }
        case "children":
          for (const child of children) child.postMessage(data.message);
          return;
        case "terminate-children":
          for (const child of children.splice(0)) child.terminate();
          postMessage({ op: "children-terminated" });
          return;
      }
    };
  `,
  // A worker a VM's worker started: counts in its slot, and starts one in
  // the next slot for each depth below it.
  "vm/child.js": String.raw`
    ${PROBE}
    const children = [];
    addEventListener("message", ({ data }) => {
      if (data.op === "init") {
        setInterval(() => Atomics.add(new Int32Array(data.counter), data.slot, 1), 5);
        if (data.depth > 0) {
          const child = new Worker(import.meta.url, { type: "module", name: "grandchild" });
          child.onmessage = (event) => postMessage(event.data);
          child.postMessage({ ...data, slot: data.slot + 1, depth: data.depth - 1 });
          children.push(child);
        }
        postMessage({ op: "ready", name, slot: data.slot, apis: probe(), shared: data.counter instanceof SharedArrayBuffer });
      } else if (data.op === "throw") {
        setTimeout(() => {
          throw new Error("the child failed");
        });
      }
    });
  `,
  "vm/data.txt": "the VM's data",
};

interface Message {
  op: string;
  id?: number;
  [key: string]: unknown;
}

/** A host frame, and the messages its host worker posted. */
class HostFrame {
  readonly #frame: HTMLIFrameElement;
  readonly #messages: Message[] = [];
  readonly #waiting = new Set<() => void>();
  readonly #onMessage = (event: MessageEvent) => {
    if (event.source !== this.#frame.contentWindow) return;
    this.#messages.push(event.data as Message);
    for (const wake of this.#waiting) wake();
  };

  private constructor(frame: HTMLIFrameElement) {
    this.#frame = frame;
    addEventListener("message", this.#onMessage);
  }

  static async start(): Promise<HostFrame> {
    const files = new Map(
      Object.entries(SOURCES).map(([path, source]) => [
        sandboxUrl(path),
        new Blob([source], { type: "text/javascript" }),
      ]),
    );
    const frame = await startSandboxFrame(files, sandboxUrl("sandbox/frame.js"), document.body, {
      onFailed: (detail) => {
        throw new Error(detail);
      },
    });
    const host = new HostFrame(frame);
    await host.next((message) => message.op === "host-ready");
    return host;
  }

  send(message: Message): void {
    this.#frame.contentWindow?.postMessage(message, "*");
  }

  /** The first message since the last one taken that `matches`, taking it. */
  async next(matches: (message: Message) => boolean, timeoutMs = 10_000): Promise<Message> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.#messages.findIndex(matches);
      const [found] = index >= 0 ? this.#messages.splice(index, 1) : [];
      if (found !== undefined) return found;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`no such message among ${JSON.stringify(this.#messages)}`);
      }
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.#waiting.delete(wake);
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(wake, remaining);
        this.#waiting.add(wake);
      });
    }
  }

  /** Whether a message that `matches` came, without taking it. */
  saw(matches: (message: Message) => boolean): boolean {
    return this.#messages.some(matches);
  }

  async request(message: Message): Promise<Message> {
    this.send(message);
    return this.next((reply) => reply.op === message.op && reply.id === message.id);
  }

  /** Which of VM `id`'s workers' slots changed in a while. */
  async counting(id: number): Promise<boolean[]> {
    const before = (await this.request({ op: "counts", id }))["counts"] as number[];
    await new Promise((resolve) => setTimeout(resolve, 200));
    const after = (await this.request({ op: "counts", id }))["counts"] as number[];
    return after.map((count, slot) => count !== before[slot]);
  }

  /** Starts VM `id`'s worker, and waits until it is ready. */
  async startVm(id: number): Promise<Message> {
    this.send({ op: "start", id, url: "vm/vm.js" });
    return this.next((message) => message.op === "ready" && message.id === id);
  }

  /** Has VM `id`'s worker start a child that starts `depth` more, and waits until all are ready. */
  async spawn(id: number, depth: number): Promise<Message[]> {
    this.send({ op: "post", id, message: { op: "spawn", url: "child.js", depth } });
    const ready: Message[] = [];
    for (let slot = 0; slot <= depth; slot++) {
      ready.push(await this.next((m) => m.op === "child" && m.id === id && m["slot"] === slot));
    }
    return ready;
  }

  remove(): void {
    removeEventListener("message", this.#onMessage);
    this.#frame.remove();
  }
}

describe("sandbox workers", () => {
  let host: HostFrame | undefined;

  afterEach(() => {
    host?.remove();
    host = undefined;
  });

  it("have no network or storage APIs, and a VM's have no Worker of their own", async () => {
    host = await HostFrame.start();
    const hosted = await host.request({ op: "probe" });
    expect(hosted["apis"]).toEqual([]);
    expect(hosted["worker"]).toContain("extends NativeWorker");

    const vm = await host.startVm(0);
    expect(vm["apis"]).toEqual([]);
    expect(vm["worker"]).not.toContain("[native code]");
    expect(vm["worker"]).not.toContain("extends NativeWorker");
    expect(vm["fetched"]).toBe("the VM's data");

    const [child] = await host.spawn(0, 0);
    expect(child).toMatchObject({ apis: [], name: "child", shared: true });
  });

  it("start a VM's workers' workers from the host worker until the VM is sealed", async () => {
    host = await HostFrame.start();
    await host.startVm(0);
    const ready = await host.spawn(0, 1);
    expect(ready.map((message) => message["name"])).toEqual(["child", "grandchild"]);
    expect(await host.counting(0)).toEqual([true, true, false, true]);

    await host.request({ op: "seal", id: 0 });
    host.send({ op: "post", id: 0, message: { op: "spawn", url: "child.js", depth: 0 } });
    const failed = await host.next((message) => message.op === "vm-failed");
    expect(failed["message"]).toMatch(
      /asked for a worker \(.*\/vm\/child\.js\) after the VM booted/,
    );
    expect(await host.counting(0)).toEqual([false, false, false, false]);
    expect(host.saw((message) => message.op === "host-failed")).toBe(false);
  });

  it("stop with the VM's own", async () => {
    host = await HostFrame.start();
    await host.startVm(0);
    await host.startVm(1);
    await host.spawn(0, 1);
    await host.spawn(1, 0);
    await host.request({ op: "terminate", id: 0 });
    expect(await host.counting(0)).toEqual([false, false, false, false]);
    expect(await host.counting(1)).toEqual([true, false, false, true]);
  });

  it("stop with the worker that started them", async () => {
    host = await HostFrame.start();
    await host.startVm(0);
    await host.spawn(0, 1);
    host.send({ op: "post", id: 0, message: { op: "terminate-children" } });
    await host.next((message) => message.op === "children-terminated");
    expect(await host.counting(0)).toEqual([false, false, false, true]);
  });

  it("start only from the VM's directory", async () => {
    host = await HostFrame.start();
    await host.startVm(0);
    host.send({
      op: "post",
      id: 0,
      message: { op: "spawn", url: "../sandbox/frame.js", depth: 0 },
    });
    const failed = await host.next((message) => message.op === "vm-failed");
    expect(failed["message"]).toMatch(/isn't in its bundle \(.*\/sandbox\/frame\.js\)/);
    expect(await host.counting(0)).toEqual([false, false, false, false]);
  });

  it("report their errors to the worker that started them", async () => {
    host = await HostFrame.start();
    await host.startVm(0);
    await host.spawn(0, 0);
    host.send({ op: "post", id: 0, message: { op: "children", message: { op: "throw" } } });
    const failed = await host.next((message) => message.op === "child-failed");
    expect(failed["message"]).toContain("the child failed");
    expect(await host.counting(0)).toEqual([true, false, false, true]);
    expect(host.saw((message) => message.op === "vm-failed" || message.op === "host-failed")).toBe(
      false,
    );
  });
});
