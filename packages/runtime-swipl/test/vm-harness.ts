/** Shared setup for tests that run the SWI-Prolog Wasm engine directly. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import initialize from "swipl-wasm/dist/swipl/swipl-web.js";

import type { CallReply, EndTestRequest, GraderHost, GraderRequest } from "@dp-wasm/core";
import {
  callSwiplStudent,
  type SwiplBridgeModule,
  SwiplWasm,
  verifySwiplEngine,
} from "@dp-wasm/runtime-swipl";
import { type Entry, GRADER_LIBRARY, installQlf } from "../src/qlf.ts";

export const loader = new URL(import.meta.resolve("swipl-wasm/dist/swipl/swipl-web.js"));
export const [wasm, data] = await Promise.all([
  readFile(new URL("../dist/swipl-web.wasm", import.meta.url)),
  readFile(new URL("swipl-web.data", loader)),
]);
// Share the compiled engine. Each boot still gets its own memory and filesystem.
await verifySwiplEngine(wasm, data);
export const runtime = await SwiplWasm.compile(wasm, data);
export const MiB = 1024 * 1024;
export const payloadBytes = 64 * 1024;
const encoder = new TextEncoder();

interface TestInstance {
  module: initialize.SWIPLModule;
  bridge: SwiplBridgeModule;
}

export function bootOptions(memoryBytes: number, stdout: string[] = [], stderr: string[] = []) {
  return {
    memoryBytes,
    stdout: (text: string) => {
      stdout.push(text);
    },
    stderr: (text: string) => {
      stderr.push(text);
    },
  };
}

export async function installLibrary(
  module: initialize.SWIPLModule,
  entry: Entry = "grader",
): Promise<void> {
  module.FS.mkdirTree("/dp");
  const qlf = await readFile(new URL("../dist/" + entry + ".qlf", import.meta.url));
  const path = installQlf(module.FS, entry, qlf);
  assert.equal(
    module.prolog.call(
      `asserta(user:file_search_path(library, '${GRADER_LIBRARY}')), use_module('${path}', []).`,
    ),
    true,
  );
}

export function encode(message: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(message));
}

// Read the actual QLF source table. A byte search also finds import paths.
export function assertQlfSources(module: initialize.SWIPLModule, path: string, files: string[]) {
  const expected = files
    .toSorted()
    .map((file) => "'" + file + "'")
    .join(",");
  assert.equal(
    module.prolog.call(
      "system:'$qlf_sources'('" +
        path +
        "', Entries), " +
        "findall(File, member(source(File,_), Entries), Files), msort(Files, [" +
        expected +
        "]).",
    ),
    true,
    path,
  );
}

export function compileCases(
  module: initialize.SWIPLModule,
  bridge: SwiplBridgeModule,
  script: string,
  compileOnly: string[] = [],
  include: string[] = [],
) {
  const paths = include.map((_, i) => "/dp/include-" + String(i) + ".qlf");
  const result = JSON.parse(
    new TextDecoder().decode(
      bridge.compileBuild(
        encode([script, compileOnly, include, "/dp/compiled_grader.pl", paths]),
        payloadBytes,
      ),
    ),
  ) as unknown;
  assert.ok(Array.isArray(result) && result[0] === "ok", JSON.stringify(result));
  return ["/dp/compiled_grader.qlf", ...paths].map((path) => ({
    path,
    bytes: module.FS.readFile(path),
  }));
}

export function installCases(
  module: initialize.SWIPLModule,
  cases: ReturnType<typeof compileCases>,
) {
  for (const { path, bytes } of cases) module.FS.writeFile(path, bytes);
  return encode(cases.map(({ path }) => path));
}

export function loadCases(
  module: initialize.SWIPLModule,
  bridge: SwiplBridgeModule,
  cases: ReturnType<typeof compileCases>,
): void {
  bridge.loadGraderCases(installCases(module, cases));
}

export async function installCompiledCases(
  grader: TestInstance,
  declarations: string[],
): Promise<void> {
  const stderr: string[] = [];
  const { module: build, bridge: compiler } = await runtime.boot(
    initialize,
    bootOptions(64 * MiB, [], stderr),
  );
  await installLibrary(build);
  build.FS.writeFile(
    "/expectations.pl",
    [":- module(expectations, []).", ":- use_module(library(grader)).", ...declarations].join("\n"),
  );
  loadCases(grader.module, grader.bridge, compileCases(build, compiler, "/expectations.pl"));
}

export async function bridgeInstances(limit = payloadBytes, memoryBytes = 64 * MiB) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const options = bootOptions(memoryBytes, stdout, stderr);
  const [grader, student] = await Promise.all([
    runtime.boot(initialize, options),
    runtime.boot(initialize, options),
  ]);
  await Promise.all([
    installLibrary(grader.module),
    installLibrary(student.module, "student_bridge"),
  ]);
  const [solution, cases] = await Promise.all([
    readFile(new URL("./fixtures/solution.pl", import.meta.url), "utf8"),
    readFile(new URL("./fixtures/cases.pl", import.meta.url), "utf8"),
  ]);
  student.module.FS.writeFile("/solution.pl", solution);
  assert.equal(
    student.module.prolog.call("dp_swipl_student:load_submission('/solution.pl')."),
    true,
    stderr.join("\n"),
  );

  grader.module.FS.writeFile("/cases.pl", cases);
  assert.equal(grader.module.prolog.call("use_module('/cases.pl')."), true, stderr.join("\n"));
  return {
    student,
    grader,
    callStudent: (request: Uint8Array) =>
      Promise.resolve(callSwiplStudent(student.bridge, request, limit)),
  };
}

export function verdict(outcome: EndTestRequest["outcome"], feedback?: string): EndTestRequest {
  return feedback === undefined
    ? { type: "endTest", testId: "test", outcome }
    : { type: "endTest", testId: "test", outcome, feedback };
}

export function failureVerdict(
  outcome: EndTestRequest["outcome"],
  failureFeedback: string,
): EndTestRequest {
  return { type: "endTest", testId: "test", outcome, failureFeedback };
}

export function testHost(call: (payload: Uint8Array) => CallReply) {
  const requests: GraderRequest[] = [];
  const host: GraderHost = {
    beginTest: (request) => {
      requests.push(request);
      return Promise.resolve({ ok: true, testId: "test" });
    },
    call: (request) => {
      requests.push(request);
      return Promise.resolve(call(request.payload));
    },
    rejectReply: (request) => {
      requests.push(request);
      return Promise.resolve({ ok: true });
    },
    endTest: (request) => {
      requests.push(request);
      return Promise.resolve({ ok: true });
    },
  };
  return { host, requests };
}
