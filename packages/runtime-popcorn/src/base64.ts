// Popcorn 1.0.2's bridge has no byte type, so binary data crosses it as base64.

const CHUNK = 0x8000;

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** Base64 decoded within a limit. */
export type Decoded =
  { kind: "decoded"; bytes: Uint8Array } | { kind: "too_large" } | { kind: "invalid" };

/**
 * Decodes `base64` if it is at most `maxBytes` bytes. Its length is checked
 * first, so that oversized data is never copied, and the bytes after
 * decoding, since base64 encodes them in threes: a length that fits may
 * still decode to a byte or two more.
 */
export function decodeBase64(base64: string, maxBytes: number): Decoded {
  if (base64.length > Math.ceil(maxBytes / 3) * 4) return { kind: "too_large" };
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    return { kind: "invalid" };
  }
  if (binary.length > maxBytes) return { kind: "too_large" };
  // atob accepts missing padding, whitespace and nonzero padding bits.
  // The runner and the grader library both send canonical base64.
  if (btoa(binary) !== base64) return { kind: "invalid" };
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { kind: "decoded", bytes };
}
