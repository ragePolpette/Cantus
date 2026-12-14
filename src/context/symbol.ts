import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Analysis } from "../analysis/analyze.js";
import { findCallers } from "../analysis/callers.js";
import { shortSignature } from "../analysis/catalog.js";
import { exportReferenceReader } from "../analysis/export-references.js";
import { isTestFile, testsFor } from "../analysis/tests.js";
import { symbolAtPosition } from "../analysis/call-tree.js";
import { pageNotes, pageRows } from "../analysis/page.js";
import { toPosix } from "../analysis/resolve.js";
import { blockForFile, type ArchModel } from "../model/index.js";

type Location = { file: string; line: number; column?: number };
type Reference = Location & { kind: string };

export interface SymbolContextQuery {
  symbol?: string;
  file?: string;
  line?: number;
  column?: number;
  offset: number;
  limit: number;
}

export function roslynLocations(root: string, raw: unknown): Location[] {
  type RoslynLocation = {
    uri?: string;
    targetUri?: string;
    range?: { start: { line: number; character: number } };
    targetSelectionRange?: { start: { line: number; character: number } };
  };
  const canonicalRoot = fs.realpathSync.native(root);
  const rows = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return rows.flatMap((item: RoslynLocation | null) => {
    const uri = item?.targetUri ?? item?.uri;
    const start = (item?.targetSelectionRange ?? item?.range)?.start;
    if (!uri?.startsWith("file:") || !start || !Number.isSafeInteger(start.line) || !Number.isSafeInteger(start.character) || start.line < 0 || start.character < 0) return [];
    try {
      const file = toPosix(path.relative(canonicalRoot, fs.realpathSync.native(fileURLToPath(uri))));
      if (file === ".." || file.startsWith("../") || path.isAbsolute(file)) return [];
      return [{ file, line: start.line + 1, column: start.character + 1 }];
    } catch {
      return [];
    }
  });
}

export function symbolContext(analysis: Analysis, query: SymbolContextQuery, model?: ArchModel, semantic?: {
  definition: Location;
  references: Reference[];
  implementations: Location[];
  warnings: string[];
}) {
  const { file, line, column, offset, limit } = query;
  const position = !semantic && file && line && column ? symbolAtPosition(analysis, { file, line, column }, model) : undefined;
  const name = position?.name ?? query.symbol
    ?? (semantic ? symbolNameAt(analysis.root, semantic.definition) : undefined);
  const targetFile = semantic?.definition.file ?? position?.file ?? file;
  const entries = analysis.catalog.filter((entry) => entry.name === name && (!targetFile || targetFile === entry.file));
  const candidates = [...new Set(entries.map((entry) => entry.file))];
  if (candidates.length > 1) {
    return { text: [`"${name}" is exported by ${candidates.length} files. Specify file.`, ...candidates.slice(0, 16)].join("\n"),
      structured: { status: "ambiguous", symbol: name, files: candidates.slice(0, 16), total: candidates.length } };
  }

  const handlers = analysis.endpoints.filter((endpoint) => endpoint.handler === name && (!targetFile || endpoint.file === targetFile));
  const distinctHandlers = [...new Map(handlers.map((endpoint) => [`${endpoint.file}:${endpoint.line}`, endpoint])).values()];
  if (!semantic && !position && !entries.length && distinctHandlers.length > 1) {
    const matches = distinctHandlers.slice(0, 16).map((endpoint) => `${endpoint.file}:${endpoint.line}`);
    return { text: [`Several HTTP handlers match "${name}". Specify a file and, if needed, a source position.`, ...matches].join("\n"),
      structured: { status: "ambiguous", symbol: name, locations: matches, total: distinctHandlers.length } };
  }
  const handler = distinctHandlers[0];
  const definition = semantic?.definition ?? position ?? entries[0] ?? handler;
  if (!definition || !name) return {
    text: `No indexed export named "${name ?? ""}"${file ? ` in ${file}` : ""}. Use find_api to look up the name, or pass a source position.`,
    structured: { status: "not-indexed", symbol: name },
  };

  const references = indexedReferences(analysis, name, definition.file, entries.length > 0);
  references.push(...(position?.calls ?? []), ...(semantic?.references ?? []));
  const unique = [...new Map(references.map((ref) => [`${ref.file}:${ref.line}:${ref.kind}`, ref])).values()];
  const production = unique.filter((ref) => !isTestFile(ref.file));
  const targets = new Set([definition.file, ...production.map((ref) => ref.file)]);
  const owner = (source: string) => blockForFile(analysis.blocks.map(({ block }) => block), source)?.id;
  const block = owner(definition.file);
  const scope = new Set([...targets].flatMap((source) => owner(source) ?? []));
  const tests = new Map<string, { file: string; reason: string; covers: string[] }>();
  for (const ref of unique.filter((candidate) => isTestFile(candidate.file))) tests.set(ref.file, { file: ref.file, reason: ref.kind, covers: [definition.file] });
  for (const test of testsFor(analysis, scope)) {
    const covers = test.covers.filter((source) => targets.has(source));
    if (covers.length && !tests.has(test.file)) tests.set(test.file, { file: test.file, reason: test.how, covers });
  }
  const shownTests = [...tests.values()].slice(0, 6);
  const { items, page } = pageRows(production, offset, limit);
  const signatures = [...new Set(entries.map((entry) => shortSignature(entry)))].slice(0, 4);
  const warnings = semantic?.warnings ?? [];
  const implementations = semantic?.implementations ?? [];
  const text = [
    `# ${name}`,
    `Definition: ${definition.file}${definition.line ? `:${definition.line}` : ""}${block ? ` (block ${block})` : ""}`,
    ...signatures.map((signature) => `- ${signature}`),
    "",
    `References (${production.length} indexed locations)`,
    ...items.map(({ file: source, line: row, kind }) => `- ${source}:${row} (${kind})`),
    ...pageNotes(page),
    ...(implementations.length ? ["", `Implementations reported by Roslyn (${implementations.length})`, ...implementations.slice(0, 6).map((item) => `- ${item.file}:${item.line}:${item.column}`)] : []),
    "",
    `Related tests (${tests.size}; file-level links may cover other exports)`,
    ...shownTests.map((test) => `- ${test.file} (${test.reason}; ${test.covers.join(", ")})`),
    ...(tests.size > shownTests.length ? [`- ${tests.size - shownTests.length} more. Use block_context for the test list.`] : []),
    ...warnings.map((warning) => `> ${warning}`),
    "",
    `Static references may be incomplete.${block ? ` Use block_context with block "${block}" for the wider scope.` : ""}`,
  ].join("\n");
  const columnOfDefinition = "column" in definition ? definition.column : undefined;
  return { text, structured: {
    status: "ok", symbol: name, definition: { file: definition.file, line: definition.line ?? null, column: columnOfDefinition, block },
    signatures, references: items, page, tests: shownTests, testsTotal: tests.size,
    implementations: implementations.slice(0, 6), implementationsTotal: implementations.length, warnings,
  } };
}

function symbolNameAt(root: string, location: Location): string | undefined {
  const line = fs.readFileSync(path.join(root, location.file), "utf8").split(/\r?\n/)[location.line - 1];
  return line?.slice((location.column ?? 1) - 1).match(/^@?[\p{L}_][\p{L}\p{N}_]*/u)?.[0];
}

function indexedReferences(analysis: Analysis, symbol: string, file: string, isExport: boolean): Reference[] {
  const referenceUses = analysis.callSites
    .filter((site) => site.symbol === symbol && site.targetFile === file)
    .map(({ file, line, column, match, via }) => ({ file, line, column, kind: via === "http" ? `http (${match})` : match === "certain" ? "reference" : `reference (${match})` }));
  if (!isExport) return referenceUses;
  const reader = exportReferenceReader({
    analysis,
    read(source) {
      try { return fs.readFileSync(path.join(analysis.root, source), "utf8"); }
      catch { return undefined; }
    },
  });
  const uses = findCallers(analysis, { symbol, file, includeSameBlock: true });
  return [
    ...reader.references(file, symbol),
    ...uses.sites.map(({ file, line, column, match }) => ({ file, line, column, kind: match === "certain" ? "reference" : `reference (${match})` })),
  ];
}
