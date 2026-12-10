/**
 * The model's messages and VM ends as the code has them: what the replays
 * deliver to the coordinator's code for a host's message of the model.
 */
import type { VmExit } from "@dp-wasm/core";

import type { H2C, Reason } from "./leases-model.ts";

/** A VM's end, in the model's terms. */
export const REASONS: Record<VmExit["reason"], Reason> = {
  disposed: "Disposed",
  crashed: "Crashed",
  timeout: "Timeout",
  output_limit: "OutputLimit",
  host_lost: "HostLost",
  unconfirmed: "Unconfirmed",
};
const WIRE_REASONS = Object.fromEntries(
  Object.entries(REASONS).map(([wire, model]) => [model, wire]),
) as Record<Reason, VmExit["reason"]>;

/** The id of the request the coordinator sent, of those `sent`; or one never sent. */
function requestId(sent: readonly unknown[], method: "lease" | "dispose", vmId: number): number {
  const requests = sent as {
    t?: string;
    id: number;
    method?: string;
    params?: { vmId?: number };
  }[];
  const request = requests.find(
    (r) => r.t === "req" && r.method === method && r.params?.vmId === vmId,
  );
  return request?.id ?? 1_000_000 + vmId;
}

/** A host's message of the model, as it goes over the wire, after the coordinator `sent` these. */
export function onTheWire(message: H2C, sent: readonly unknown[]): unknown {
  if (message === "Garbage") return { t: "nonsense" };
  if (message === "Request") return { t: "req", id: 0, method: "graderRequest", params: {} };
  if (message === "Oversized") throw new Error("not a message");
  switch (message.tag) {
    case "LeaseOk":
      return { t: "res", id: requestId(sent, "lease", message.value), ok: true, result: null };
    case "LeaseErr":
      return { t: "res", id: requestId(sent, "lease", message.value), ok: false, error: "refused" };
    case "DisposeOk":
      return { t: "res", id: requestId(sent, "dispose", message.value), ok: true, result: null };
    case "DisposeErr":
      return {
        t: "res",
        id: requestId(sent, "dispose", message.value),
        ok: false,
        error: "refused",
      };
    case "Exited":
      return {
        t: "evt",
        name: "exited",
        params: { vmId: message.value.id, exit: { reason: WIRE_REASONS[message.value.reason] } },
      };
    case "ExitedInvalid":
      return {
        t: "evt",
        name: "exited",
        params: { vmId: message.value, exit: { reason: "bogus" } },
      };
  }
}
