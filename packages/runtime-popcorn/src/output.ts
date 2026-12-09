import { fitOutput, type VmOutputChunk } from "@dp-wasm/core";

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

  /** Keeps what of `chunk` fits the budget left; returns whether all of it did. */
  write(stream: VmOutputChunk[0], chunk: string): boolean {
    const retained = fitOutput(chunk, this.#remaining);
    this.#remaining -= retained.bytes;
    if (retained.text !== "") this.#chunks.push([stream, retained.text]);
    return retained.text.length === chunk.length;
  }

  /** Takes what was kept so far, and restores the full budget. */
  take(): VmOutputChunk[] {
    const chunks = this.#chunks;
    this.#chunks = [];
    this.#remaining = this.#budget;
    return chunks;
  }
}
