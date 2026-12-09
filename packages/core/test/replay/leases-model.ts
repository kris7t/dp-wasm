/**
 * The state of the `leases` model (spec/leases.qnt), as decoded from its
 * traces (see `itf.ts`): what the replay reads of it. Written by hand for
 * now; to be generated from the model (see docs/formal-verification.md).
 */
import * as z from "zod";

export const Reason = z.enum([
  "Disposed",
  "Crashed",
  "Timeout",
  "OutputLimit",
  "HostLost",
  "Unconfirmed",
]);
export type Reason = z.infer<typeof Reason>;

export const Exit = z.union([
  z.literal("NoExit"),
  z.strictObject({ tag: z.literal("Ended"), value: Reason }),
]);
export type Exit = z.infer<typeof Exit>;

export const Outcome = z.enum([
  "Pending",
  "HandedOut",
  "GivenUp",
  "FailedLost",
  "FailedStopped",
  "FailedError",
]);
export type Outcome = z.infer<typeof Outcome>;

const tagged = <T extends string, V extends z.ZodType>(tag: T, value: V) =>
  z.strictObject({ tag: z.literal(tag), value });

export const C2H = z.union([tagged("Lease", z.number()), tagged("Dispose", z.number())]);
export type C2H = z.infer<typeof C2H>;

export const H2C = z.union([
  tagged("LeaseOk", z.number()),
  tagged("LeaseErr", z.number()),
  tagged("DisposeOk", z.number()),
  tagged("DisposeErr", z.number()),
  tagged("Exited", z.strictObject({ id: z.number(), reason: Reason })),
  tagged("ExitedInvalid", z.number()),
  z.literal("Garbage"),
  z.literal("Request"),
  z.literal("Oversized"),
]);
export type H2C = z.infer<typeof H2C>;

export const JobLease = z.object({
  outcome: Outcome,
  exit: Exit,
  requested: z.boolean(),
  gone: z.boolean(),
});

/** `JobVms`, in job_vms.qnt. */
export const Job = z.object({
  leases: z.map(z.number(), JobLease),
  nextLease: z.number(),
  stopped: z.boolean(),
  lost: z.boolean(),
  unconfirmed: z.number(),
  closeCalled: z.boolean(),
  release: z.enum(["NotReleased", "Releasing", "Released", "ReleaseFailed"]),
  cleanup: z.enum(["NoCleanup", "Clean", "CleanupLost", "CleanupFailed"]),
});
export type Job = z.infer<typeof Job>;

/** `HostSession`, in host_session.qnt, as far as the replay reads it. */
export const Session = z.object({
  nextId: z.number(),
  ending: z.enum(["NoEnding", "Lost", "Stopped"]),
  peerClosed: z.boolean(),
  ended: z.boolean(),
});
export type Session = z.infer<typeof Session>;

export const State = z.object({
  honest: z.boolean(),
  job: Job,
  session: Session,
  chanClosed: z.boolean(),
  c2h: z.array(C2H),
  h2c: z.array(H2C),
});
export type State = z.infer<typeof State>;

/** The nondeterministic values the actions pick (see `step` in spec/leases.qnt). */
export const Picks = z.object({
  id: z.number().optional(),
  ok: z.boolean().optional(),
  exited: z.boolean().optional(),
  reason: Reason.optional(),
  m: H2C.optional(),
  isHonest: z.boolean().optional(),
});
export type Picks = z.infer<typeof Picks>;

/** The actions of the model, each with the picks it makes. */
export interface Actions<R> {
  init(picks: { isHonest: boolean }): R;
  cLease(): R;
  cGiveUp(picks: { id: number }): R;
  cDispose(picks: { id: number }): R;
  cClose(): R;
  cReleased(picks: { ok: boolean }): R;
  cReceive(): R;
  cEof(picks: { exited: boolean }): R;
  cEnd(): R;
  cStop(): R;
  cKill(): R;
  hReceive(): R;
  hCreate(picks: { id: number }): R;
  hBootOk(picks: { id: number }): R;
  hBootReject(picks: { id: number }): R;
  hVmEnds(picks: { id: number; reason: Reason }): R;
  hVmStopped(picks: { id: number }): R;
  hEof(): R;
  xSend(picks: { m: H2C }): R;
  xReceive(): R;
  xClose(): R;
}
