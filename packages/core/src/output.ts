const encoder = new TextEncoder();

/** Fits a prefix into a UTF-8 byte budget without splitting a character. */
export function fitOutput(text: string, remaining: number): { text: string; bytes: number } {
  const buffer = new Uint8Array(Math.min(remaining, text.length * 3));
  const { read, written } = encoder.encodeInto(text, buffer);
  return { text: text.slice(0, read), bytes: written };
}
import type { VmOutputChunk } from "./vm.ts";

/** What a VM writes to its standard streams, up to its output budget. */
export class OutputCapture {
  readonly #budget: number;
  #remaining: number;
  #chunks: VmOutputChunk[] = [];

  /** `budget`: UTF-8 bytes, across both streams. */
  constructor(budget: number) {
    this.#budget = budget;
    this.#remaining = budget;
  }

  /** Keeps what of `chunk` fits the budget left and reports whether all of it did. */
  write(stream: VmOutputChunk[0], chunk: string): boolean {
    const retained = fitOutput(chunk, this.#remaining);
    this.#remaining -= retained.bytes;
    if (retained.text !== "") this.#chunks.push([stream, retained.text]);
    return retained.text.length === chunk.length;
  }

  /** Takes what was kept so far and restores the full budget. */
  take(): VmOutputChunk[] {
    const chunks = this.#chunks;
    this.#chunks = [];
    this.#remaining = this.#budget;
    return chunks;
  }
}
