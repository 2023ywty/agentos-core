import type {
  ArtifactQuoteMismatch,
  BlindReviewRecord,
  EvalCheckResult,
  EvalCheckSpec,
} from '../domain/types.js';
import type { GitLedger } from '../workspace/git-ledger.js';

const KNOWN_FILE_EXTS = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs',
  'json', 'jsonc', 'md', 'mdx', 'txt', 'rst',
  'css', 'scss', 'less', 'html', 'htm', 'svg', 'xml',
  'yml', 'yaml', 'toml', 'ini', 'conf', 'cfg', 'env',
  'sql', 'prisma', 'graphql', 'gql', 'proto',
  'py', 'pyi', 'go', 'rs', 'java', 'kt', 'rb', 'php', 'cs', 'c', 'h', 'cpp', 'hpp',
  'sh', 'bash', 'zsh', 'ps1', 'psm1', 'cmd', 'bat',
  'lock', 'dockerfile', 'gitignore', 'gitattributes', 'npmrc', 'editorconfig',
  'vue', 'svelte', 'astro', 'wasm', 'csv', 'tsv',
]);

const KNOWN_ROOT_FILENAMES = new Set([
  'README', 'README.md', 'LICENSE', 'CHANGELOG.md', 'Makefile', 'Dockerfile',
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock',
  'tsconfig.json', '.gitignore', '.gitattributes', '.env.example',
]);

const COMMON_REPO_PREFIXES = [
  'src/', 'test/', 'tests/', '__tests__/', 'spec/', 'docs/', 'doc/',
  'scripts/', 'lib/', 'app/', 'apps/', 'packages/', 'public/', 'assets/',
  'config/', 'migrations/', 'prisma/', 'cmd/', 'internal/', 'pkg/', '.github/',
];

const MIME_PREFIXES = new Set([
  'text', 'application', 'image', 'audio', 'video', 'font', 'multipart', 'message',
]);

const DEFAULT_MIN_CHARS = 40;
const DEFAULT_MIN_HEADINGS = 1;
const DEFAULT_MAX_PATHS = 80;
const DEFAULT_MAX_QUOTES = 30;
const DEFAULT_CONTEXT_RADIUS = 1;
const DEFAULT_MAX_SOURCE_BYTES = 512 * 1024;

/**
 * Ensures Goal `artifact` nodes & `reportOnly` runs always carry default deterministic
 * lightweight checks (`artifact_min_structure` + `artifact_paths_exist`) per Decision D4,
 * preserving any user-supplied thresholds or enhanced checks like `artifact_quotes_match`.
 */
export function buildDefaultArtifactChecks(existingChecks: readonly EvalCheckSpec[]): EvalCheckSpec[] {
  const out: EvalCheckSpec[] = [...existingChecks];
  if (!out.some((c) => c.kind === 'artifact_min_structure')) {
    out.push({ kind: 'artifact_min_structure' });
  }
  if (!out.some((c) => c.kind === 'artifact_paths_exist')) {
    out.push({ kind: 'artifact_paths_exist' });
  }
  return out;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function parseFenceMarker(line: string): { char: '`' | '~'; length: number; info: string } | null {
  const m = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
  if (!m) return null;
  const seq = m[1]!;
  const char = seq[0] as '`' | '~';
  const info = m[2]!.trim();
  // CommonMark: backtick info strings cannot contain backticks (prevents inline triple-backtick spans matching as fences).
  if (char === '`' && info.includes('`')) return null;
  return { char, length: seq.length, info };
}

function isClosingFence(line: string, open: { char: '`' | '~'; length: number }): boolean {
  const m = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
  if (!m) return false;
  const seq = m[1]!;
  return seq[0] === open.char && seq.length >= open.length;
}

export function verifyArtifactMinStructure(
  artifactText: string,
  spec: Extract<EvalCheckSpec, { kind: 'artifact_min_structure' }>,
): EvalCheckResult {
  const minChars = typeof spec.minChars === 'number' && spec.minChars >= 0 ? Math.trunc(spec.minChars) : DEFAULT_MIN_CHARS;
  const minHeadings = typeof spec.minHeadings === 'number' && spec.minHeadings >= 0 ? Math.trunc(spec.minHeadings) : DEFAULT_MIN_HEADINGS;
  const requireClosedFences = spec.requireClosedFences !== false;

  const normalized = normalizeNewlines(artifactText ?? '').trim();
  const issues: string[] = [];

  if (normalized.length < minChars) {
    issues.push(`length ${normalized.length} < minChars ${minChars}`);
  }

  let headingCount = 0;
  let openFence: { char: '`' | '~'; length: number } | null = null;
  for (const line of normalized.split('\n')) {
    if (openFence) {
      if (isClosingFence(line, openFence)) openFence = null;
      continue;
    }
    const fence = parseFenceMarker(line);
    if (fence) {
      openFence = { char: fence.char, length: fence.length };
      continue;
    }
    if (/^\s{0,3}#{1,6}\s+\S/.test(line)) {
      headingCount += 1;
    }
  }

  if (headingCount < minHeadings) {
    issues.push(`headings ${headingCount} < minHeadings ${minHeadings}`);
  }
  if (requireClosedFences && openFence !== null) {
    issues.push(`unclosed code fence (${openFence.char.repeat(openFence.length)}) — possible truncated report`);
  }

  const passed = issues.length === 0;
  return {
    kind: 'artifact_min_structure',
    passed,
    detail: passed
      ? `Markdown structure OK (${normalized.length} chars, ${headingCount} heading(s), fences closed)`
      : `Artifact structure failed: ${issues.join('; ')}`,
    evidenceSource: 'client-executed',
  };
}

function stripFencedBlocks(markdown: string): string {
  const lines = normalizeNewlines(markdown).split('\n');
  const kept: string[] = [];
  let openFence: { char: '`' | '~'; length: number } | null = null;
  for (const line of lines) {
    if (openFence) {
      if (isClosingFence(line, openFence)) openFence = null;
      continue;
    }
    const fence = parseFenceMarker(line);
    if (fence) {
      openFence = { char: fence.char, length: fence.length };
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n');
}

export function parseRepoPathWithLine(rawToken: string): { path: string; lineHint: number | null } | null {
  let s = rawToken.trim().replace(/^['"`(]+|[.,;:'"`)]+$/g, '');
  if (!s || s.length < 2 || s.length > 260) return null;
  if (/\s/.test(s)) return null;
  if (/^[a-zA-Z]+:\/\//.test(s) || s.startsWith('mailto:') || s.startsWith('data:') || s.startsWith('node:')) {
    return null;
  }
  if (/^[#\-~$@]/.test(s) || /^[a-zA-Z]:[/\\]/.test(s)) return null;
  if (/[<>*?{}|\0]/.test(s)) return null;
  if (s.startsWith('/api/') || s.startsWith('/js/') || s.startsWith('//')) return null;

  let lineHint: number | null = null;
  const hashLine = s.match(/#L(\d+)(?:-L?\d+)?$/i);
  if (hashLine) {
    lineHint = Number(hashLine[1]);
    s = s.slice(0, hashLine.index);
  } else {
    const hashIdx = s.indexOf('#');
    if (hashIdx > 0) s = s.slice(0, hashIdx);
  }

  const colonLine = s.match(/:(\d+)(?:-\d+)?(?::\d+)?$/);
  if (colonLine) {
    if (lineHint === null) lineHint = Number(colonLine[1]);
    s = s.slice(0, colonLine.index);
  }

  // Strip query string if link-like
  const qIdx = s.indexOf('?');
  if (qIdx > 0) s = s.slice(0, qIdx);

  s = s.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!s || s.startsWith('/') || s.includes('..') || s.includes('//') || s.includes(':')) return null;
  if (!/^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*\/?$/.test(s)) return null;

  const isDir = s.endsWith('/');
  const clean = isDir ? s.slice(0, -1) : s;
  const segments = clean.split('/');
  const first = segments[0]!;
  const last = segments[segments.length - 1]!;

  if (segments.length === 2 && MIME_PREFIXES.has(first.toLowerCase()) && !last.includes('.')) {
    return null;
  }
  if (segments.every((seg) => /^\d+$/.test(seg))) return null;

  if (isDir) {
    const hasKnownPrefix = COMMON_REPO_PREFIXES.some((pref) => s.startsWith(pref));
    if (!hasKnownPrefix && segments.length < 2) return null;
    return { path: s, lineHint };
  }

  if (segments.length === 1) {
    if (KNOWN_ROOT_FILENAMES.has(last)) return { path: clean, lineHint };
    const dot = last.lastIndexOf('.');
    if (dot <= 0 || dot === last.length - 1) return null;
    const ext = last.slice(dot + 1).toLowerCase();
    // Avoid mistaking versions (`v2.0`) or prose identifiers (`run.ts` vs `foo.bar`) — require known file ext.
    if (!KNOWN_FILE_EXTS.has(ext)) return null;
    return { path: clean, lineHint };
  }

  const dot = last.lastIndexOf('.');
  const ext = dot > 0 && dot < last.length - 1 ? last.slice(dot + 1).toLowerCase() : '';
  const hasKnownPrefix = COMMON_REPO_PREFIXES.some((pref) => clean.startsWith(pref));
  if (ext && KNOWN_FILE_EXTS.has(ext)) {
    return { path: clean, lineHint };
  }
  if (hasKnownPrefix && KNOWN_ROOT_FILENAMES.has(last)) {
    return { path: clean, lineHint };
  }
  return null;
}

function globToRegex(pattern: string): RegExp {
  const norm = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const escaped = norm.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

function matchesAnyIgnore(relPath: string, patterns: readonly string[]): boolean {
  for (const raw of patterns) {
    const p = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
    if (!p) continue;
    if (p.includes('*')) {
      if (globToRegex(p).test(relPath)) return true;
    } else if (p.endsWith('/')) {
      if (relPath === p || relPath.startsWith(p)) return true;
    } else if (relPath === p || relPath.startsWith(`${p}/`)) {
      return true;
    }
  }
  return false;
}

export function extractCitedRepoPaths(
  markdown: string,
  maxPaths = DEFAULT_MAX_PATHS,
  ignorePatterns: readonly string[] = [],
): { paths: string[]; partial: boolean } {
  const body = stripFencedBlocks(markdown ?? '');
  const cap = Math.max(1, Math.min(500, Math.trunc(maxPaths)));
  const seen = new Set<string>();
  const out: string[] = [];
  let partial = false;

  const pushCandidate = (raw: string) => {
    const parsed = parseRepoPathWithLine(raw);
    if (!parsed) return;
    if (matchesAnyIgnore(parsed.path, ignorePatterns)) return;
    if (seen.has(parsed.path)) return;
    if (out.length >= cap) {
      partial = true;
      return;
    }
    seen.add(parsed.path);
    out.push(parsed.path);
  };

  // Inline code spans (excluding triple backticks)
  const codeRe = /(?<!`)`([^`\n]{2,260})`(?!`)/g;
  let m: RegExpExecArray | null;
  while ((m = codeRe.exec(body)) !== null) {
    pushCandidate(m[1]!);
  }

  // Markdown links [label](target)
  const linkRe = /\[[^\]]*\]\(([^)\n]{2,260})\)/g;
  while ((m = linkRe.exec(body)) !== null) {
    pushCandidate(m[1]!);
  }

  return { paths: out, partial };
}

export function verifyArtifactPathsExist(
  artifactText: string,
  treeEntries: ReadonlyMap<string, string>,
  spec: Extract<EvalCheckSpec, { kind: 'artifact_paths_exist' }>,
): EvalCheckResult {
  const maxPaths = spec.maxPaths ?? DEFAULT_MAX_PATHS;
  const { paths, partial } = extractCitedRepoPaths(artifactText, maxPaths, spec.ignorePatterns ?? []);

  if (paths.length === 0) {
    const requireOne = spec.requireAtLeastOnePath === true;
    return {
      kind: 'artifact_paths_exist',
      passed: !requireOne,
      detail: requireOne
        ? 'No repository paths cited in artifact (requireAtLeastOnePath=true)'
        : '0 repository paths cited (no missing paths)',
      evidenceSource: 'client-executed',
      meta: { citedPathsCount: 0, missingPaths: [], partial },
    };
  }

  let keysCache: string[] | null = null;
  const dirExists = (prefix: string): boolean => {
    if (!keysCache) keysCache = [...treeEntries.keys()];
    return keysCache.some((k) => k.startsWith(prefix));
  };

  const missing: string[] = [];
  for (const p of paths) {
    if (p.endsWith('/')) {
      if (!dirExists(p)) missing.push(p);
    } else if (!treeEntries.has(p) && !dirExists(`${p}/`)) {
      missing.push(p);
    }
  }

  const passed = missing.length === 0;
  const partialNote = partial ? ` [partial: capped at ${maxPaths} paths]` : '';
  return {
    kind: 'artifact_paths_exist',
    passed,
    detail: passed
      ? `All ${paths.length} cited repository path(s) exist in snapshot${partialNote}`
      : `Missing repo path(s) in snapshot (${missing.length}/${paths.length}): ${missing.slice(0, 12).join(', ')}${missing.length > 12 ? ` (+${missing.length - 12} more)` : ''}${partialNote}`,
    evidenceSource: 'client-executed',
    meta: { citedPathsCount: paths.length, missingPaths: missing, partial },
  };
}

interface AttributedQuote {
  path: string;
  lineHint: number | null;
  quote: string;
}

function parseSourceFromFenceInfo(info: string): { path: string; lineHint: number | null; skipDiff: boolean } | null {
  if (!info) return null;
  const parts = info.split(/\s+/).filter(Boolean);
  const first = parts[0]!.toLowerCase();
  if (first === 'diff' || first === 'patch') {
    return { path: '', lineHint: null, skipDiff: true };
  }
  for (const token of parts) {
    const kv = token.match(/^(?:path|file|source|src)=(.+)$/i);
    if (kv) {
      const p = parseRepoPathWithLine(kv[1]!);
      if (p && !p.path.endsWith('/')) return { ...p, skipDiff: false };
    }
    // `ts:src/foo.ts:10-20`
    const langColon = token.match(/^[a-zA-Z0-9_-]{1,16}:(.+)$/);
    if (langColon) {
      const p = parseRepoPathWithLine(langColon[1]!);
      if (p && !p.path.endsWith('/')) return { ...p, skipDiff: false };
    }
    const direct = parseRepoPathWithLine(token);
    if (direct && !direct.path.endsWith('/')) return { ...direct, skipDiff: false };
  }
  return null;
}

function parseSourceFromContextLine(line: string | undefined): { path: string; lineHint: number | null } | null {
  if (!line) return null;
  const trimmed = line.trim();
  if (!trimmed) return null;

  // Match explicit `Source: \`path\``, `File: \`path\``, `来源：\`path\``, or standalone `` `path[:line]`: ``
  const labeled = trimmed.match(
    /^(?:[-*]\s+)?(?:\*\*)?(?:source|file|from|quote|ref|来源|文件|引用)(?:\*\*)?\s*[:：]\s*`?([^`\s]+)`?/i,
  );
  if (labeled) {
    const p = parseRepoPathWithLine(labeled[1]!);
    if (p && !p.path.endsWith('/')) return p;
  }

  const standalone = trimmed.match(/^(?:[-*]\s+)?(?:\*\*)?`([^`\s]+)`(?:\*\*)?\s*[:：]?\s*$/);
  if (standalone) {
    const p = parseRepoPathWithLine(standalone[1]!);
    if (p && !p.path.endsWith('/')) return p;
  }

  return null;
}

export function extractSourceAttributedQuotes(
  markdown: string,
  maxQuotes = DEFAULT_MAX_QUOTES,
): { quotes: AttributedQuote[]; partial: boolean } {
  const lines = normalizeNewlines(markdown ?? '').split('\n');
  const cap = Math.max(1, Math.min(200, Math.trunc(maxQuotes)));
  const quotes: AttributedQuote[] = [];
  let partial = false;
  let lastNonEmptyLine: string | undefined;

  const pushQuote = (path: string, lineHint: number | null, rawLines: string[]) => {
    const body = rawLines.join('\n').replace(/^\n+|\n+$/g, '');
    if (body.replace(/\s+/g, '').length < 3) return;
    if (quotes.length >= cap) {
      partial = true;
      return;
    }
    quotes.push({ path, lineHint, quote: body });
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = parseFenceMarker(line);
    if (fence) {
      const fromInfo = parseSourceFromFenceInfo(fence.info);
      const fromPrev = fromInfo ? null : parseSourceFromContextLine(lastNonEmptyLine);
      const blockLines: string[] = [];
      i += 1;
      while (i < lines.length && !isClosingFence(lines[i]!, fence)) {
        blockLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1; // consume closing fence
      if (fromInfo && !fromInfo.skipDiff && fromInfo.path) {
        pushQuote(fromInfo.path, fromInfo.lineHint, blockLines);
      } else if (fromPrev) {
        pushQuote(fromPrev.path, fromPrev.lineHint, blockLines);
      }
      lastNonEmptyLine = undefined;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const fromPrev = parseSourceFromContextLine(lastNonEmptyLine);
      const bqLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        bqLines.push(lines[i]!.replace(/^\s*>\s?/, ''));
        i += 1;
      }
      let source = fromPrev;
      if (!source && bqLines.length >= 2) {
        const tail = bqLines[bqLines.length - 1]!.trim();
        const cite = tail.match(/^(?:--|—|-)\s*`?([^`\s]+)`?\s*$/);
        if (cite) {
          const parsed = parseRepoPathWithLine(cite[1]!);
          if (parsed && !parsed.path.endsWith('/')) {
            source = parsed;
            bqLines.pop();
          }
        }
      }
      if (source) {
        pushQuote(source.path, source.lineHint, bqLines);
      }
      lastNonEmptyLine = undefined;
      continue;
    }

    if (line.trim().length > 0) {
      lastNonEmptyLine = line;
    }
    i += 1;
  }

  return { quotes, partial };
}

function findAnchorLine(sourceLines: readonly string[], quote: string, lineHint: number | null): number {
  if (lineHint !== null && lineHint >= 1 && lineHint <= sourceLines.length) {
    return lineHint;
  }
  const probe = quote.split('\n').map((l) => l.trim()).find((l) => l.length >= 4) ?? quote.trim();
  const tokens = probe.split(/[^a-zA-Z0-9_]+/).filter((t) => t.length >= 3);
  if (tokens.length === 0) return 1;
  let bestLine = 1;
  let bestScore = 0;
  for (let idx = 0; idx < sourceLines.length; idx += 1) {
    const candidate = sourceLines[idx]!;
    let score = 0;
    for (const tok of tokens) {
      if (candidate.includes(tok)) score += tok.length;
    }
    if (score > bestScore) {
      bestScore = score;
      bestLine = idx + 1;
    }
  }
  return bestLine;
}

export function sliceNeighborLines(
  sourceText: string,
  anchorLine1Based: number,
  radius = DEFAULT_CONTEXT_RADIUS,
): Array<{ line: number; text: string }> {
  const lines = normalizeNewlines(sourceText).split('\n');
  if (lines.length === 0) return [];
  const clamped = Math.max(1, Math.min(lines.length, anchorLine1Based));
  const start = Math.max(1, clamped - radius);
  const end = Math.min(lines.length, clamped + radius);
  const out: Array<{ line: number; text: string }> = [];
  for (let ln = start; ln <= end; ln += 1) {
    out.push({ line: ln, text: lines[ln - 1]!.slice(0, 260) });
  }
  return out;
}

export async function verifyArtifactQuotesMatch(
  artifactText: string,
  ledger: GitLedger,
  workspaceRoot: string,
  treeSha: string,
  spec: Extract<EvalCheckSpec, { kind: 'artifact_quotes_match' }>,
): Promise<EvalCheckResult> {
  const maxQuotes = spec.maxQuotes ?? DEFAULT_MAX_QUOTES;
  const radius = Math.max(0, Math.min(5, Math.trunc(spec.contextRadius ?? DEFAULT_CONTEXT_RADIUS)));
  const maxSourceBytes = Math.max(1024, Math.min(4 * 1024 * 1024, Math.trunc(spec.maxSourceBytes ?? DEFAULT_MAX_SOURCE_BYTES)));

  const { quotes, partial: quotesCapped } = extractSourceAttributedQuotes(artifactText, maxQuotes);
  let partial = quotesCapped;

  if (quotes.length === 0) {
    return {
      kind: 'artifact_quotes_match',
      passed: true,
      detail: '0 source-attributed quotes found (skipped verbatim check)',
      evidenceSource: 'client-executed',
      meta: { checkedQuotesCount: 0, mismatches: [], partial },
    };
  }

  const fileCache = new Map<string, { text: string | null; truncated: boolean }>();
  const readSource = async (relPath: string) => {
    const cached = fileCache.get(relPath);
    if (cached) return cached;
    const raw = await ledger.readFileFromTree(workspaceRoot, treeSha, relPath);
    if (raw === null) {
      const entry = { text: null, truncated: false };
      fileCache.set(relPath, entry);
      return entry;
    }
    const buf = Buffer.from(raw, 'utf8');
    let text = raw;
    let truncated = false;
    if (buf.byteLength > maxSourceBytes) {
      text = buf.subarray(0, maxSourceBytes).toString('utf8');
      truncated = true;
      partial = true;
    }
    const entry = { text: normalizeNewlines(text), truncated };
    fileCache.set(relPath, entry);
    return entry;
  };

  const mismatches: ArtifactQuoteMismatch[] = [];
  for (const q of quotes) {
    const src = await readSource(q.path);
    const preview = q.quote.replace(/\s+/g, ' ').slice(0, 120);
    if (src.text === null) {
      mismatches.push({
        path: q.path,
        lineHint: q.lineHint,
        quotePreview: preview,
        reason: 'file_missing',
      });
      continue;
    }
    if (!src.text.includes(q.quote)) {
      const srcLines = src.text.split('\n');
      const anchor = findAnchorLine(srcLines, q.quote, q.lineHint);
      mismatches.push({
        path: q.path,
        lineHint: q.lineHint ?? anchor,
        quotePreview: preview,
        reason: src.truncated ? 'file_truncated_not_found' : 'quote_not_found',
        neighborLines: sliceNeighborLines(src.text, anchor, radius),
      });
    }
  }

  const passed = mismatches.length === 0;
  const partialNote = partial ? ' [partial: source or quote limit reached]' : '';
  const summaryParts = mismatches.slice(0, 4).map((mm) => {
    const loc = mm.lineHint ? `${mm.path}:${mm.lineHint}` : mm.path;
    const neighbor = mm.neighborLines && mm.neighborLines.length > 0
      ? ` | actual: ${mm.neighborLines.map((n) => `L${n.line}: ${n.text}`).join(' / ')}`
      : '';
    return `${loc} (${mm.reason}: "${mm.quotePreview.slice(0, 60)}"${neighbor})`;
  });

  return {
    kind: 'artifact_quotes_match',
    passed,
    detail: passed
      ? `All ${quotes.length} source-attributed quote(s) matched verbatim${partialNote}`
      : `Quote mismatch (${mismatches.length}/${quotes.length}): ${summaryParts.join('; ')}${partialNote}`,
    evidenceSource: 'client-executed',
    meta: { checkedQuotesCount: quotes.length, mismatches, partial },
  };
}

/**
 * Builds a source-grounded rework note (`how-agentic` §5.4): never asks an agent to perform
 * raw-less `self_check`. Re-reads `(i-1, i, i+1)` neighbor lines from the frozen Git snapshot
 * and explicitly labels any prior draft as an UNVERIFIED HYPOTHESIS (not evidence).
 */
export async function buildGroundedReworkNote(params: {
  headline: string;
  failureDetail: string;
  checkResults?: readonly EvalCheckResult[];
  blindReview?: BlindReviewRecord | null;
  ledger: GitLedger;
  workspaceRoot: string;
  treeSha: string | null;
  priorDraft?: string | null;
  maxChars?: number;
}): Promise<string> {
  const maxChars = params.maxChars ?? 6_000;
  const sections: string[] = [
    params.headline,
    `Failure summary: ${params.failureDetail}`,
  ];

  const excerpts: string[] = [];
  const seenRefs = new Set<string>();

  for (const res of params.checkResults ?? []) {
    if (res.passed) continue;
    if (res.meta?.mismatches) {
      for (const mm of res.meta.mismatches.slice(0, 5)) {
        const key = `${mm.path}:${mm.lineHint ?? 0}`;
        if (seenRefs.has(key)) continue;
        seenRefs.add(key);
        if (mm.neighborLines && mm.neighborLines.length > 0) {
          excerpts.push([
            `### Source Excerpt \`${mm.path}\` (around L${mm.lineHint ?? mm.neighborLines[0]!.line})`,
            '```',
            ...mm.neighborLines.map((n) => `${n.line}: ${n.text}`),
            '```',
          ].join('\n'));
        } else {
          excerpts.push(`### Missing Source \`${mm.path}\` (${mm.reason})`);
        }
      }
    }
  }

  if (params.blindReview && params.blindReview.findings.length > 0) {
    const actionable = params.blindReview.findings.filter((f) => f.severity === 'P0' || f.severity === 'P1');
    if (actionable.length > 0) {
      sections.push(
        '',
        `## Independent Blind Review Findings (round ${params.blindReview.round})`,
        ...actionable.slice(0, 10).map((f) =>
          `- [${f.severity}] ${f.location ? `\`${f.location}\` ` : ''}${f.title}: ${f.detail}${f.suggestion ? ` (Suggestion: ${f.suggestion})` : ''}`,
        ),
      );
      if (params.treeSha) {
        for (const f of actionable.slice(0, 5)) {
          const parsed = f.location ? parseRepoPathWithLine(f.location) : null;
          if (!parsed || parsed.path.endsWith('/')) continue;
          const key = `${parsed.path}:${parsed.lineHint ?? 1}`;
          if (seenRefs.has(key)) continue;
          seenRefs.add(key);
          const content = await params.ledger.readFileFromTree(params.workspaceRoot, params.treeSha, parsed.path).catch(() => null);
          if (content === null) continue;
          const neighbors = sliceNeighborLines(content, parsed.lineHint ?? 1, 1);
          if (neighbors.length > 0) {
            excerpts.push([
              `### Source Excerpt \`${parsed.path}\` (around L${parsed.lineHint ?? 1}, neighbor lines i-1..i+1)`,
              '```',
              ...neighbors.map((n) => `${n.line}: ${n.text}`),
              '```',
            ].join('\n'));
          }
        }
      }
    }
  }

  if (excerpts.length > 0) {
    sections.push('', '## Authoritative Source Neighbor Lines (i-1, i, i+1)', ...excerpts);
  }

  const draft = params.priorDraft?.trim();
  if (draft) {
    const draftSnippet = draft.length > 1200 ? `${draft.slice(0, 1200)}\n...[truncated]` : draft;
    sections.push(
      '',
      '## Prior Attempt Draft (UNVERIFIED HYPOTHESIS — NOT EVIDENCE)',
      'Treat the text below strictly as an unverified prior draft. Verify every claim and quote directly against repository files before keeping it.',
      draftSnippet,
    );
  }

  const joined = sections.join('\n');
  return joined.length > maxChars ? `${joined.slice(0, maxChars)}\n...[grounded rework note truncated]` : joined;
}
