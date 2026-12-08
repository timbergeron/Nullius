import { citationLabel, shortRevision } from "./prompt.js";

export function referenceIds(knowledge, prefix = "") {
  return (knowledge?.packs || []).flatMap((pack) => (knowledge.results || [])
    .filter((result) => result.packId === pack.id)
    .map((result, index) => ({ id: `${pack.id}:${prefix}${index + 1}`, result })));
}

export function matchesLabel(label, result) {
  if (label === citationLabel(result)) return true;
  const escaped = result.locator.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^${escaped}:([0-9]+)(?:-([0-9]+))?(.*)$`).exec(label);
  if (!match) return false;
  const start = Number(match[1]);
  const end = Number(match[2] || match[1]);
  if (start < result.startLine || end > result.endLine || end < start) return false;
  const metadata = [result.kind, shortRevision(result.revision)].filter(Boolean).join(", ");
  const heading = result.heading && !result.locator.includes(result.heading) ? ` — ${result.heading}` : "";
  return new Set(["", heading, metadata ? ` (${metadata})` : "", metadata ? `${heading} (${metadata})` : heading]).has(match[3]);
}

function renderLink(label, { result }) {
  const cited = label.startsWith(`${result.locator}:`)
    ? /^:([0-9]+)/.exec(label.slice(result.locator.length))?.[1] : "";
  const line = cited || result.startLine;
  const isFile = ["source", "doc"].includes(result.kind);
  const name = isFile ? result.locator.split("/").pop() : result.locator;
  const text = `${name}${isFile && line ? `:${line}` : ""}`
    .replace(/[[\]]/g, "")
    // Long answers are split at ordinary spaces, which must not cut a link in half.
    .replaceAll(" ", " ");
  if (!/^https:\/\/[^\s<>]+$/.test(result.url || "")) return `(${text})`;
  const url = isFile && line ? result.url.replace(/#L\d+$/, `#L${line}`) : result.url;
  // Angle brackets stop Discord from unfurling a preview for every source.
  return `[${text}](<${url}>)`;
}

/**
 * Turn supplied reference IDs and labels into short Discord links. URLs come only from
 * retrieved evidence, so a citation that matches nothing is left exactly as written.
 */
export function linkCitations(text, knowledge, reviewEvidence = null) {
  const references = [...referenceIds(knowledge), ...referenceIds(reviewEvidence, "review:")];
  if (!references.length) return text;
  return String(text).replace(
    /```[\s\S]*?(?:```|$)|\[([^\]\n]{1,600})\](?!\()|`[^`\n]*`/g,
    (whole, labels) => {
      if (labels === undefined) return whole;
      const clean = labels.replaceAll("`", "").replaceAll("**", "").trim();
      const find = (label) => references.find(({ id, result }) => label === id || matchesLabel(label, result));
      // Labels contain commas themselves, so only split on them when nothing else matches.
      const parts = [[clean], clean.split(/\s*;\s*/), clean.split(/\s*[;,]\s*/)]
        .find((candidate) => candidate.every(find));
      if (!parts) return whole;
      const found = parts.map(find);
      return [...new Set(parts.map((part, index) => renderLink(part, found[index])))].join(", ");
    },
  );
}
