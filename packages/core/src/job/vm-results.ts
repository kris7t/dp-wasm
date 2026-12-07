/**
 * Turning what VMs report into result fields.
 */
import { fitOutput } from "../output.ts";
import type { Vm, VmExit, VmFailure, VmOutputChunk } from "../vm.ts";

/**
 * Stops `vm` and resolves once it is torn down (see {@link Vm.exited}), which
 * its provider bounds; rejects with a `TeardownError` if that can't be
 * confirmed.
 */
export function stopVm(vm: Vm): Promise<VmExit> {
  vm.dispose();
  return vm.exited;
}

export function studentOutput(chunks: VmOutputChunk[] = [], limit: number) {
  const streams = { stdout: [] as string[], stderr: [] as string[] };
  let remaining = limit;
  for (const [stream, text] of chunks) {
    const retained = fitOutput(text, remaining);
    if (retained.text !== "") streams[stream].push(retained.text);
    remaining -= retained.bytes;
    if (remaining === 0 || retained.text.length < text.length) break;
  }
  return {
    ...(streams.stdout.length === 0 ? {} : { stdout: streams.stdout.join("") }),
    ...(streams.stderr.length === 0 ? {} : { stderr: streams.stderr.join("") }),
  };
}

export function describeFailure(failure: VmFailure): string {
  return failure.detail === undefined ? failure.kind : `${failure.kind} (${failure.detail})`;
}
