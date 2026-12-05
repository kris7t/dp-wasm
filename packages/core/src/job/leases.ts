/**
 * Getting VMs for a job attempt, within the job deadline.
 */
import { Deadline } from "../deadline.ts";
import type { Vm, VmOptions, VmProvider } from "../vm.ts";

/** The job deadline passed while waiting for a VM. */
export class JobExpiredError extends Error {
  override name = "JobExpiredError";
}

/**
 * Leases VMs for one job attempt within the job deadline. (Providers bound
 * the time a host process may take to hand out a VM, and report a host that
 * doesn't as lost; only they can tell that apart from waiting for capacity.)
 */
export class Leases {
  readonly #provider: VmProvider;
  readonly #runtime: string;
  readonly #jobDeadline: Deadline;

  constructor(provider: VmProvider, runtime: string, jobDeadline: Deadline) {
    this.#provider = provider;
    this.#runtime = runtime;
    this.#jobDeadline = jobDeadline;
  }

  /** Rejects with {@link JobExpiredError} if the job deadline passes first. */
  async lease(options: VmOptions): Promise<Vm> {
    const controller = new AbortController();
    const deadline = new Deadline(this.#jobDeadline.remaining(), () => {
      controller.abort(new JobExpiredError("the job deadline passed while waiting for a VM"));
    });
    try {
      return await this.#provider.lease(this.#runtime, options, controller.signal);
    } finally {
      deadline.cancel();
    }
  }
}
