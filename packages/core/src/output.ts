const encoder = new TextEncoder();

/** Fits a prefix into a UTF-8 byte budget without splitting a character. */
export function fitOutput(text: string, remaining: number): { text: string; bytes: number } {
  const buffer = new Uint8Array(Math.min(remaining, text.length * 3));
  const { read, written } = encoder.encodeInto(text, buffer);
  return { text: text.slice(0, read), bytes: written };
}
