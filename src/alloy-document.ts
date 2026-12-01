export type DefinitionKind = 'module' | 'open' | 'sig' | 'enum' | 'fact' | 'pred' | 'fun' | 'assert' | 'run' | 'check';
export type AlloyMultiplicity = 'one' | 'lone' | 'some';

export interface AlloyField {
  readonly name: string;
  readonly mutable: boolean;
  readonly multiplicity: string | null;
  readonly typeTokens: readonly string[];
  readonly raw: string;
  readonly line: number;
  readonly from: number;
  readonly to: number;
}

export interface AlloyScopeEntry {
  readonly name: string;
  readonly count: number;
  readonly exactly: boolean;
  readonly isSteps?: boolean;
  readonly minSteps?: number;
  readonly maxSteps?: number;
}

export interface AlloyCommandScope {
  readonly overall: number | null;
  readonly entries: readonly AlloyScopeEntry[];
  readonly raw: string;
}

export interface AlloyDefinition {
  readonly id: string;
  readonly kind: DefinitionKind;
  readonly name: string | null;
  readonly title: string;
  readonly depth: number;
  readonly line: number;
  readonly from: number;
  readonly rangeFrom: number;
  readonly rangeTo: number;
  readonly tokens: readonly string[];
  readonly modifiers?: {
    readonly abstract: boolean;
    readonly multiplicity: AlloyMultiplicity | null;
    readonly mutable: boolean;
    readonly private: boolean;
  };
  readonly parentKind?: 'extends' | 'in' | null;
  readonly parents?: readonly string[];
  readonly fields?: readonly AlloyField[];
  readonly sigFact?: string | null;
  readonly receiver?: string | null;
  readonly params?: string | null;
  readonly returnType?: string | null;
  readonly body?: string | null;
  readonly commandTarget?: string | null;
  readonly scope?: AlloyCommandScope | null;
  readonly expect?: number | null;
  readonly traceTags?: readonly string[];
}

export interface AlloyDocument {
  readonly kind: 'alloy';
  readonly source: string;
  readonly codeSource: string;
  readonly title: string;
  readonly artifact: 'Alloy model';
  readonly definitions: readonly AlloyDefinition[];
}

export interface AlloyLexeme {
  readonly text: string;
  readonly from: number;
  readonly to: number;
  readonly line: number;
  readonly identifier: boolean;
}

interface CommentRecord {
  readonly text: string;
  readonly from: number;
  readonly to: number;
  readonly line: number;
  readonly endLine: number;
}

const DEFINITION_KINDS = new Set<string>(['module', 'open', 'sig', 'enum', 'fact', 'pred', 'fun', 'assert', 'run', 'check']);
const SIG_MODIFIERS = new Set<string>(['abstract', 'one', 'lone', 'some', 'var', 'private']);
const FIELD_MULTIPLICITIES = new Set<string>(['one', 'lone', 'some', 'set', 'seq']);
const IDENTIFIER = /[\p{L}_$][\p{L}\p{N}_$']*/uy;
const TRACE_ID_RE = /\[([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)\]/g;

/** Tokenize Alloy source while tracking comments separately for command trace tags (`// [ID]`). */
export function lexAlloy(source: string): { tokens: AlloyLexeme[]; comments: CommentRecord[] } {
  const tokens: AlloyLexeme[] = [];
  const comments: CommentRecord[] = [];
  let cursor = 0;
  let line = 1;
  while (cursor < source.length) {
    const from = cursor;
    if (/\s/.test(source[cursor])) {
      if (source[cursor] === '\n') line++;
      cursor++;
    } else if (source.startsWith('//', cursor) || source.startsWith('--', cursor)) {
      const end = source.indexOf('\n', cursor);
      const to = end < 0 ? source.length : end;
      comments.push({ text: source.slice(from, to), from, to, line, endLine: line });
      cursor = to;
    } else if (source.startsWith('/*', cursor)) {
      const end = source.indexOf('*/', cursor + 2);
      const to = end < 0 ? source.length : end + 2;
      const startLine = line;
      line += source.slice(from, to).split('\n').length - 1;
      comments.push({ text: source.slice(from, to), from, to, line: startLine, endLine: line });
      cursor = to;
    } else if (source[cursor] === '"') {
      const startLine = line;
      cursor++;
      while (cursor < source.length) {
        if (source[cursor] === '\n') line++;
        if (source[cursor] === '"') { cursor++; break; }
        if (source[cursor] === '\\' && source[cursor + 1] === '\n') line++;
        cursor += source[cursor] === '\\' ? 2 : 1;
      }
      tokens.push({ text: source.slice(from, cursor), from, to: cursor, line: startLine, identifier: false });
    } else {
      IDENTIFIER.lastIndex = cursor;
      const word = IDENTIFIER.exec(source);
      if (word) {
        tokens.push({ text: word[0], from: cursor, to: cursor + word[0].length, line, identifier: true });
        cursor += word[0].length;
      } else if (source.startsWith('..', cursor)) {
        tokens.push({ text: '..', from: cursor, to: cursor + 2, line, identifier: false });
        cursor += 2;
      } else {
        tokens.push({ text: source[cursor], from: cursor, to: cursor + 1, line, identifier: false });
        cursor += 1;
      }
    }
    if (cursor <= from) throw new Error('Alloy outline lexer must make progress');
  }
  return { tokens, comments };
}

/** Parse a command scope string such as `for 4 but exactly 3 Node, 5 Int, 1..12 steps`. */
export function parseAlloyScope(raw: string): AlloyCommandScope | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const body = trimmed.replace(/^for\s+/i, '').trim();
  if (!body) return null;

  let overall: number | null = null;
  let rest = body;
  const butMatch = /^(\d+)\s+but\s+(.+)$/i.exec(body);
  if (butMatch) {
    overall = Number(butMatch[1]);
    rest = butMatch[2].trim();
  } else if (/^\d+$/.test(body)) {
    return { overall: Number(body), entries: [], raw: `for ${body}` };
  }

  const entries: AlloyScopeEntry[] = [];
  for (const part of rest.split(',').map((p) => p.trim()).filter(Boolean)) {
    const stepRange = /^(?:(exactly)\s+)?(\d+)\s*\.\.\s*(\d+)\s+steps$/i.exec(part);
    if (stepRange) {
      entries.push({
        name: 'steps',
        count: Number(stepRange[3]),
        exactly: Boolean(stepRange[1]),
        isSteps: true,
        minSteps: Number(stepRange[2]),
        maxSteps: Number(stepRange[3]),
      });
      continue;
    }
    const stepSingle = /^(?:(exactly)\s+)?(\d+)\s+steps$/i.exec(part);
    if (stepSingle) {
      entries.push({
        name: 'steps',
        count: Number(stepSingle[2]),
        exactly: Boolean(stepSingle[1]),
        isSteps: true,
        minSteps: 1,
        maxSteps: Number(stepSingle[2]),
      });
      continue;
    }
    const sigEntry = /^(?:(exactly)\s+)?(\d+)\s+([\p{L}_$/][\p{L}\p{N}_$/']*)$/iu.exec(part);
    if (sigEntry) {
      entries.push({
        name: sigEntry[3],
        count: Number(sigEntry[2]),
        exactly: Boolean(sigEntry[1]),
      });
      continue;
    }
    if (/^\d+$/.test(part) && overall === null) {
      overall = Number(part);
    }
  }
  const scope: AlloyCommandScope = { overall, entries, raw: trimmed };
  return { ...scope, raw: formatAlloyScope(scope) };
}

/** Canonical round-trip formatter for parsed Alloy command scopes. */
export function formatAlloyScope(scope: AlloyCommandScope): string {
  const parts = scope.entries.map((entry) => {
    const ex = entry.exactly ? 'exactly ' : '';
    if (entry.isSteps) {
      if (entry.minSteps !== undefined && entry.maxSteps !== undefined && entry.minSteps !== 1) {
        return `${ex}${entry.minSteps}..${entry.maxSteps} steps`;
      }
      return `${ex}${entry.maxSteps ?? entry.count} steps`;
    }
    return `${ex}${entry.count} ${entry.name}`;
  });
  if (scope.overall !== null && parts.length > 0) return `for ${scope.overall} but ${parts.join(', ')}`;
  if (scope.overall !== null) return `for ${scope.overall}`;
  if (parts.length > 0) return `for ${parts.join(', ')}`;
  return scope.raw;
}

/** Module paths use slashes; receiver predicates/functions additionally use dots. */
function qualifiedName(tokens: readonly AlloyLexeme[], index: number, receiver: boolean): { name: string; end: number } | null {
  const first = tokens[index];
  if (!first?.identifier) return null;
  let name = first.text;
  let end = index + 1;
  for (; end + 1 < tokens.length; end += 2) {
    if (tokens[end].text !== '/' && !(receiver && tokens[end].text === '.')) break;
    if (!tokens[end + 1].identifier) break;
    name += tokens[end].text + tokens[end + 1].text;
  }
  return { name, end };
}

/** Read import aliases after optional module arguments without treating them as definitions. */
function openAlias(tokens: readonly AlloyLexeme[], index: number): string {
  let cursor = index;
  let depth = 0;
  for (; cursor < tokens.length; cursor++) {
    if (tokens[cursor].text === '[') depth++;
    else if (tokens[cursor].text === ']') depth--;
    else if (depth === 0) break;
  }
  return tokens[cursor]?.text === 'as' && tokens[cursor + 1]?.identifier ? ` as ${tokens[cursor + 1].text}` : '';
}

/** Find index of matching closing brace/bracket/paren starting at opening delimiter index. */
function findMatchingDelimiter(tokens: readonly AlloyLexeme[], openIdx: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    if (tokens[i].text === open) depth++;
    else if (tokens[i].text === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

/** Parse comma-separated field declarations inside a signature `{ ... }` block. */
function parseSigFields(tokens: readonly AlloyLexeme[], openBrace: number, closeBrace: number, source: string): AlloyField[] {
  const fields: AlloyField[] = [];
  let cursor = openBrace + 1;
  while (cursor < closeBrace) {
    // Split top-level commas inside the sig brace block
    let depth = 0;
    let end = cursor;
    while (end < closeBrace) {
      const t = tokens[end].text;
      if (t === '{' || t === '[' || t === '(') depth++;
      else if (t === '}' || t === ']' || t === ')') depth = Math.max(0, depth - 1);
      else if (t === ',' && depth === 0) break;
      end++;
    }
    const slice = tokens.slice(cursor, end);
    const colon = slice.findIndex((t) => t.text === ':');
    if (colon > 0) {
      let mutable = false;
      const names: AlloyLexeme[] = [];
      for (let i = 0; i < colon; i++) {
        const tok = slice[i];
        if (tok.text === 'var') mutable = true;
        else if (tok.text === 'disj' || tok.text === 'private' || tok.text === ',') continue;
        else if (tok.identifier) names.push(tok);
      }
      const rhs = slice.slice(colon + 1);
      const firstRhs = rhs[0]?.text ?? null;
      const multiplicity = firstRhs && FIELD_MULTIPLICITIES.has(firstRhs) ? firstRhs : null;
      const typeTokens = (multiplicity ? rhs.slice(1) : rhs).map((t) => t.text);
      const declTo = slice[slice.length - 1].to;
      for (const nameTok of names) {
        fields.push({
          name: nameTok.text,
          mutable,
          multiplicity,
          typeTokens,
          raw: source.slice(slice[0].from, declTo).trim(),
          line: nameTok.line,
          from: nameTok.from,
          to: declTo,
        });
      }
    }
    cursor = end + 1;
  }
  return fields;
}

/** Extract canonical `[ID]` command trace tags from comments on or immediately preceding a command line. */
function extractCommandTags(comments: readonly CommentRecord[], line: number): string[] {
  const tags: string[] = [];
  for (const c of comments) {
    if (c.endLine === line || c.endLine === line - 1) {
      for (const m of c.text.matchAll(TRACE_ID_RE)) {
        if (!tags.includes(m[1])) tags.push(m[1]);
      }
    }
  }
  return tags;
}

/** Find top-level declaration start token indices so each declaration gets an accurate rangeTo. */
interface RawDeclStart {
  readonly kwIndex: number;
  readonly startTokenIndex: number;
  readonly kind: DefinitionKind;
}

function collectDeclStarts(tokens: readonly AlloyLexeme[]): RawDeclStart[] {
  const starts: RawDeclStart[] = [];
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (braceDepth === 0 && bracketDepth === 0 && parenDepth === 0 && DEFINITION_KINDS.has(token.text)) {
      const kind = token.text as DefinitionKind;
      let startIdx = i;
      if (kind === 'sig' || kind === 'pred' || kind === 'fun' || kind === 'enum' || kind === 'fact' || kind === 'assert') {
        while (startIdx > 0 && SIG_MODIFIERS.has(tokens[startIdx - 1].text)) startIdx--;
      } else if ((kind === 'run' || kind === 'check') && tokens[i - 1]?.text === ':' && tokens[i - 2]?.identifier) {
        startIdx = i - 2;
      }
      starts.push({ kwIndex: i, startTokenIndex: startIdx, kind });
    }
    if (token.text === '{') braceDepth++;
    else if (token.text === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (token.text === '[') bracketDepth++;
    else if (token.text === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (token.text === '(') parenDepth++;
    else if (token.text === ')') parenDepth = Math.max(0, parenDepth - 1);
  }
  return starts;
}

/** Index top-level Alloy declarations with full ranges, modifiers, fields, parameters, and command scopes. */
function definitionsFrom(tokens: readonly AlloyLexeme[], comments: readonly CommentRecord[], source: string): AlloyDefinition[] {
  const definitions: AlloyDefinition[] = [];
  const ids = new Map<string, number>();
  const usedIds = new Set<string>();
  const starts = collectDeclStarts(tokens);

  const allocId = (kind: DefinitionKind, name: string | null): string => {
    const slug = `${kind}-${name ?? 'anonymous'}`.toLowerCase().replace(/[^\p{L}\p{N}_-]/gu, '-');
    const occurrence = (ids.get(slug) ?? 0) + 1;
    ids.set(slug, occurrence);
    let id = `${slug}${occurrence > 1 ? `-${occurrence}` : ''}`;
    for (let suffix = 2; usedIds.has(id); suffix++) id = `${slug}-${occurrence}-${suffix}`;
    usedIds.add(id);
    return id;
  };

  for (let s = 0; s < starts.length; s++) {
    const { kwIndex: i, startTokenIndex, kind } = starts[s];
    const nextStart = s + 1 < starts.length ? starts[s + 1].startTokenIndex : tokens.length;
    const declTokens = tokens.slice(startTokenIndex, nextStart);
    const rangeFrom = tokens[startTokenIndex].from;
    const rangeTo = declTokens.length ? declTokens[declTokens.length - 1].to : tokens[i].to;
    const tokenTexts = declTokens.map((t) => t.text);

    const token = tokens[i];
    const named = qualifiedName(tokens, i + 1, kind === 'pred' || kind === 'fun');
    let name = named?.name ?? null;
    let location = named ? tokens[i + 1] : token;
    let suffix = kind === 'open' && named ? openAlias(tokens, named.end) : '';

    if (kind === 'sig') {
      const modTokens = tokens.slice(startTokenIndex, i).map((t) => t.text);
      const modifiers = {
        abstract: modTokens.includes('abstract'),
        multiplicity: (modTokens.find((m) => m === 'one' || m === 'lone' || m === 'some') as AlloyMultiplicity | undefined) ?? null,
        mutable: modTokens.includes('var'),
        private: modTokens.includes('private'),
      };
      const sigNames: AlloyLexeme[] = [];
      let cursor = i + 1;
      if (named) {
        sigNames.push(tokens[i + 1]);
        cursor = named.end;
        while (tokens[cursor]?.text === ',' && tokens[cursor + 1]?.identifier) {
          sigNames.push(tokens[cursor + 1]);
          cursor += 2;
        }
      }
      let parentKind: 'extends' | 'in' | null = null;
      const parents: string[] = [];
      if (tokens[cursor]?.text === 'extends' || tokens[cursor]?.text === 'in') {
        parentKind = tokens[cursor].text as 'extends' | 'in';
        cursor++;
        while (cursor < nextStart && tokens[cursor].text !== '{') {
          if (tokens[cursor].text !== '+') {
            const pq = qualifiedName(tokens, cursor, false);
            if (pq) { parents.push(pq.name); cursor = pq.end; continue; }
          }
          cursor++;
        }
      }
      let fields: AlloyField[] = [];
      let sigFact: string | null = null;
      if (cursor < nextStart && tokens[cursor]?.text === '{') {
        const closeBrace = findMatchingDelimiter(tokens, cursor, '{', '}');
        fields = parseSigFields(tokens, cursor, closeBrace, source);
        const afterFields = closeBrace + 1;
        if (afterFields < nextStart && tokens[afterFields]?.text === '{') {
          const closeFact = findMatchingDelimiter(tokens, afterFields, '{', '}');
          sigFact = source.slice(tokens[afterFields].from, tokens[closeFact].to);
        }
      }
      for (const sigTok of sigNames.length ? sigNames : [token]) {
        const sigName = sigTok === token ? null : sigTok.text;
        definitions.push({
          id: allocId('sig', sigName),
          kind: 'sig',
          name: sigName,
          title: `sig ${sigName ?? `(anonymous, line ${sigTok.line})`}`,
          depth: 1,
          line: sigTok.line,
          from: sigTok.from,
          rangeFrom,
          rangeTo,
          tokens: tokenTexts,
          modifiers,
          parentKind,
          parents,
          fields,
          sigFact,
        });
      }
      continue;
    }

    if (kind === 'run' || kind === 'check') {
      let commandTarget: string | null = name;
      if (name === 'for' || name === 'expect') {
        name = null;
        commandTarget = null;
        location = token;
      }
      if (tokens[i - 1]?.text === ':' && tokens[i - 2]?.identifier) {
        suffix = name ? `: ${name}` : '';
        commandTarget = name;
        name = tokens[i - 2].text;
        location = tokens[i - 2];
      }
      // Scan after command target/body for `for ...` and `expect N`
      let cursor = i + 1;
      if (named && commandTarget) cursor = named.end;
      if (cursor < nextStart && tokens[cursor]?.text === '{') {
        const close = findMatchingDelimiter(tokens, cursor, '{', '}');
        commandTarget = source.slice(tokens[cursor].from, tokens[close].to);
        cursor = close + 1;
      }
      const forIdx = tokens.slice(cursor, nextStart).findIndex((t) => t.text === 'for');
      const expectIdx = tokens.slice(cursor, nextStart).findIndex((t) => t.text === 'expect');
      let scope: AlloyCommandScope | null = null;
      if (forIdx >= 0) {
        const absFor = cursor + forIdx;
        const absEnd = expectIdx > forIdx ? cursor + expectIdx : nextStart;
        const rawScope = source.slice(tokens[absFor].from, tokens[absEnd - 1].to);
        scope = parseAlloyScope(rawScope);
      }
      let expectVal: number | null = null;
      if (expectIdx >= 0) {
        const numTok = tokens[cursor + expectIdx + 1];
        if (numTok && /^\d+$/.test(numTok.text)) expectVal = Number(numTok.text);
      }
      const traceTags = extractCommandTags(comments, location.line);
      definitions.push({
        id: allocId(kind, name),
        kind,
        name,
        title: `${kind} ${name ?? `(anonymous, line ${location.line})`}${suffix}`,
        depth: 1,
        line: location.line,
        from: location.from,
        rangeFrom,
        rangeTo,
        tokens: tokenTexts,
        commandTarget,
        scope,
        expect: expectVal,
        traceTags,
      });
      continue;
    }

    if (kind === 'pred' || kind === 'fun') {
      let receiver: string | null = null;
      if (name && name.includes('.')) {
        receiver = name.slice(0, name.lastIndexOf('.'));
      }
      let cursor = named ? named.end : i + 1;
      let params: string | null = null;
      if (cursor < nextStart && (tokens[cursor]?.text === '[' || tokens[cursor]?.text === '(')) {
        const open = tokens[cursor].text;
        const close = open === '[' ? ']' : ')';
        const closeIdx = findMatchingDelimiter(tokens, cursor, open, close);
        params = source.slice(tokens[cursor].from, tokens[closeIdx].to);
        cursor = closeIdx + 1;
      }
      let returnType: string | null = null;
      if (kind === 'fun' && cursor < nextStart && tokens[cursor]?.text === ':') {
        const braceIdx = tokens.slice(cursor + 1, nextStart).findIndex((t) => t.text === '{');
        if (braceIdx >= 0) {
          returnType = source.slice(tokens[cursor + 1].from, tokens[cursor + 1 + braceIdx].from).trim();
          cursor = cursor + 1 + braceIdx;
        }
      }
      let body: string | null = null;
      if (cursor < nextStart && tokens[cursor]?.text === '{') {
        const close = findMatchingDelimiter(tokens, cursor, '{', '}');
        body = source.slice(tokens[cursor].from, tokens[close].to);
      }
      definitions.push({
        id: allocId(kind, name),
        kind,
        name,
        title: `${kind} ${name ?? `(anonymous, line ${location.line})`}`,
        depth: 1,
        line: location.line,
        from: location.from,
        rangeFrom,
        rangeTo,
        tokens: tokenTexts,
        receiver,
        params,
        returnType,
        body,
      });
      continue;
    }

    // module, open, enum, fact, assert
    let body: string | null = null;
    const braceRel = tokens.slice(i + 1, nextStart).findIndex((t) => t.text === '{');
    if (braceRel >= 0) {
      const absOpen = i + 1 + braceRel;
      const close = findMatchingDelimiter(tokens, absOpen, '{', '}');
      body = source.slice(tokens[absOpen].from, tokens[close].to);
    }
    definitions.push({
      id: allocId(kind, name),
      kind,
      name,
      title: `${kind} ${name ?? `(anonymous, line ${location.line})`}${suffix}`,
      depth: 1,
      line: location.line,
      from: location.from,
      rangeFrom,
      rangeTo,
      tokens: tokenTexts,
      body,
    });
  }
  return definitions;
}

/** Keep raw source intact while normalizing displayed editor offsets to CodeMirror's line endings. */
export function parseAlloyDocument(source: string, url: string): AlloyDocument {
  const codeSource = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const { tokens, comments } = lexAlloy(codeSource);
  const definitions = definitionsFrom(tokens, comments, codeSource);
  let filename = 'Alloy model';
  try { filename = decodeURIComponent(new URL(url).pathname).split('/').pop() || filename; } catch { /* detached fixture */ }
  return {
    kind: 'alloy',
    source,
    codeSource,
    title: definitions.find((definition) => definition.kind === 'module')?.name ?? filename,
    artifact: 'Alloy model',
    definitions,
  };
}
