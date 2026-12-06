import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

import * as z from "zod";

const LandlockMode = z.enum(["auto", "required", "none"]);
const LANDLOCK = "DP_WASM_LANDLOCK";
const HELPER = "DP_WASM_SANDBOX_HELPER";

export type Landlock = { helper: string; abi: number } | { helper?: string; unavailable: string };

/** Queries the Landlock ABI through the configured helper. */
export async function probeLandlock(): Promise<Landlock> {
  const configured = process.env[LANDLOCK];
  const parsed = LandlockMode.safeParse(configured === "" ? "auto" : (configured ?? "auto"));
  if (!parsed.success) throw new Error(`${LANDLOCK} must be auto, required or none`);
  const mode = parsed.data;
  const unavailable = (reason: string, helper?: string): Landlock => {
    if (mode === "required") throw new Error(`Landlock is not available: ${reason}`);
    return helper === undefined ? { unavailable: reason } : { helper, unavailable: reason };
  };
  if (process.platform !== "linux") {
    return unavailable(mode === "none" ? "disabled" : `unsupported on ${process.platform}`);
  }

  const helper = process.env[HELPER];
  if (helper === undefined || helper === "") {
    return unavailable(mode === "none" ? "disabled" : `${HELPER} is unset`);
  }
  if (!isAbsolute(helper)) throw new Error(`${HELPER} must be an absolute path`);
  if (mode === "none") return unavailable("disabled", helper);
  const run = promisify(execFile);
  const options = { env: {}, timeout: 10_000 };
  let stdout: string;
  try {
    ({ stdout } = await run(helper, ["landlock-probe"], options));
  } catch (error) {
    const failure = error as Error & { code?: string | number; stderr?: string };
    const stderr = failure.stderr?.trim();
    const detail = stderr === undefined || stderr === "" ? failure.message : stderr;
    if (failure.code === 78) return unavailable(detail.replace(/^dp-wasm-init: /, ""), helper);
    throw new Error(`Landlock ABI check via ${helper}: ${detail}`, { cause: error });
  }
  const abi = Number(/^[1-9]\d*$/.exec(stdout.trim())?.[0]);
  if (!Number.isSafeInteger(abi)) throw new Error(`invalid Landlock ABI from ${helper}`);

  return { helper, abi };
}
