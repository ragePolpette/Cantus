import path from "node:path";
import { createRequire } from "node:module";
import type * as TS from "@typescript/typescript6";
import { findWorkspacePackages, matchNote, normalizeInclude, type Analysis, type CallSite } from "./analyze.js";
import { createResolver, toPosix } from "./resolve.js";
import { readSourceText } from "./text-cache.js";
import { pageNotes, pageRows } from "./page.js";
import type { ArchModel } from "../model/index.js";

type Direction = "callers" | "callees";
type Node = { id: string; file: string; name?: string; line?: number; column?: number };
type Position = { file: string; line: number; column: number };
type Edge = { from: string; to: string; line: number; column: number; site?: CallSite };
type Graph = { nodes: Map<string, Node>; incoming: Map<string, Edge[]>; outgoing: Map<string, Edge[]> };
type SymbolGraph = Graph & { aliases: Array<{ file: string; name: string; id: string }> };

export interface CallTreeQuery {
  file?: string;
  symbol?: string;
  line?: number;
  direction: Direction | "both";
  depth?: number;
  offset: number;
  limit: number;
}

const symbolCache = new WeakMap<Analysis, SymbolGraph>();
const fileCache = new WeakMap<Analysis, Graph>();
const typescript = () => createRequire(import.meta.url)("@typescript/typescript6") as typeof TS;

function makeGraph<T extends Map<string, Node>>(nodes: T, edges: Edge[]): Graph & { nodes: T } {
  const incoming = new Map<string, Edge[]>();
  const outgoing = new Map<string, Edge[]>();
  for (const edge of edges) {
    if (!incoming.has(edge.to)) incoming.set(edge.to, []);
    if (!outgoing.has(edge.from)) outgoing.set(edge.from, []);
    incoming.get(edge.to)!.push(edge);
    outgoing.get(edge.from)!.push(edge);
  }
  return { nodes, incoming, outgoing };
}

function fileGraph(analysis: Analysis): Graph {
  const nodes = new Map(Object.keys(analysis.fileTokens).map((file) => [file, { id: file, file }]));
  const edges = analysis.callSites
    .filter((site) => nodes.has(site.file) && nodes.has(site.targetFile))
    .map((site) => ({ from: site.file, to: site.targetFile, line: site.line, column: site.column, site }));
  return makeGraph(nodes, edges);
}

function symbolGraph(analysis: Analysis, model?: ArchModel, position?: Position): SymbolGraph & { selected?: Node } {
  const ts = typescript();
  const extensions = new Map<string, TS.Extension>([
    [".ts", ts.Extension.Ts], [".tsx", ts.Extension.Tsx], [".mts", ts.Extension.Mts], [".cts", ts.Extension.Cts],
    [".js", ts.Extension.Js], [".jsx", ts.Extension.Jsx], [".mjs", ts.Extension.Mjs], [".cjs", ts.Extension.Cjs],
  ]);
  const minified = new Set(analysis.minifiedFiles);
  const files = new Set(Object.keys(analysis.fileTokens).filter((file) => extensions.has(path.extname(file)) && !minified.has(file)));
  const relative = (file: string) => toPosix(path.relative(analysis.root, file));
  const options: TS.CompilerOptions = {
    allowJs: true, noLib: true, types: [], noEmit: true, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve, moduleDetection: ts.ModuleDetectionKind.Force,
    target: ts.ScriptTarget.Latest,
  };
  const host = ts.createCompilerHost(options);
  const packages = findWorkspacePackages(analysis.root, model?.analysis?.exclude ?? [], () => {}, normalizeInclude(model?.analysis?.include));
  const resolve = createResolver(analysis.root, files, packages);
  host.readFile = (file) => files.has(relative(file)) ? readSourceText(file) : undefined;
  host.getSourceFile = (file, languageVersion) => {
    const source = host.readFile(file);
    return source === undefined ? undefined : ts.createSourceFile(file, source, languageVersion, true);
  };
  host.getCurrentDirectory = () => analysis.root;
  host.resolveModuleNameLiterals = (names, containingFile) => names.map(({ text }) => {
    const result = resolve(text, relative(containingFile));
    if (result.kind !== "internal") return { resolvedModule: undefined };
    return { resolvedModule: { resolvedFileName: path.join(analysis.root, result.file), extension: extensions.get(path.extname(result.file))! } };
  });
  const program = ts.createProgram([...files].sort().map((file) => path.join(analysis.root, file)), options, host);
  const checker = program.getTypeChecker();
  const nodes = new Map<string, Node>();
  const edges: Edge[] = [];
  const aliases: SymbolGraph["aliases"] = [];

  const location = (node: TS.Node) => {
    const source = node.getSourceFile();
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    return { line: line + 1, column: character + 1 };
  };
  const remember = (declaration: TS.Node, name: string): Node => {
    const source = declaration.getSourceFile();
    const file = relative(source.fileName);
    const id = `${file}:${declaration.getStart(source)}:${declaration.kind}`;
    const existing = nodes.get(id);
    if (existing) return existing;
    const namedDeclaration = "name" in declaration && declaration.name && typeof declaration.name === "object" ? declaration.name as TS.Node : declaration;
    const start = location(declaration);
    const namePosition = location(namedDeclaration);
    const node = { id, file, name, line: start.line, column: namePosition.line === start.line ? namePosition.column : start.column };
    nodes.set(id, node);
    return node;
  };
  const named = (node?: TS.Node): string | undefined =>
    node && (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteral(node)) ? node.text : undefined;
  const nameOf = (node: TS.SignatureDeclaration): string => {
    const name = named(node.name);
    const parent = node.parent;
    if (ts.isConstructorDeclaration(node)) return `${named(node.parent.name) ?? "<class>"}.constructor`;
    if (name && (ts.isClassLike(parent) || ts.isInterfaceDeclaration(parent))) return `${named(parent.name) ?? "<type>"}.${name}`;
    return name ?? (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent) ? named(parent.name) : undefined)
      ?? (ts.isExportAssignment(parent) ? "default" : "<anonymous>");
  };
  const unalias = (symbol?: TS.Symbol): TS.Symbol | undefined =>
    symbol && (symbol.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol) : symbol;

  const callable = (declaration?: TS.Declaration): TS.Node | undefined => {
    if (!declaration || !files.has(relative(declaration.getSourceFile().fileName))) return undefined;
    if (ts.isClassLike(declaration)) {
      return declaration.members.find((member) => ts.isConstructorDeclaration(member) && member.body) ?? declaration;
    }
    if (ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration) || ts.isPropertyDeclaration(declaration)) {
      const initializer = declaration.initializer;
      if (initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) return initializer;
    }
    if (ts.isConstructorDeclaration(declaration)) {
      return declaration.parent.members.find((member) => ts.isConstructorDeclaration(member) && member.body) ?? declaration;
    }
    if (!ts.isFunctionLike(declaration)) return undefined;
    // Resolve the implementation even when an overload signature was selected.
    const symbol = declaration.name ? checker.getSymbolAtLocation(declaration.name) : undefined;
    return symbol?.declarations?.find((item) => ts.isFunctionLike(item) && "body" in item && item.body) ?? declaration;
  };
  const canonical = (declaration?: TS.Declaration): Node | undefined => {
    const node = callable(declaration);
    if (!node) return undefined;
    if (ts.isClassLike(node)) return remember(node, named(node.name) ?? "<class>");
    if (ts.isFunctionLike(node)) return remember(node, nameOf(node));
    return undefined;
  };
  const atSite = (file: string, line: number, column: number) => `${file}\0${line}\0${column}`;
  const endpointFiles = new Map<string, string[]>();
  const endpoints = new Map(analysis.endpoints.map((endpoint) => {
    const id = `http:${endpoint.file}:${endpoint.line}:${endpoint.handler}`;
    const node = { id, file: endpoint.file, name: endpoint.handler, line: endpoint.line, column: endpointColumn(analysis.root, endpoint, endpointFiles) };
    nodes.set(id, node);
    return [id, node];
  }));
  const httpSites = new Map<string, CallSite[]>();
  for (const site of analysis.callSites) {
    if (site.via !== "http") continue;
    const key = atSite(site.file, site.line, site.column);
    const group = httpSites.get(key) ?? [];
    group.push(site);
    httpSites.set(key, group);
  }
  const httpEdges = new Map<string, Edge[]>();
  for (const call of analysis.httpCalls) {
    const key = atSite(call.file, call.line, call.column);
    const sites = httpSites.get(key);
    if (!sites) continue;
    const targets = (call.handlers ?? []).flatMap((handler) => {
      const to = `http:${handler.file}:${handler.line}:${handler.handler}`;
      const site = sites.find((item) => item.targetFile === handler.file && item.symbol === handler.handler);
      return site && endpoints.has(to) ? [{ from: "", to, line: call.line, column: call.column, site }] : [];
    });
    if (targets.length) httpEdges.set(key, [...(httpEdges.get(key) ?? []), ...targets]);
  }
  const visit = (node: TS.Node, owner: Node): void => {
    if (ts.isFunctionLike(node)) {
      const scope = canonical(node);
      ts.forEachChild(node, (child) => visit(child, scope ?? owner));
      return;
    }
    if (ts.isClassLike(node)) canonical(node);
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const signature = checker.getResolvedSignature(node);
      const symbol = unalias(checker.getSymbolAtLocation(node.expression));
      const target = canonical(signature?.declaration) ?? canonical(symbol?.valueDeclaration);
      if (target) edges.push({ from: owner.id, to: target.id, ...location(node.expression) });
      const { line, column } = location(node);
      for (const edge of httpEdges.get(atSite(owner.file, line, column)) ?? []) edges.push({ ...edge, from: owner.id });
    }
    ts.forEachChild(node, (child) => visit(child, owner));
  };
  for (const source of program.getSourceFiles()) {
    const file = relative(source.fileName);
    visit(source, remember(source, "<module>"));
    const module = checker.getSymbolAtLocation(source);
    if (!module) continue;
    for (const exported of checker.getExportsOfModule(module)) {
      const declaration = unalias(exported)?.valueDeclaration;
      const target = canonical(declaration);
      if (target) aliases.push({ file, name: exported.name, id: target.id });
    }
  }
  let selected: Node | undefined;
  if (position) {
    const source = program.getSourceFile(path.join(analysis.root, position.file));
    if (source) {
      const starts = source.getLineStarts();
      const start = starts[position.line - 1];
      const offset = start === undefined ? -1 : start + position.column - 1;
      const end = starts[position.line] ?? source.end + 1;
      if (start !== undefined && offset >= start && offset < end) {
        const innermost = (node: TS.Node): TS.Node => {
          const child = ts.forEachChild(node, (part) => part.getStart(source) <= offset && offset < part.end ? part : undefined);
          return child ? innermost(child) : node;
        };
        const target = innermost(source);
        const binding = unalias(checker.getSymbolAtLocation(target));
        const declaration = binding?.valueDeclaration ?? binding?.declarations?.[0];
        if (declaration && binding && files.has(relative(declaration.getSourceFile().fileName))) {
          selected = canonical(declaration) ?? remember(declaration, binding.name);
        }
      }
    }
  }
  return { ...makeGraph(nodes, edges), aliases, selected };
}

type PositionedSymbol = { name: string; file: string; line: number; column?: number; calls: Array<Position & { kind: string }> };
const positionCache = new WeakMap<Analysis, Map<string, PositionedSymbol>>();

export function symbolAtPosition(analysis: Analysis, position: Position, model?: ArchModel): PositionedSymbol {
  const positions = positionCache.get(analysis) ?? new Map<string, PositionedSymbol>();
  const key = `${position.file}:${position.line}:${position.column}`;
  const cached = positions.get(key);
  if (cached) return cached;
  const built = symbolGraph(analysis, model, position);
  // A later symbol query can reuse the graph without holding the compiler program in memory.
  symbolCache.set(analysis, built);
  const target = built.selected;
  if (!target?.name || !target.line) throw new Error(`No indexed JavaScript or TypeScript declaration at ${position.file}:${position.line}:${position.column}.`);
  const calls = (built.incoming.get(target.id) ?? []).map(({ from, line, column }) => ({ file: built.nodes.get(from)!.file, line, column, kind: "resolved-call" }));
  const answer = { name: target.name, file: target.file, line: target.line, column: target.column, calls };
  if (positions.size >= 32) positions.delete(positions.keys().next().value!);
  positions.set(key, answer);
  positionCache.set(analysis, positions);
  return answer;
}

function endpointColumn(root: string, endpoint: Analysis["endpoints"][number], files: Map<string, string[]>): number | undefined {
  try {
    let source = files.get(endpoint.file);
    if (!source) {
      source = readSourceText(path.join(root, endpoint.file)).split(/\r?\n/);
      files.set(endpoint.file, source);
    }
    const line = source[endpoint.line - 1];
    const shortName = endpoint.handler.split(".").at(-1)?.replace(/[^\p{L}\p{N}_]/gu, "");
    if (!shortName || !line) return undefined;
    const match = new RegExp(`\\b${shortName}\\s*\\(`).exec(line);
    return match ? match.index + 1 : undefined;
  } catch {
    return undefined;
  }
}

function selectSymbol(graph: SymbolGraph, symbol: string, file?: string, line?: number): Node {
  const matches = new Map<string, Node>();
  for (const node of graph.nodes.values()) {
    if (file && node.file !== file) continue;
    if (node.name === symbol || node.name === `${symbol}.constructor`) matches.set(node.id, node);
  }
  for (const alias of graph.aliases) {
    if ((!file || alias.file === file) && alias.name === symbol) matches.set(alias.id, graph.nodes.get(alias.id)!);
  }
  const candidates = [...matches.values()].filter((node) => !line || line === node.line);
  if (candidates.length === 1) return candidates[0];
  const target = `${symbol}${file ? ` in ${file}` : ""}${line ? ` at line ${line}` : ""}`;
  if (candidates.length === 0) throw new Error(`No indexed JavaScript or TypeScript callable or HTTP handler matches ${target}. Pass a file alone for indexed references between files.`);
  const locations = candidates.slice(0, 10).map((node) => `${node.file}:${node.line}`).join(", ");
  throw new Error(`Several callables match ${target}: ${locations}. Pass file and, if needed, line.`);
}

function traverse(graph: Graph, root: string, direction: Direction, maxDepth = Infinity) {
  const queue = [root];
  const depth = new Map([[root, 0]]);
  const rows: Array<{ direction: Direction; depth: number; edge: Edge }> = [];
  const adjacent = direction === "callers" ? graph.incoming : graph.outgoing;
  for (const node of queue) {
    const distance = depth.get(node)!;
    if (distance >= maxDepth) continue;
    for (const edge of adjacent.get(node) ?? []) {
      rows.push({ direction, depth: distance + 1, edge });
      const next = direction === "callers" ? edge.from : edge.to;
      if (depth.has(next)) continue;
      depth.set(next, distance + 1);
      queue.push(next);
    }
  }
  return rows;
}

export function callTreePage(analysis: Analysis, query: CallTreeQuery, model?: ArchModel, fingerprint?: string) {
  let graph: Graph;
  let root: Node | undefined;
  if (query.symbol) {
    let symbols = symbolCache.get(analysis);
    if (!symbols) {
      symbols = symbolGraph(analysis, model);
      symbolCache.set(analysis, symbols);
    }
    graph = symbols;
    root = selectSymbol(symbols, query.symbol, query.file, query.line);
  } else {
    if (!query.file) throw new Error("Pass a symbol or a file.");
    graph = fileCache.get(analysis) ?? fileGraph(analysis);
    fileCache.set(analysis, graph);
    root = graph.nodes.get(query.file);
    if (!root) throw new Error(`File "${query.file}" has no analysis in this project.`);
  }
  const directions: Direction[] = query.direction === "both" ? ["callers", "callees"] : [query.direction];
  const rows = directions.flatMap((direction) => traverse(graph, root.id, direction, query.depth));
  const label = (node: Node) => node.name ? `${node.name} (${node.file}:${node.line})` : node.file;
  const header = [
    `# ${query.symbol ? "Static call graph" : "Indexed file references"} for ${label(root)}`,
    query.symbol
      ? "JS/TS calls resolved to declarations and indexed HTTP links to handlers. HTTP edges are inferred from routes. Calls inside backend handlers and dynamic targets can be absent."
      : "Edges are indexed uses between files, including references such as types and links. Paths through files do not establish which function invoked the next one.",
    `Direction: ${query.direction}. Depth: ${query.depth ?? "unlimited"}.${fingerprint ? ` Snapshot: ${fingerprint}.` : ""}`,
  ];
  if (query.offset > 0 && query.offset >= rows.length) throw new Error(`Offset ${query.offset} is outside the graph's ${rows.length} edges.`);
  const rowsWithNodes = rows.map(({ direction, depth, edge }) => ({
    direction, depth, from: graph.nodes.get(edge.from)!, to: graph.nodes.get(edge.to)!,
    line: edge.line, column: edge.column, via: edge.site?.via ?? "call",
    match: edge.site?.match ?? "certain", symbol: edge.site?.symbol,
  }));
  const { items, page } = pageRows(rowsWithNodes, query.offset, query.limit);
  const lines = items.map(({ direction, depth, from, to, line, column, via, match, symbol }) => {
    const detail = via === "call" ? "" : ` (${via}, ${symbol})${matchNote({ match })}`;
    return `- ${direction} depth ${depth}: ${label(from)} → ${label(to)} at ${from.file}:${line}:${column}${detail}`;
  });
  const end = page.nextOffset ?? rows.length;
  const summary = rows.length > 0 ? `Edges ${page.offset + 1}–${end} of ${rows.length}.` : "No indexed edges in this direction.";
  return { text: [...header, summary, ...lines, ...pageNotes(page)].join("\n"), structured: { root, items, page } };
}

export function renderCallTree(analysis: Analysis, query: CallTreeQuery, model?: ArchModel, fingerprint?: string): string {
  return callTreePage(analysis, query, model, fingerprint).text;
}
