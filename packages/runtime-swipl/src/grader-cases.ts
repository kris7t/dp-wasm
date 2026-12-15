import {
  MAX_TEXT,
  truncate,
  type EndTestRequest,
  type GraderHost,
  type GraderRun,
} from "@dp-wasm/core";
import { roundScore } from "@dp-wasm/model";

import { InvalidSwiplStudentReply, runSwiplGrader, type SwiplBridgeResult } from "./bridge.ts";
import type { SwiplBridgeModule } from "./foreign-bridge.ts";

const encoder = new TextEncoder();

/**
 * Grade one compiled case using the existing host protocol. The surrounding
 * VM adapter owns the worker, deadlines, and output limits.
 */
export async function gradeSwiplCase(
  grader: SwiplBridgeModule,
  index: number,
  host: GraderHost,
  payloadBytes: number,
): Promise<GraderRun> {
  const began = await host.beginTest({ type: "beginTest", index });
  if (!began.ok) return began;
  const { testId } = began;

  let result: SwiplBridgeResult;
  try {
    grader.startGraderCase(encoder.encode(JSON.stringify([index, MAX_TEXT])));
    result = await runSwiplGrader(
      grader,
      async (payload) => {
        const reply = await host.call({ type: "call", testId, payload });
        if (reply.outcome === "ok") return reply.payload;
        throw new StudentCallEnded(reply.outcome === "invalid" ? reply.error : reply.outcome);
      },
      payloadBytes,
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (error instanceof InvalidSwiplStudentReply) {
      const rejected = await host.rejectReply({
        type: "rejectReply",
        testId,
        detail: truncate(detail, 1000),
      });
      return rejected.ok ? { ok: false, error: detail } : rejected;
    }
    if (error instanceof StudentCallEnded) return { ok: false, error: detail };
    return host.endTest({ type: "endTest", testId, outcome: graderError(detail) });
  }

  return host.endTest({ type: "endTest", testId, ...caseVerdict(result) });
}

class StudentCallEnded extends Error {}

function caseVerdict(result: SwiplBridgeResult): Pick<EndTestRequest, "outcome" | "feedback"> {
  if (result[0] !== "case") {
    return {
      outcome: graderError(
        result[0] === "error" ? result[1] : "SWI-Prolog did not report a verdict",
      ),
    };
  }

  const [, maxScore, verdict, override, fallback, diagnostic] = result;
  const [kind] = verdict;
  if (kind === "grader_error") return { outcome: graderError(verdict[1]) };
  const outcome = kind === "score" ? { kind, score: verdict[1] } : { kind };
  const incomplete =
    kind === "fail" || (kind === "score" && roundScore(verdict[1], maxScore) < maxScore);
  const feedback = override ?? (incomplete ? (fallback ?? diagnostic) : null);
  return typeof feedback === "string"
    ? { outcome, feedback: truncate(feedback, MAX_TEXT) }
    : { outcome };
}

function graderError(detail: string): EndTestRequest["outcome"] {
  return { kind: "grader_error", error: truncate(detail, MAX_TEXT) };
}
