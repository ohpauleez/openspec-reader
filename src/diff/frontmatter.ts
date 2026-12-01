/**
 * YAML front-matter parsing and canonicalized key-by-key diff.
 *
 * Canonicalization and key-by-key diff logic are adapted from difit
 * (https://github.com/yoshiko-pg/difit, MIT License, Copyright (c) 2025 @yoshiko-pg/difit,
 * src/client/utils/frontmatterDiff.ts).
 */

export type FrontmatterDiffStatus = 'added' | 'removed' | 'modified' | 'unchanged';

export interface FrontmatterDiffEntry {
  readonly key: string;
  readonly status: FrontmatterDiffStatus;
  readonly oldValue: unknown;
  readonly newValue: unknown;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/** Canonicalize values (sorted object keys, normalized dates) for semantic equality comparison. */
export function canonicalizeFrontmatterValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  if (typeof value === 'string' && ISO_DATE_RE.test(value.trim())) {
    const parsed = new Date(value.trim());
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeFrontmatterValue);
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    sorted[key] = canonicalizeFrontmatterValue(record[key]);
  }
  return sorted;
}

export function canonicalFrontmatterStringify(value: unknown): string {
  return JSON.stringify(canonicalizeFrontmatterValue(value));
}

/** Extract raw YAML front-matter block from Markdown source, preserving exact byte range. */
export function extractFrontmatterBlock(source: string): { readonly raw: string; readonly from: number; readonly to: number; readonly endLine: number } | null {
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const match = /^---\n([\s\S]*?)\n(?:---|\.\.\.)(?:\n|$)/.exec(normalized);
  if (!match) return null;
  return {
    raw: match[1],
    from: 0,
    to: match[0].length,
    endLine: match[0].split('\n').length,
  };
}

function parseScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'null' || trimmed === '~') return null;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return splitInlineList(inner).map(parseScalar);
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return {};
    const obj: Record<string, unknown> = {};
    for (const part of splitInlineList(inner)) {
      const colon = part.indexOf(':');
      if (colon > 0) obj[part.slice(0, colon).trim()] = parseScalar(part.slice(colon + 1));
    }
    return obj;
  }
  return trimmed;
}

function splitInlineList(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) { parts.push(text.slice(start, i).trim()); start = i + 1; }
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/** Deterministic, dependency-free parser for YAML front matter (scalars, arrays, nested maps). */
export function parseYamlFrontmatter(raw: string): Record<string, unknown> | null {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  let cursor = 0;

  function indentOf(line: string): number {
    let n = 0;
    while (n < line.length && line[n] === ' ') n++;
    return n;
  }

  function skipEmpty(): void {
    while (cursor < lines.length && (!lines[cursor].trim() || lines[cursor].trim().startsWith('#'))) cursor++;
  }

  function parseBlock(minIndent: number): unknown {
    skipEmpty();
    if (cursor >= lines.length) return null;
    const first = lines[cursor];
    const ind = indentOf(first);
    if (ind < minIndent) return null;
    if (first.slice(ind).startsWith('- ') || first.slice(ind) === '-') {
      const arr: unknown[] = [];
      while (cursor < lines.length) {
        skipEmpty();
        if (cursor >= lines.length) break;
        const line = lines[cursor];
        const li = indentOf(line);
        if (li !== ind) break;
        const rest = line.slice(li);
        if (!rest.startsWith('- ') && rest !== '-') break;
        const afterDash = rest.slice(1).trim();
        cursor++;
        if (afterDash) {
          const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(afterDash);
          if (kv) {
            const obj: Record<string, unknown> = { [kv[1]]: kv[2] ? parseScalar(kv[2]) : parseBlock(ind + 2) };
            // Read subsequent indented keys belonging to this list-item object
            while (cursor < lines.length) {
              skipEmpty();
              if (cursor >= lines.length) break;
              const sub = lines[cursor];
              const si = indentOf(sub);
              if (si <= ind) break;
              const subKv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(sub.slice(si));
              if (!subKv) break;
              cursor++;
              obj[subKv[1]] = subKv[2] ? parseScalar(subKv[2]) : parseBlock(si + 1);
            }
            arr.push(obj);
          } else {
            arr.push(parseScalar(afterDash));
          }
        } else {
          arr.push(parseBlock(ind + 1));
        }
      }
      return arr;
    }

    const obj: Record<string, unknown> = {};
    while (cursor < lines.length) {
      skipEmpty();
      if (cursor >= lines.length) break;
      const line = lines[cursor];
      const li = indentOf(line);
      if (li < minIndent) break;
      if (li > ind) break;
      const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line.slice(li));
      if (!kv) { cursor++; continue; }
      cursor++;
      const key = kv[1];
      const valText = kv[2].trim();
      if (valText === '|' || valText === '>') {
        const blockLines: string[] = [];
        const baseIndent = ind + 1;
        while (cursor < lines.length) {
          const bl = lines[cursor];
          if (bl.trim() && indentOf(bl) < baseIndent) break;
          blockLines.push(bl.trim());
          cursor++;
        }
        obj[key] = blockLines.join(valText === '|' ? '\n' : ' ').trim();
      } else if (valText) {
        obj[key] = parseScalar(valText);
      } else {
        obj[key] = parseBlock(li + 1);
      }
    }
    return obj;
  }

  const parsed = parseBlock(0);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

export function computeFrontmatterDiff(
  oldData: Record<string, unknown> | null,
  newData: Record<string, unknown> | null,
): FrontmatterDiffEntry[] {
  if (newData === null) {
    if (oldData === null) return [];
    return Object.keys(oldData).map((key) => ({ key, status: 'removed', oldValue: oldData[key], newValue: undefined }));
  }
  if (oldData === null) {
    return Object.keys(newData).map((key) => ({ key, status: 'added', oldValue: undefined, newValue: newData[key] }));
  }
  const entries: FrontmatterDiffEntry[] = [];
  for (const key of Object.keys(newData)) {
    if (!(key in oldData)) {
      entries.push({ key, status: 'added', oldValue: undefined, newValue: newData[key] });
      continue;
    }
    const oldValue = oldData[key];
    const newValue = newData[key];
    const status = canonicalFrontmatterStringify(oldValue) === canonicalFrontmatterStringify(newValue) ? 'unchanged' : 'modified';
    entries.push({ key, status, oldValue, newValue });
  }
  for (const key of Object.keys(oldData)) {
    if (!(key in newData)) {
      entries.push({ key, status: 'removed', oldValue: oldData[key], newValue: undefined });
    }
  }
  return entries;
}

export function formatFrontmatterValue(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  return JSON.stringify(canonicalizeFrontmatterValue(value));
}
