/**
 * Bootstrap URLs: where sandbox frames load the bootstrap document from (see
 * `bootstrapDocument`) instead of a `srcdoc`, so that they have origins of
 * other sites than their parent, and browsers that isolate sites run them in
 * processes of their own.
 */
import * as z from "zod";

/** Where the sandbox files have the bootstrap document, for deployments to serve at bootstrap URLs. */
export const BOOTSTRAP_PATH = "bootstrap.html";

/** What a pattern's random label is written as. */
export const BOOTSTRAP_ID = "{id}";

const loopback = (hostname: string) =>
  hostname === "localhost" ||
  hostname.endsWith(".localhost") ||
  hostname === "127.0.0.1" ||
  hostname === "[::1]";

/** The URL a pattern stands for, with `id` as its random label. */
function patternUrl(pattern: string, id = "x"): URL {
  return new URL(pattern.replace(BOOTSTRAP_ID, id));
}

/**
 * A bootstrap URL pattern: an `https:` URL (`http:` on loopback, for
 * development) of the bootstrap document, whose host may start with a
 * random label, `{id}`, drawn again for each frame, e.g.
 * `https://{id}.graders.example/bootstrap.html`.
 */
export const BootstrapPattern = z.string().check(
  z.refine((pattern) => {
    let url: URL;
    try {
      url = patternUrl(pattern);
    } catch {
      return false;
    }
    const ids = pattern.split(BOOTSTRAP_ID).length - 1;
    return (
      (url.protocol === "https:" || (url.protocol === "http:" && loopback(url.hostname))) &&
      url.username === "" &&
      url.password === "" &&
      url.hash === "" &&
      (ids === 0 || (ids === 1 && pattern.startsWith(`${url.protocol}//${BOOTSTRAP_ID}.`)))
    );
  }, "expected an https: URL whose host may start with {id}"),
);

/**
 * Bootstrap URL patterns: for the coordinator's frame, and for the host
 * frames of each role. A frame without one is a `srcdoc`.
 */
export const BootstrapUrls = z.strictObject({
  coordinator: BootstrapPattern.optional(),
  student: BootstrapPattern.optional(),
  grader: BootstrapPattern.optional(),
});
export type BootstrapUrls = z.infer<typeof BootstrapUrls>;

/** A frame's bootstrap URL: the pattern with a fresh random label. */
export function bootstrapUrl(pattern: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  const id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return patternUrl(pattern, id).href;
}

/** The CSP source of the frames a pattern stands for: their origin, with `*.` for the label. */
export function bootstrapSource(pattern: string): string {
  const url = patternUrl(pattern);
  return pattern.includes(BOOTSTRAP_ID)
    ? `${url.protocol}//*.${url.host.slice(url.host.indexOf(".") + 1)}`
    : url.origin;
}
