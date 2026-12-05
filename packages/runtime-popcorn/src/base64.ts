// Popcorn 1.0.2's bridge has no byte type, so binary data crosses it as base64.

const CHUNK = 0x8000;

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/**
 * Whether `base64` can decode to at most `bytes` bytes; checked before
 * decoding, so that oversized data is never copied.
 */
export function base64Fits(base64: string, bytes: number): boolean {
  return base64.length <= Math.ceil(bytes / 3) * 4;
}

/** Returns `null` for malformed input. */
export function fromBase64(base64: string): Uint8Array | null {
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
