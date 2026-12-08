import assert from "node:assert/strict";
import test from "node:test";
import { linkCitations } from "../src/knowledge/citations.js";

const sha = "c77f5f446e6bff6baf721cee8b1856f616480d80";
const blob = `https://github.com/example/QSS-M/blob/${sha}`;
const knowledge = { packs: [{ id: "qssm" }], results: [
  { packId: "qssm", locator: "Quake/host.c", startLine: 80, endLine: 95, heading: "Host_Init", kind: "source", revision: sha, url: `${blob}/Quake/host.c#L80` },
  { packId: "qssm", locator: "Commands sheet row 12", startLine: 12, endLine: 12, heading: "fov", kind: "catalog", revision: "QSS-M", url: "" },
] };
const review = { packs: [{ id: "qssm" }], results: [
  { packId: "qssm", locator: "How do I change FOV?", startLine: 1, endLine: 1, heading: "", kind: "wiki", revision: sha, url: `${blob}/Quake/gl_screen.c#L163` },
] };

test("turns reference ids and labels into short links to the cited line", () => {
  const host = `[host.c:80](<${blob}/Quake/host.c#L80>)`;
  assert.equal(linkCitations("It is 250 [qssm:1].", knowledge), `It is 250 ${host}.`);
  assert.equal(linkCitations("[Quake/host.c:90]", knowledge), `[host.c:90](<${blob}/Quake/host.c#L90>)`);
  assert.equal(linkCitations("[Quake/host.c:80-95 — Host_Init (source, c77f5f446)]", knowledge), host);
  assert.equal(linkCitations("[qssm:1, qssm:2]", knowledge), `${host}, (Commands\u00a0sheet\u00a0row\u00a012)`);
  assert.equal(
    linkCitations("[Quake/host.c:80 (source, c77f5f446); qssm:review:1]", knowledge, review),
    `${host}, [How\u00a0do\u00a0I\u00a0change\u00a0FOV?](<${blob}/Quake/gl_screen.c#L163>)`,
  );
});

test("never links unsupplied citations, code, or existing links", () => {
  for (const text of [
    "[qssm:9]", "[Quake/fake.c:1]", "[Quake/host.c:800]", "[qssm:1, qssm:9]",
    "`[qssm:1]`", "```\n[qssm:1]\n```", "[qssm:1](https://example.com)", "array[9]",
  ]) assert.equal(linkCitations(text, knowledge), text);
  assert.equal(linkCitations("[qssm:1]", null), "[qssm:1]");
});
