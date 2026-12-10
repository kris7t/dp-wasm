/**
 * What the replay of the `leases` model compares after each step: the part
 * of the model's state that the coordinator's code shows, and what the
 * model's state says it must be. Fixed while the code changes; only the
 * observation layer (`coordinator.ts`) follows the code.
 */
import type { Actions, C2H, Exit, Outcome, Reason, State } from "./leases-model.ts";

export interface Observed {
  nextId: number;
  /** By VM id: how the lease settled (as its provider settled it), and how the VM ended. */
  leases: { outcome: Outcome; exit: Exit }[];
  /** The requests sent to the host, in order. */
  sent: C2H[];
  chanClosed: boolean;
  peerClosed: boolean;
  ended: boolean;
  scopeClosed: boolean;
  /** How a VM still there ends once the channel closes. */
  closedExit: Reason;
  release: State["job"]["release"];
  cleanup: State["job"]["cleanup"];
}

/**
 * The coordinator's code, driven by a trace's actions: each takes the
 * action in the code (the host's actions are the trace's, and reach the code
 * as the messages they send), and `observe` reads what the code shows.
 */
export interface Driver extends Actions<void> {
  /** The model's state before the action being taken. */
  before: State;
  observe(): Observed;
}

/** What the model's state says the code shows; `sent` is all the coordinator sent so far. */
export function expected(state: State, sent: C2H[]): Observed {
  const { job, session } = state;
  return {
    nextId: session.nextId,
    leases: [...job.leases.entries()]
      .filter(([id]) => id < job.nextLease)
      .sort(([a], [b]) => a - b)
      .map(([, l]) => ({ outcome: l.outcome, exit: l.exit })),
    sent,
    chanClosed: state.chanClosed,
    peerClosed: session.peerClosed,
    ended: session.ended,
    scopeClosed: job.stopped,
    closedExit: session.ending === "Stopped" ? "Disposed" : "HostLost",
    release: job.release,
    cleanup: job.cleanup,
  };
}
