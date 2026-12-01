import Token from 'markdown-it/lib/token.mjs';

interface TextPart {
  readonly token: Token;
  readonly from: number;
  readonly to: number;
}
interface Subject {
  readonly clauseFrom: number;
  readonly from: number;
  readonly to: number;
  readonly modal: EarsModal;
  readonly negated: boolean;
  readonly modalFrom: number;
  readonly modalEnd: number;
}

export type EarsPattern = 'ubiquitous' | 'event' | 'state' | 'optional' | 'unwanted' | 'complex';
export type EarsModal = 'SHALL' | 'MUST' | 'REQUIRED' | 'SHOULD' | 'RECOMMENDED' | 'MAY' | 'OPTIONAL';

export interface EarsClauseStructure {
  readonly pattern: EarsPattern;
  readonly preconditions: readonly string[]; // WHILE
  readonly trigger: string | null;           // WHEN
  readonly feature: string | null;           // WHERE
  readonly condition: string | null;         // IF
  readonly system: string;
  readonly modal: EarsModal;
  readonly negated: boolean;
  readonly response: string;
  readonly responseConjuncts: readonly string[];
  readonly breaks: readonly number[];
}

export interface EarsExtraction {
  readonly breaks: readonly number[];
  readonly subjects: readonly Subject[];
  readonly structure: EarsClauseStructure | null;
}

const CLAUSES = /\b(WHEN|WHILE|WHERE|IF|THEN|GIVEN|AND|BUT|THE)\b/g;
const MODALS = /\b(SHALL NOT|MUST NOT|SHOULD NOT|NOT RECOMMENDED|SHALL|MUST|REQUIRED|SHOULD|RECOMMENDED|MAY|OPTIONAL)\b/g;
const PRESENTATION_MODALS = /\b(?:SHALL|MUST|SHOULD|MAY)\b/g;

/** Index only visible inline content; code contributes to system names but never supplies keywords. */
function indexText(tokens: readonly Token[]): { text: string; parts: TextPart[] } {
  let text = '';
  const parts: TextPart[] = [];
  for (const token of tokens) {
    const from = text.length;
    if (token.type === 'text' || token.type === 'code_inline') text += token.content;
    else if (token.type === 'softbreak' || token.type === 'hardbreak') text += '\n';
    else if (token.type === 'image') text += '\uFFFC';
    parts.push({ token, from, to: text.length });
  }
  return { text, parts };
}

function parseModalText(raw: string): { modal: EarsModal; negated: boolean } {
  switch (raw) {
    case 'SHALL NOT': return { modal: 'SHALL', negated: true };
    case 'MUST NOT': return { modal: 'MUST', negated: true };
    case 'SHOULD NOT': return { modal: 'SHOULD', negated: true };
    case 'NOT RECOMMENDED': return { modal: 'RECOMMENDED', negated: true };
    default: return { modal: raw as EarsModal, negated: false };
  }
}

/** Find subject phrases ending before their modal; punctuation/another clause ends the candidate. */
function findSubjects(
  text: string,
  inText: (offset: number) => boolean,
  keywords: readonly RegExpExecArray[],
  presentationOnly: boolean,
): Subject[] {
  const subjects: Subject[] = [];
  const modalRe = presentationOnly ? PRESENTATION_MODALS : MODALS;
  const modals = Array.from(text.matchAll(modalRe)).filter((match) => inText(match.index));
  for (const keyword of keywords) {
    if (keyword[0] !== 'THE') continue;
    const modal = modals.find((match) => match.index > keyword.index);
    if (!modal) continue;
    const name = text.slice(keyword.index + 3, modal.index).trim();
    if (!name || name.length > 200 || /[,;!?\n\uFFFC]/.test(name)) continue;
    if (keywords.some((other) => other.index > keyword.index && other.index < modal.index)) continue;
    const nameStart = keyword.index + 3 + (text.slice(keyword.index + 3, modal.index).match(/^\s+/)?.[0].length ?? 0);
    const parsed = parseModalText(modal[0]);
    subjects.push({
      clauseFrom: keyword.index,
      from: nameStart,
      to: modal.index - (text.slice(0, modal.index).match(/\s+$/)?.[0].length ?? 0),
      modal: parsed.modal,
      negated: parsed.negated,
      modalFrom: modal.index,
      modalEnd: modal.index + modal[0].length,
    });
  }
  return subjects;
}

/** Shared pure extractor used by both `formatEarsClauses` and `earsStructure`. */
export function extractEars(
  text: string,
  inText: (offset: number) => boolean = () => true,
  hasHardBreakBefore: (offset: number) => boolean = () => false,
): EarsExtraction {
  const firstNonSpace = text.search(/\S/);
  if (firstNonSpace < 0 || !/^(?:WHEN|WHILE|WHERE|IF|THEN|GIVEN|AND|BUT|THE)\b/.test(text.slice(firstNonSpace))) {
    return { breaks: [], subjects: [], structure: null };
  }
  const keywords = Array.from(text.matchAll(CLAUSES)).filter((match) => inText(match.index));
  if (!keywords.length || keywords[0].index !== firstNonSpace) {
    return { breaks: [], subjects: [], structure: null };
  }
  const presSubjects = findSubjects(text, inText, keywords, true);
  const fullSubjects = findSubjects(text, inText, keywords, false);
  const breaks: number[] = [];
  for (const keyword of keywords) {
    if (keyword.index === firstNonSpace) continue;
    if (keyword[0] === 'THE' && !presSubjects.some((subject) => subject.clauseFrom === keyword.index)) continue;
    if (!hasHardBreakBefore(keyword.index)) breaks.push(keyword.index);
  }

  let structure: EarsClauseStructure | null = null;
  const primarySubject = fullSubjects[0];
  if (primarySubject) {
    const preconditions: string[] = [];
    let trigger: string | null = null;
    let feature: string | null = null;
    let condition: string | null = null;

    // Collect clause spans preceding the primary `THE <system> <modal>` clause
    const beforeSubject = keywords.filter((k) => k.index < primarySubject.clauseFrom);
    for (let i = 0; i < beforeSubject.length; i++) {
      const kw = beforeSubject[i];
      const nextOffset = i + 1 < beforeSubject.length ? beforeSubject[i + 1].index : primarySubject.clauseFrom;
      const body = text.slice(kw.index + kw[0].length, nextOffset).replace(/[,\s]+$/, '').trim();
      if (kw[0] === 'WHILE' && body) preconditions.push(body);
      else if (kw[0] === 'WHEN' && body) trigger = trigger ? `${trigger} AND ${body}` : body;
      else if (kw[0] === 'WHERE' && body) feature = feature ? `${feature} AND ${body}` : body;
      else if (kw[0] === 'IF' && body) condition = condition ? `${condition} AND ${body}` : body;
    }

    const responseRaw = text.slice(primarySubject.modalEnd).trim();
    const response = responseRaw.replace(/\.$/, '').trim();
    const responseConjuncts = response
      ? response.split(/\bAND\b/).map((part) => part.replace(/^[\s,]+|[\s,.]+$/g, '').trim()).filter(Boolean)
      : [];

    const activeKinds = [
      preconditions.length > 0 ? 'state' : null,
      trigger !== null ? 'event' : null,
      feature !== null ? 'optional' : null,
      condition !== null ? 'unwanted' : null,
    ].filter((k): k is 'state' | 'event' | 'optional' | 'unwanted' => k !== null);

    const pattern: EarsPattern =
      activeKinds.length === 0 ? 'ubiquitous'
      : activeKinds.length === 1 ? activeKinds[0]
      : 'complex';

    structure = {
      pattern,
      preconditions,
      trigger,
      feature,
      condition,
      system: text.slice(primarySubject.from, primarySubject.to).trim(),
      modal: primarySubject.modal,
      negated: primarySubject.negated,
      response,
      responseConjuncts,
      breaks,
    };
  }

  return { breaks, subjects: presSubjects, structure };
}

/** Extract structured EARS slots from plain requirement prose. */
export function earsStructure(text: string): EarsClauseStructure | null {
  return extractEars(text).structure;
}

/** Keywords must originate in prose text, excluding inline code and image alt text. */
function inTextParts(parts: readonly TextPart[], offset: number): boolean {
  return parts.some((part) => part.token.type === 'text' && part.from <= offset && offset < part.to);
}

/** Reader-generated inline markup has fixed attributes; document text remains in text/code tokens. */
function markup(content: string): Token {
  const token = new Token('html_inline', '', 0);
  token.content = content;
  return token;
}

/** Split text at clause/subject boundaries without crossing emphasis, link, or code token nesting. */
function formatPart(part: TextPart, breaks: ReadonlySet<number>, subjects: readonly Subject[]): Token[] {
  const { token, from, to } = part;
  if (token.type !== 'text' && token.type !== 'code_inline') return [token];
  const boundaries = new Set([from, to]);
  for (const offset of breaks) if (offset >= from && offset < to) boundaries.add(offset);
  for (const subject of subjects) for (const offset of [subject.from, subject.to]) {
    if (offset > from && offset < to) boundaries.add(offset);
  }
  const offsets = Array.from(boundaries).sort((a, b) => a - b);
  const result: Token[] = [];
  for (let i = 0; i < offsets.length - 1; i++) {
    const start = offsets[i];
    const end = offsets[i + 1];
    if (breaks.has(start)) result.push(markup('<br class="osr-ears-break">'));
    const underlined = subjects.some((subject) => subject.from <= start && end <= subject.to);
    if (underlined) result.push(markup('<span class="osr-ears-subject">'));
    const piece = new Token(token.type, token.tag, token.nesting);
    Object.assign(piece, token, { content: token.content.slice(start - from, end - from) });
    result.push(piece);
    if (underlined) result.push(markup('</span>'));
  }
  return result;
}

/** Format canonical uppercase EARS/Gherkin prose; preserve Markdown source, headings, HTML, and code. */
export function formatEarsClauses(tokens: readonly Token[]): void {
  for (let i = 0; i < tokens.length; i++) {
    const inline = tokens[i];
    if (inline.type !== 'inline' || !inline.children || tokens[i - 1]?.type === 'heading_open') continue;
    if (inline.children.some((token) => token.type === 'html_inline')) continue;
    const { text, parts } = indexText(inline.children);
    const extracted = extractEars(
      text,
      (offset) => inTextParts(parts, offset),
      (offset) => Boolean(parts.find((part) => part.token.type === 'hardbreak' && /^\s*$/.test(text.slice(part.to, offset)) && part.to <= offset)),
    );
    if (!extracted.breaks.length && !extracted.subjects.length) continue;
    const breakSet = new Set(extracted.breaks);
    inline.children = parts.flatMap((part) => formatPart(part, breakSet, extracted.subjects));
  }
}
