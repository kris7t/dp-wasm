/**
 * Turning what VMs report into result fields.
 */
import { Deadline, within, EXPIRED } from "../deadline.ts";
import { fitOutput } from "../output.ts";
import type { Vm, VmExit, VmFailure, VmOutputChunk } from "../vm.ts";

const EXIT_WAIT_MS = 1_000;

export async function stopVm(vm: Vm): Promise<VmExit | undefined> {
  vm.dispose();
  const deadline = new Deadline(EXIT_WAIT_MS);
  try {
    const exit = await within(vm.exited, deadline);
    return exit === EXPIRED ? undefined : exit;
  } finally {
    deadline.cancel();
  }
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
