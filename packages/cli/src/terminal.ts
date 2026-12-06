/**
 * Untrusted text on the teacher's terminal: submission paths, compiler
 * diagnostics, grader feedback and errors may contain characters that a
 * terminal acts on, such as escape sequences that rewrite what was printed
 * or bidirectional overrides that reorder it.
 */

/**
 * Control characters (C0, DEL and C1, including the line breaks a path
 * could fake a summary line with) and bidirectional formatting characters.
 */
const UNSAFE = /[\p{Cc}\p{Bidi_Control}]/gu;

/** The same, apart from C0, which `JSON.stringify` escapes already. */
const UNSAFE_IN_JSON = /[\u007f-\u009f\p{Bidi_Control}]/gu;

const NAMED: Readonly<Record<string, string>> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };

const hex = (char: string, digits: number): string =>
  (char.codePointAt(0) ?? 0).toString(16).padStart(digits, "0");

/** One line of text, with each unsafe character shown as an escape, e.g. `\x1b` or `\u202e`. */
export function forTerminal(text: string): string {
  return text.replace(
    UNSAFE,
    (char) => NAMED[char] ?? (char <= "\u00ff" ? `\\x${hex(char, 2)}` : `\\u${hex(char, 4)}`),
  );
}

/** Lines of text, each escaped by {@link forTerminal}. */
export function linesForTerminal(text: string): string {
  return text.split("\n").map(forTerminal).join("\n");
}

/**
 * A value as JSON, with unsafe characters in strings as `\uXXXX` escapes:
 * it decodes to the same value, but can also be printed to a terminal.
 */
export function jsonForTerminal(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(UNSAFE_IN_JSON, (char) => `\\u${hex(char, 4)}`);
}
