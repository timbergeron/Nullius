import { stat } from "node:fs/promises";
import path from "node:path";
import { indexPathFor } from "./build.js";
import { sqliteAvailable, sqliteUnavailableReason } from "./database.js";
import { listPackDirectories, loadManifest } from "./manifest.js";
import { PackIndex } from "./retriever.js";

function boundedInteger(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

export class KnowledgeManager {
  constructor({
    packsDirectory,
    indexDirectory,
    enabled = true,
    maxResults = 12,
    maxCharacters = 16_000,
    logger = console,
  }) {
    this.packsDirectory = packsDirectory;
    this.indexDirectory = indexDirectory;
    this.enabled = enabled;
    this.maxResults = boundedInteger(maxResults, 12, 1, 40);
    this.maxCharacters = boundedInteger(maxCharacters, 16_000, 500, 60_000);
    this.logger = logger;
    this.packs = new Map();
    this.warnings = [];
  }

  async openEntry(entry) {
    const info = await stat(entry.indexPath);
    const index = await PackIndex.open(entry.manifest, entry.indexPath);
    return {
      ...entry,
      index,
      indexMtimeMs: info.mtimeMs,
      indexSize: info.size,
      refreshError: "",
    };
  }

  async init() {
    if (!this.enabled) return this;
    if (!(await sqliteAvailable())) {
      this.warnings.push(sqliteUnavailableReason());
      this.logger.warn?.(`Knowledge packs are disabled: ${sqliteUnavailableReason()}`);
      this.enabled = false;
      return this;
    }

    for (const directory of await listPackDirectories(this.packsDirectory)) {
      let manifest;
      try {
        manifest = await loadManifest(directory);
      } catch (error) {
        this.warnings.push(error.message);
        this.logger.warn?.(`Skipped knowledge pack in ${directory}: ${error.message}`);
        continue;
      }

      const entry = {
        manifest,
        index: null,
        indexPath: indexPathFor(this.indexDirectory, manifest.id),
        indexMtimeMs: 0,
        indexSize: 0,
        refreshError: "",
      };
      try {
        const opened = await this.openEntry(entry);
        this.packs.set(manifest.id, opened);
        this.logger.info?.(
          `Knowledge pack "${manifest.id}" is ready (${manifest.name} ${manifest.version})`,
        );
      } catch (error) {
        const missing = error.code === "ENOENT";
        const message = missing
          ? `${manifest.id}: no index yet — run "npm run knowledge:build -- ${manifest.id}"`
          : `${manifest.id}: ${error.message}`;
        this.warnings.push(message);
        this.logger.warn?.(message);
        this.packs.set(manifest.id, entry);
      }
    }
    return this;
  }

  list() {
    return [...this.packs.values()].map(({ manifest, index }) => ({
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      activation: manifest.activation.mode,
      ready: Boolean(index),
      builtAt: index?.meta?.built_at || "",
    }));
  }

  selected(packIds) {
    const wanted = new Set(packIds || []);
    return [...this.packs.values()].filter((entry) => wanted.has(entry.manifest.id));
  }

  async refreshEntry(entry) {
    let info;
    try {
      info = await stat(entry.indexPath);
    } catch {
      return entry;
    }
    if (
      entry.index &&
      entry.indexMtimeMs === info.mtimeMs &&
      entry.indexSize === info.size
    ) {
      return entry;
    }

    try {
      const replacement = await PackIndex.open(entry.manifest, entry.indexPath);
      entry.index?.close();
      entry.index = replacement;
      entry.indexMtimeMs = info.mtimeMs;
      entry.indexSize = info.size;
      entry.refreshError = "";
      this.logger.info?.(
        `Reloaded knowledge pack "${entry.manifest.id}" (${replacement.meta.fingerprint})`,
      );
    } catch (error) {
      if (entry.refreshError !== error.message) {
        this.logger.warn?.(`Could not reload ${entry.manifest.id}: ${error.message}`);
        entry.refreshError = error.message;
      }
    }
    return entry;
  }

  // `context` is nearby chat. It can activate a pack and explain "what does this do?",
  // but it must not outvote the words of a question that stands on its own.
  async retrieve({ packIds, question = "", context = "" }) {
    const combined = [question, context].filter((text) => text?.trim()).join("\n");
    if (!this.enabled || !combined) return null;
    const entries = this.selected(packIds);
    if (!entries.length) return null;

    const found = [];
    for (const entry of entries) {
      await this.refreshEntry(entry);
      const { manifest, index } = entry;
      if (!index) continue;
      try {
        if (!index.activatesFor(combined)) continue;
        found.push(...index.retrieveInContext(question, context));
      } catch (error) {
        this.logger.warn?.(`Knowledge lookup failed for ${manifest.id}: ${error.message}`);
      }
    }

    found.sort((left, right) =>
      right.score - left.score || left.packId.localeCompare(right.packId));
    const results = [];
    let characters = 0;
    for (const result of found) {
      if (results.length >= this.maxResults) break;
      if (characters + result.body.length > this.maxCharacters) continue;
      characters += result.body.length;
      results.push(result);
    }
    if (!results.length) return null;

    const usedPacks = new Set(results.map((result) => result.packId));
    const packs = entries
      .filter((entry) => usedPacks.has(entry.manifest.id))
      .map(({ manifest }) => ({
        id: manifest.id,
        answerPolicy: manifest.answerPolicy,
      }));
    return { packs, results };
  }

  async reviewHints({ packIds, draft }) {
    if (!this.enabled || !packIds?.includes("qssm")) return [];
    const entry = this.packs.get("qssm");
    if (!entry) return [];
    await this.refreshEntry(entry);
    if (!entry.index) return [];
    const candidates = new Set();
    for (const [, code] of String(draft).matchAll(/`([^`\n]+)`/g)) {
      const token = code.trim().split(/\s+/)[0];
      // Narrowly inspect console-like names; paths, enum values and C names are not commands.
      if (!/^(?:[a-z][a-z0-9]*_[a-z0-9_]+|[+-][a-z][a-z0-9_-]*)$/.test(token)) continue;
      if (!entry.index.hasSymbol(token)) candidates.add(token);
      if (candidates.size >= 8) break;
    }
    return [...candidates];
  }

  async reviewEvidence({ packIds, draft, knowledge = null }) {
    if (!this.enabled || !packIds?.includes("qssm")) return null;
    const entry = this.packs.get("qssm");
    if (!entry) return null;
    await this.refreshEntry(entry);
    if (!entry.index) return null;

    // Inline examples first, then prose and fenced console examples. Only exact
    // indexed console names are looked up; draft prose is never a search instruction.
    const text = String(draft).slice(0, 24_000);
    const candidates = new Set();
    const code = [...text.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]).join("\n");
    for (const match of `${code}\n${text}`.matchAll(/(?<![A-Za-z0-9_./])[+-]?[A-Za-z_][A-Za-z0-9_-]*(?![A-Za-z0-9_/]|\.[A-Za-z0-9_])/g)) {
      const token = match[0].toLowerCase();
      if (!["cvar", "command", "param"].includes(entry.index.symbolKind(token))) continue;
      candidates.add(token);
      if (candidates.size === 8) break;
    }
    const key = (r) => JSON.stringify([r.packId, r.sourceId, r.locator, r.revision, r.startLine, r.endLine, r.body]);
    const seen = new Set((knowledge?.results || []).map(key));
    const groups = [...candidates].map((name) => entry.index.lookupSymbol(name));
    const results = [];
    let characters = 0;
    // Round-robin gives several settings their definitions before adding secondary evidence.
    for (let position = 0; position < 2; position += 1) {
      for (const group of groups) {
        const result = group[position];
        if (!result || seen.has(key(result))) continue;
        if (results.length >= Math.min(6, this.maxResults)) break;
        if (characters + result.body.length > Math.min(8000, this.maxCharacters)) continue;
        results.push(result);
        seen.add(key(result));
        characters += result.body.length;
      }
    }
    return results.length ? { packs: [{ id: "qssm", answerPolicy: entry.manifest.answerPolicy }], results } : null;
  }

  close() {
    for (const { index } of this.packs.values()) index?.close();
    this.packs.clear();
  }
}

// Operator scripts must build and test the same index the running bot reads.
export function knowledgeDirectories(root, env = process.env) {
  return {
    packsDirectory: path.resolve(root, env.KNOWLEDGE_PACKS_DIR?.trim() || "knowledge-packs"),
    indexDirectory: path.resolve(root, env.KNOWLEDGE_INDEX_DIR?.trim() || "data/knowledge"),
  };
}
