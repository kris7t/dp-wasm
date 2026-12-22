import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { BootstrapPattern, bootstrapUrl, bootstrapUrls } from "../src/bootstrap.ts";

void describe("bootstrap URL patterns", () => {
  void it("accept https: URLs whose host may start with a random label", () => {
    for (const pattern of [
      "https://{id}.graders.example/bootstrap.html",
      "https://graders.example/dp-wasm/bootstrap.html",
      "https://{id}.graders.example:8443/bootstrap.html?v=1",
      "http://{id}.localhost:5173/dp-wasm/bootstrap.html",
      "http://127.0.0.1:5173/bootstrap.html",
    ]) {
      assert.ok(BootstrapPattern.safeParse(pattern).success, pattern);
    }
  });

  void it("refuse other schemes, http: beyond loopback, and a label anywhere else", () => {
    for (const pattern of [
      "http://{id}.graders.example/bootstrap.html",
      "file:///bootstrap.html",
      "https://graders.{id}.example/bootstrap.html",
      "https://{id}.graders.example/{id}.html",
      "https://{id}{id}.graders.example/bootstrap.html",
      "https://graders.example/bootstrap.html#{id}",
      "https://user@graders.example/bootstrap.html",
      "not a url",
    ]) {
      assert.ok(!BootstrapPattern.safeParse(pattern).success, pattern);
    }
  });

  void it("stand for all frames, or for those of a kind", () => {
    const all = "https://{id}.graders.example/bootstrap.html";
    assert.deepEqual(bootstrapUrls(all), { student: all, grader: all, language: all });
    assert.deepEqual(bootstrapUrls({ student: all }), { student: all });
    assert.deepEqual(bootstrapUrls(), {});
    assert.throws(() => bootstrapUrls("http://graders.example/bootstrap.html"));
  });

  void it("give each frame a fresh label", () => {
    const pattern = "https://{id}.graders.example/bootstrap.html";
    const [a, b] = [bootstrapUrl(pattern), bootstrapUrl(pattern)];
    assert.match(a, /^https:\/\/[0-9a-f]{20}\.graders\.example\/bootstrap\.html$/);
    assert.notEqual(a, b);
    assert.equal(bootstrapUrl("https://graders.example/b.html"), "https://graders.example/b.html");
  });
});
