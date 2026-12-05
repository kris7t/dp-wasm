export { Deadline, EXPIRED, truncate, within } from "./deadline.ts";
export { runJob } from "./job.ts";
export type { GraderSource, JobSpec } from "./job.ts";
export { LocalVmProvider } from "./local-provider.ts";
export type { LocalVmProviderOptions } from "./local-provider.ts";
export { RemoteVmProvider, serveVmProvider } from "./remote.ts";
export { messagePortChannel, RpcClosedError, RpcPeer } from "./rpc.ts";
export type { Channel } from "./rpc.ts";
export type {
  CallValue,
  CompileOutcome,
  GraderCode,
  GraderRun,
  Outcome,
  RuntimeAdapter,
  SourceFile,
  Vm,
  VmExit,
  VmExitReason,
  VmFailure,
  VmOptions,
  VmProvider,
  VmRole,
} from "./vm.ts";
