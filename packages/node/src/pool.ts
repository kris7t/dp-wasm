/**
 * A process pool's decisions: a core (see `mailbox.ts` in `@dp-wasm/core`)
 * that decides which jobs have their turn to have host processes, whether
 * a host process may start, and when the pool has failed. Its shell is
 * `ProcessPool`.
 */
import { type Core, TeardownError } from "@dp-wasm/core";

/** What a pool is told. Turns and hosts are named by numbers its shell picks. */
export type PoolMessage =
  /** A job asks for its turn. */
  | { type: "askTurn"; turn: number }
  /** It gives up waiting for it, for `reason`. */
  | { type: "cancelTurn"; turn: number; reason: unknown }
  /** A job is releasing its host processes. */
  | { type: "releasing"; turn: number }
  /** A job's host processes are torn down, and its cgroup `removed` or not: its turn ends. */
  | { type: "jobReleased"; turn: number; removed: boolean }
  | { type: "hostStarted"; host: number }
  /** A host process is torn down; `remains` says what may still run, if anything does. */
  | { type: "hostTorndown"; host: number; remains?: string | undefined }
  | { type: "close" };

/** What a pool does. Each call returns at once. */
export interface PoolOutputs {
  granted(turn: number): void;
  refused(turn: number, error: unknown): void;
  /** The job's turn ended; with the pool's failure, if it had failed by then. */
  ended(turn: number, failure: TeardownError | undefined): void;
  killHost(host: number, reason: string): void;
  stopHost(host: number): void;
  /** The pool failed: what a job ran may still run. */
  failed(failure: TeardownError): void;
  /** Closed, and all its hosts and jobs held released. */
  closed(): void;
  log(message: string): void;
}

/**
 * The turns of jobs to have host processes, at most `jobs` at a time, in the
 * order they asked; and the host processes started. A teardown that can't
 * be confirmed fails the pool: it kills every host process, and starts no
 * more, so that no job runs next to what may remain.
 */
export class Pool implements Core<PoolMessage> {
  readonly #out: PoolOutputs;
  readonly #jobs: number;
  /** Turns given, and not ended yet. */
  readonly #running = new Set<number>();
  /** Turns whose jobs are releasing their host processes. */
  readonly #releasing = new Set<number>();
  /** Turns asked for, in order. */
  readonly #waiting: number[] = [];
  /** Host processes not torn down yet. */
  readonly #hosts = new Set<number>();
  #closing = false;
  #closed = false;
  #failure: TeardownError | undefined;

  constructor(out: PoolOutputs, jobs: number) {
    this.#out = out;
    this.#jobs = jobs;
  }

  /** Why no host process may start, if none may. */
  get refusal(): Error | undefined {
    return this.#failure ?? (this.#closing ? new Error("process pool is closed") : undefined);
  }

  get failure(): TeardownError | undefined {
    return this.#failure;
  }

  receive(message: PoolMessage): void {
    switch (message.type) {
      case "askTurn":
        this.#waiting.push(message.turn);
        this.#grant();
        break;
      case "cancelTurn": {
        const index = this.#waiting.indexOf(message.turn);
        if (index < 0) break;
        this.#waiting.splice(index, 1);
        this.#out.refused(message.turn, message.reason);
        break;
      }
      case "releasing":
        this.#releasing.add(message.turn);
        break;
      case "jobReleased":
        this.#releasing.delete(message.turn);
        if (!message.removed) this.#fail("a job's cgroup couldn't be removed");
        if (this.#running.delete(message.turn)) this.#out.ended(message.turn, this.#failure);
        this.#grant();
        break;
      case "hostStarted":
        this.#hosts.add(message.host);
        break;
      case "hostTorndown":
        this.#hosts.delete(message.host);
        if (message.remains !== undefined) this.#fail(message.remains);
        break;
      case "close":
        if (this.#closing) break;
        this.#closing = true;
        for (const host of this.#hosts) this.#out.stopHost(host);
        break;
    }
    this.#grant();
    this.#closeIfDone();
  }

  /** Gives turns, in order, while there is room; or refuses them all, once none may start. */
  #grant(): void {
    const refusal = this.refusal;
    if (refusal !== undefined) {
      for (const turn of this.#waiting.splice(0)) this.#out.refused(turn, refusal);
      return;
    }
    while (this.#running.size < this.#jobs) {
      const turn = this.#waiting.shift();
      if (turn === undefined) return;
      this.#running.add(turn);
      this.#out.granted(turn);
    }
  }

  /** Fails the pool, once: what a job ran may still run (`remains`). */
  #fail(remains: string): void {
    if (this.#failure !== undefined) return;
    this.#failure = new TeardownError(remains);
    this.#out.log(`stopping all sandbox processes: ${remains}`);
    this.#out.failed(this.#failure);
    for (const host of this.#hosts) this.#out.killHost(host, `killed: ${remains}`);
  }

  /** Once closing, and nothing is held: no host process, and no job releasing one. */
  #closeIfDone(): void {
    if (!this.#closing || this.#closed || this.#hosts.size > 0 || this.#releasing.size > 0) return;
    this.#closed = true;
    this.#out.closed();
  }
}
