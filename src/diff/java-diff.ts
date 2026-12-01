import type { SyntaxNode, Tree } from '@lezer/common';
import { parseJavaDocument } from '../java-document';
import type { JavaDefinition, JavaDocument } from '../java-document';
import type {
  Anchor,
  EvidenceFlag,
  Facet,
  FileDiffResult,
  MatchProvenance,
  SemanticChange,
} from './types';

export interface AstNode {
  readonly id: number;
  readonly type: string;
  readonly value: string;
  readonly from: number;
  readonly to: number;
  readonly height: number;
  readonly size: number;
  readonly hash: string;
  readonly opaque?: boolean;
  readonly children: readonly AstNode[];
}

export type EditOp =
  | { readonly op: 'update'; readonly baseId: number; readonly targetId: number; readonly oldValue: string; readonly newValue: string; readonly nodeType: string }
  | { readonly op: 'insert'; readonly parentId: number; readonly index: number; readonly node: AstNode }
  | { readonly op: 'delete'; readonly baseId: number; readonly nodeType: string; readonly value: string }
  | { readonly op: 'move'; readonly baseId: number; readonly newParentId: number; readonly index: number };

export interface GumTreeResult {
  readonly matches: ReadonlyMap<number, number>; // baseId -> targetId
  readonly reverse: ReadonlyMap<number, number>; // targetId -> baseId
  readonly script: readonly EditOp[];
  readonly baseRoot: AstNode;
  readonly targetRoot: AstNode;
  readonly partiallyParsed: boolean;
}

const MAX_AST_NODES = 20_000;
const WORKER_DEADLINE_MS = 3000;

const IGNORED_TYPES = new Set([
  'LineComment', 'BlockComment', '(', ')', '{', '}', '[', ']', ';', ',', '.', '::', ':',
]);
const VALUE_TYPES = new Set([
  'Identifier', 'Definition', 'TypeName', 'PrimitiveType', 'IntegerLiteral', 'FloatingPointLiteral',
  'StringLiteral', 'CharacterLiteral', 'BooleanLiteral', 'NullLiteral', 'TextBlock',
  'BinaryExpression', 'UnaryExpression', 'UpdateExpression', 'AssignOp', 'ArithOp', 'CompareOp', 'LogicOp', 'BitOp',
  'public', 'protected', 'private', 'static', 'final', 'abstract', 'synchronized', 'default', 'sealed', 'non-sealed', 'native', 'strictfp', 'transient', 'volatile',
  'Operator', 'AnnotationName', 'MarkerAnnotation', 'Annotation',
]);

function hashString(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 ^ (c + i), 2246822519);
  }
  return `${(h1 >>> 0).toString(16)}${(h2 >>> 0).toString(16)}`;
}

/** Normalize a Lezer Java syntax subtree into a punctuation-free, comment-free AST with structural hashes. */
export function buildNormalizedAst(
  source: string,
  node: SyntaxNode,
  budget = { count: 0, max: MAX_AST_NODES, partiallyParsed: false },
): AstNode | null {
  if (budget.count >= budget.max) return null;
  if (IGNORED_TYPES.has(node.name)) return null;

  if (node.type.isError) {
    budget.partiallyParsed = true;
    const id = ++budget.count;
    const tokens = source.slice(node.from, node.to).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ').replace(/\s+/g, ' ').trim();
    return {
      id,
      type: 'OpaqueError',
      value: tokens,
      from: node.from,
      to: node.to,
      height: 1,
      size: 1,
      hash: hashString(`OpaqueError:${tokens}`),
      opaque: true,
      children: [],
    };
  }

  const id = ++budget.count;
  const children: AstNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (budget.count >= budget.max) return null;
    const built = buildNormalizedAst(source, child, budget);
    if (built) children.push(built);
  }

  const isLeaf = children.length === 0;
  let value = '';
  if (isLeaf || VALUE_TYPES.has(node.name)) {
    if (isLeaf) {
      value = source.slice(node.from, node.to).trim();
    } else if (node.name === 'BinaryExpression' || node.name === 'AssignExpression' || node.name === 'UpdateExpression' || node.name === 'UnaryExpression') {
      // Capture the operator token between children
      const raw = source.slice(node.from, node.to);
      if (children.length === 2) {
        value = source.slice(children[0].to, children[1].from).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '').trim();
      } else {
        value = raw.replace(/[A-Za-z0-9_\s()"'.]+/g, '').trim().slice(0, 8);
      }
    }
  }
  // Drop empty punctuation-only anonymous tokens
  if (isLeaf && (!value || /^[(){}[\];,.:]$/.test(value))) return null;

  let maxChildHeight = 0;
  let totalSize = 1;
  for (const c of children) {
    if (c.height > maxChildHeight) maxChildHeight = c.height;
    totalSize += c.size;
  }
  const height = maxChildHeight + 1;
  const hash = hashString(`${node.name}:${value}:[${children.map((c) => c.hash).join(',')}]`);

  return { id, type: node.name, value, from: node.from, to: node.to, height, size: totalSize, hash, children };
}

function collectNodes(root: AstNode, map = new Map<number, AstNode>(), parentMap = new Map<number, number | null>(), parentId: number | null = null): { nodes: Map<number, AstNode>; parents: Map<number, number | null> } {
  map.set(root.id, root);
  parentMap.set(root.id, parentId);
  for (const c of root.children) collectNodes(c, map, parentMap, root.id);
  return { nodes: map, parents: parentMap };
}

function descendantsOf(node: AstNode): AstNode[] {
  const out: AstNode[] = [];
  const stack = [...node.children];
  while (stack.length) {
    const cur = stack.pop()!;
    out.push(cur);
    for (const c of cur.children) stack.push(c);
  }
  return out;
}

/** GumTree matching: (1) top-down isomorphic subtrees (height >= 2), (2) bottom-up Dice >= 0.5 + LCS recovery. */
export function gumTreeMatch(baseRoot: AstNode, targetRoot: AstNode, deadlineMs = WORKER_DEADLINE_MS): { matches: Map<number, number>; reverse: Map<number, number> } {
  const start = Date.now();
  const matches = new Map<number, number>();
  const reverse = new Map<number, number>();
  const { nodes: baseNodes, parents: baseParents } = collectNodes(baseRoot);
  const { nodes: targetNodes, parents: targetParents } = collectNodes(targetRoot);

  const linkSubtrees = (b: AstNode, t: AstNode): void => {
    if (matches.has(b.id) || reverse.has(t.id)) return;
    matches.set(b.id, t.id);
    reverse.set(t.id, b.id);
    if (b.children.length === t.children.length) {
      for (let i = 0; i < b.children.length; i++) linkSubtrees(b.children[i], t.children[i]);
    }
  };

  // Phase 1: Top-down isomorphic matching by height & structural hash (minHeight = 2)
  const byHeight = (root: AstNode): Map<number, AstNode[]> => {
    const m = new Map<number, AstNode[]>();
    const walk = (n: AstNode): void => {
      if (n.height >= 2) {
        const list = m.get(n.height) ?? [];
        list.push(n);
        m.set(n.height, list);
      }
      for (const c of n.children) walk(c);
    };
    walk(root);
    return m;
  };
  const bHeights = byHeight(baseRoot);
  const tHeights = byHeight(targetRoot);
  const allHeights = Array.from(new Set([...bHeights.keys(), ...tHeights.keys()])).sort((a, b) => b - a);

  for (const h of allHeights) {
    if (Date.now() - start > deadlineMs) break;
    const bl = (bHeights.get(h) ?? []).filter((n) => !matches.has(n.id));
    const tl = (tHeights.get(h) ?? []).filter((n) => !reverse.has(n.id));
    if (!bl.length || !tl.length) continue;
    const tByHash = new Map<string, AstNode[]>();
    for (const tn of tl) {
      const list = tByHash.get(tn.hash) ?? [];
      list.push(tn);
      tByHash.set(tn.hash, list);
    }
    for (const bn of bl) {
      if (matches.has(bn.id)) continue;
      const candidates = tByHash.get(bn.hash)?.filter((tn) => !reverse.has(tn.id)) ?? [];
      if (candidates.length === 1) {
        linkSubtrees(bn, candidates[0]);
      } else if (candidates.length > 1) {
        // Disambiguate by parent type similarity
        const bParentType = baseNodes.get(baseParents.get(bn.id) ?? -1)?.type ?? '';
        const best = candidates.find((c) => (targetNodes.get(targetParents.get(c.id) ?? -1)?.type ?? '') === bParentType) ?? candidates[0];
        linkSubtrees(bn, best);
      }
    }
  }

  // Always match roots if same type
  if (!matches.has(baseRoot.id) && !reverse.has(targetRoot.id) && baseRoot.type === targetRoot.type) {
    matches.set(baseRoot.id, targetRoot.id);
    reverse.set(targetRoot.id, baseRoot.id);
  }

  // Phase 2: Bottom-up matching by Dice similarity >= 0.5 + child LCS recovery
  const postOrder: AstNode[] = [];
  const collectPost = (n: AstNode): void => { for (const c of n.children) collectPost(c); postOrder.push(n); };
  collectPost(baseRoot);

  for (const bn of postOrder) {
    if (Date.now() - start > deadlineMs) break;
    if (matches.has(bn.id)) continue;
    const bDesc = descendantsOf(bn);
    if (!bDesc.length) continue;
    const candidateCounts = new Map<number, number>();
    for (const d of bDesc) {
      const mt = matches.get(d.id);
      if (mt === undefined) continue;
      let cur = targetParents.get(mt) ?? null;
      while (cur !== null) {
        if (!reverse.has(cur)) {
          const tn = targetNodes.get(cur);
          if (tn && tn.type === bn.type) candidateCounts.set(cur, (candidateCounts.get(cur) ?? 0) + 1);
        }
        cur = targetParents.get(cur) ?? null;
      }
    }
    let bestId = -1;
    let bestDice = 0.5;
    for (const [tid, common] of candidateCounts) {
      const tn = targetNodes.get(tid)!;
      const tDescCount = Math.max(1, tn.size - 1);
      const dice = (2 * common) / (bDesc.length + tDescCount);
      if (dice >= bestDice) { bestDice = dice; bestId = tid; }
    }
    if (bestId >= 0) {
      matches.set(bn.id, bestId);
      reverse.set(bestId, bn.id);
    }
  }

  // Recovery pass: match remaining direct children of matched parents via LCS on (type, value)
  const queue = [baseRoot];
  while (queue.length) {
    if (Date.now() - start > deadlineMs) break;
    const bn = queue.shift()!;
    const tid = matches.get(bn.id);
    if (tid !== undefined) {
      const tn = targetNodes.get(tid)!;
      const ub = bn.children.filter((c) => !matches.has(c.id));
      const ut = tn.children.filter((c) => !reverse.has(c.id));
      if (ub.length && ut.length && ub.length * ut.length <= 10_000) {
        const pairs = lcsChildPairs(ub, ut);
        for (const [bChild, tChild] of pairs) {
          if (!matches.has(bChild.id) && !reverse.has(tChild.id)) {
            matches.set(bChild.id, tChild.id);
            reverse.set(tChild.id, bChild.id);
          }
        }
      }
    }
    for (const c of bn.children) queue.push(c);
  }

  return { matches, reverse };
}

function lcsChildPairs(a: readonly AstNode[], b: readonly AstNode[]): [AstNode, AstNode][] {
  const n = a.length;
  const m = b.length;
  const dp = new Int32Array((n + 1) * (m + 1));
  const eq = (x: AstNode, y: AstNode): boolean => x.type === y.type && (x.value === y.value || (x.children.length > 0 && y.children.length > 0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * (m + 1) + j] = eq(a[i], b[j])
        ? dp[(i + 1) * (m + 1) + (j + 1)] + 1
        : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + (j + 1)]);
    }
  }
  const pairs: [AstNode, AstNode][] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (eq(a[i], b[j])) { pairs.push([a[i], b[j]]); i++; j++; }
    else if (dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + (j + 1)]) i++;
    else j++;
  }
  return pairs;
}

interface MutableAstNode {
  id: number;
  type: string;
  value: string;
  children: MutableAstNode[];
}

function cloneToMutable(node: AstNode): MutableAstNode {
  return { id: node.id, type: node.type, value: node.value, children: node.children.map(cloneToMutable) };
}

/** Generate a Chawathe-style edit script whose application transforms `baseRoot` into a tree isomorphic to `targetRoot`. */
export function generateEditScript(
  baseRoot: AstNode,
  targetRoot: AstNode,
  matches: ReadonlyMap<number, number>,
  reverse: ReadonlyMap<number, number>,
): EditOp[] {
  const ops: EditOp[] = [];
  const baseWork = cloneToMutable(baseRoot);
  const workById = new Map<number, MutableAstNode>();
  const parentOf = new Map<number, MutableAstNode | null>();
  const indexWork = (n: MutableAstNode, p: MutableAstNode | null): void => {
    workById.set(n.id, n);
    parentOf.set(n.id, p);
    for (const c of n.children) indexWork(c, n);
  };
  indexWork(baseWork, null);

  // Mapping from targetId -> working base node id (initially from `reverse`, extended on inserts)
  const targetToWork = new Map<number, number>(reverse);
  const workToTarget = new Map<number, number>(matches);
  let nextSyntheticId = 1_000_000;

  // If roots aren't matched or types differ, replace root children cleanly
  if (workToTarget.get(baseWork.id) !== targetRoot.id) {
    workToTarget.set(baseWork.id, targetRoot.id);
    targetToWork.set(targetRoot.id, baseWork.id);
    if (baseWork.value !== targetRoot.value || baseWork.type !== targetRoot.type) {
      ops.push({ op: 'update', baseId: baseWork.id, targetId: targetRoot.id, oldValue: baseWork.value, newValue: targetRoot.value, nodeType: targetRoot.type });
      baseWork.type = targetRoot.type;
      baseWork.value = targetRoot.value;
    }
  }

  // BFS top-down over targetRoot: update, insert, and move/align children
  const queue: { target: AstNode; parentTargetId: number | null; childIdx: number }[] = [{ target: targetRoot, parentTargetId: null, childIdx: 0 }];
  while (queue.length) {
    const { target: t, parentTargetId, childIdx } = queue.shift()!;
    let wId = targetToWork.get(t.id);
    const parentWId = parentTargetId !== null ? targetToWork.get(parentTargetId)! : null;
    const parentWork = parentWId !== null ? workById.get(parentWId)! : null;

    if (wId === undefined) {
      // Insert new node (as leaf shell; its children will be processed in BFS)
      const newId = ++nextSyntheticId;
      const inserted: MutableAstNode = { id: newId, type: t.type, value: t.value, children: [] };
      const idx = parentWork ? Math.min(childIdx, parentWork.children.length) : 0;
      if (parentWork) parentWork.children.splice(idx, 0, inserted);
      workById.set(newId, inserted);
      parentOf.set(newId, parentWork);
      targetToWork.set(t.id, newId);
      workToTarget.set(newId, t.id);
      ops.push({ op: 'insert', parentId: parentWId ?? 0, index: idx, node: { ...t, id: newId, children: [] } });
      wId = newId;
    } else {
      const wNode = workById.get(wId)!;
      if (wNode.value !== t.value || wNode.type !== t.type) {
        ops.push({ op: 'update', baseId: wId, targetId: t.id, oldValue: wNode.value, newValue: t.value, nodeType: t.type });
        wNode.type = t.type;
        wNode.value = t.value;
      }
      const currentParent = parentOf.get(wId) ?? null;
      if (parentWork && currentParent !== parentWork) {
        // Avoid cycles: only move if parentWork is not a descendant of wNode
        let check: MutableAstNode | null = parentWork;
        let isCycle = false;
        while (check) { if (check.id === wNode.id) { isCycle = true; break; } check = parentOf.get(check.id) ?? null; }
        if (!isCycle) {
          if (currentParent) currentParent.children = currentParent.children.filter((c) => c.id !== wId);
          const idx = Math.min(childIdx, parentWork.children.length);
          parentWork.children.splice(idx, 0, wNode);
          parentOf.set(wId, parentWork);
          ops.push({ op: 'move', baseId: wId, newParentId: parentWork.id, index: idx });
        }
      }
    }

    for (let i = 0; i < t.children.length; i++) {
      queue.push({ target: t.children[i], parentTargetId: t.id, childIdx: i });
    }
  }

  // Delete unmatched base nodes (bottom-up so children are deleted before parents)
  const postDelete = (n: MutableAstNode): void => {
    for (const c of n.children.slice()) postDelete(c);
    if (!workToTarget.has(n.id) && n !== baseWork) {
      const p = parentOf.get(n.id);
      if (p) p.children = p.children.filter((c) => c.id !== n.id);
      ops.push({ op: 'delete', baseId: n.id, nodeType: n.type, value: n.value });
    }
  };
  postDelete(baseWork);

  // Align sibling order inside every matched parent so final tree is strictly isomorphic to targetRoot
  const alignOrder = (t: AstNode): void => {
    const wId = targetToWork.get(t.id);
    if (wId !== undefined) {
      const wNode = workById.get(wId)!;
      for (let i = 0; i < t.children.length; i++) {
        const expectedWId = targetToWork.get(t.children[i].id);
        if (expectedWId === undefined) continue;
        const curIdx = wNode.children.findIndex((c) => c.id === expectedWId);
        if (curIdx >= 0 && curIdx !== i) {
          const [moved] = wNode.children.splice(curIdx, 1);
          wNode.children.splice(i, 0, moved);
          ops.push({ op: 'move', baseId: expectedWId, newParentId: wNode.id, index: i });
        }
      }
    }
    for (const c of t.children) alignOrder(c);
  };
  alignOrder(targetRoot);

  return ops;
}

/** Apply a generated edit script to a base AST (used in soundness property tests). */
export function applyEditScript(baseRoot: AstNode, script: readonly EditOp[]): MutableAstNode {
  const root = cloneToMutable(baseRoot);
  const byId = new Map<number, MutableAstNode>();
  const parentOf = new Map<number, MutableAstNode | null>();
  const register = (n: MutableAstNode, p: MutableAstNode | null): void => {
    byId.set(n.id, n);
    parentOf.set(n.id, p);
    for (const c of n.children) register(c, n);
  };
  register(root, null);

  for (const op of script) {
    if (op.op === 'update') {
      const node = byId.get(op.baseId);
      if (node) { node.type = op.nodeType; node.value = op.newValue; }
    } else if (op.op === 'insert') {
      const parent = byId.get(op.parentId);
      const inserted: MutableAstNode = { id: op.node.id, type: op.node.type, value: op.node.value, children: [] };
      byId.set(inserted.id, inserted);
      parentOf.set(inserted.id, parent ?? null);
      if (parent) parent.children.splice(Math.min(op.index, parent.children.length), 0, inserted);
    } else if (op.op === 'move') {
      const node = byId.get(op.baseId);
      const newParent = byId.get(op.newParentId);
      if (node && newParent) {
        const oldParent = parentOf.get(node.id);
        if (oldParent) oldParent.children = oldParent.children.filter((c) => c.id !== node.id);
        newParent.children.splice(Math.min(op.index, newParent.children.length), 0, node);
        parentOf.set(node.id, newParent);
      }
    } else if (op.op === 'delete') {
      const node = byId.get(op.baseId);
      const oldParent = node ? parentOf.get(node.id) : null;
      if (oldParent) oldParent.children = oldParent.children.filter((c) => c.id !== op.baseId);
      byId.delete(op.baseId);
      parentOf.delete(op.baseId);
    }
  }
  return root;
}

/** Check strict structural isomorphism (type, value, ordered children) between two ASTs. */
export function astIsomorphic(a: { readonly type: string; readonly value: string; readonly children: readonly { readonly type: string; readonly value: string; readonly children: readonly any[] }[] }, b: { readonly type: string; readonly value: string; readonly children: readonly { readonly type: string; readonly value: string; readonly children: readonly any[] }[] }): boolean {
  if (a.type !== b.type || a.value !== b.value || a.children.length !== b.children.length) return false;
  for (let i = 0; i < a.children.length; i++) {
    if (!astIsomorphic(a.children[i], b.children[i])) return false;
  }
  return true;
}

/** Alpha-equivalence check for local variable renames inside a method/constructor body. */
function isLocalRenameOnly(baseRoot: AstNode, targetRoot: AstNode): boolean {
  const bMap = new Map<string, string>();
  const tMap = new Map<string, string>();
  let renamed = false;

  const walk = (a: AstNode, b: AstNode): boolean => {
    if (a.type !== b.type || a.children.length !== b.children.length) return false;
    if (a.type === 'Identifier' || a.type === 'Definition') {
      if (a.value === b.value) {
        if ((bMap.has(a.value) && bMap.get(a.value) !== b.value) || (tMap.has(b.value) && tMap.get(b.value) !== a.value)) return false;
        bMap.set(a.value, b.value);
        tMap.set(b.value, a.value);
        return true;
      }
      // Only treat as local rename if consistent 1-to-1 bijection
      const mappedB = bMap.get(a.value);
      const mappedT = tMap.get(b.value);
      if (mappedB !== undefined || mappedT !== undefined) {
        return mappedB === b.value && mappedT === a.value;
      }
      bMap.set(a.value, b.value);
      tMap.set(b.value, a.value);
      renamed = true;
      return true;
    }
    if (a.value !== b.value) return false;
    for (let i = 0; i < a.children.length; i++) if (!walk(a.children[i], b.children[i])) return false;
    return true;
  };
  return walk(baseRoot, targetRoot) && renamed;
}

function findNodeAtRange(tree: Tree, from: number, to: number): SyntaxNode {
  let node = tree.resolveInner(from, 1);
  while (node.parent && node.to < to) node = node.parent;
  return node;
}

function tokenSimilarity(a: string, b: string): number {
  const ta = a.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ').match(/[A-Za-z0-9_$]+|\S/g) ?? [];
  const tb = b.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ').match(/[A-Za-z0-9_$]+|\S/g) ?? [];
  if (!ta.length && !tb.length) return 1;
  if (!ta.length || !tb.length) return 0;
  const counts = new Map<string, number>();
  for (const t of ta) counts.set(t, (counts.get(t) ?? 0) + 1);
  let shared = 0;
  for (const t of tb) {
    const c = counts.get(t) ?? 0;
    if (c > 0) { shared++; counts.set(t, c - 1); }
  }
  return (2 * shared) / (ta.length + tb.length);
}

function stripCommentsAndSpace(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '').replace(/\s+/g, ' ').trim();
}

function entityForJavaKind(kind: string): string {
  if (/^(?:class|interface|enum|record|annotation)$/.test(kind)) return 'java-type';
  if (/^(?:method|constructor|initializer)$/.test(kind)) return 'java-method';
  return 'java-field';
}

function classifyJavaEdit(
  baseText: string,
  targetText: string,
  script: readonly EditOp[],
  baseNodes: Map<number, AstNode>,
  targetNodes: Map<number, AstNode>,
): { facets: Facet[]; evidence: EvidenceFlag[]; summary: string } {
  const facets: Facet[] = [];
  const evidence: EvidenceFlag[] = [];
  const categories = new Set<string>();

  for (const op of script) {
    if (op.op === 'delete' && op.nodeType === 'AssertStatement') {
      evidence.push('assertion-removed');
      categories.add('assert removed');
      facets.push({ name: 'assert', before: 'assert statement' });
    } else if (op.op === 'insert' && (op.node.type === 'Annotation' || op.node.type === 'MarkerAnnotation') && /SuppressWarnings/.test(targetText.slice(op.node.from, op.node.to))) {
      categories.add('@SuppressWarnings added');
      facets.push({ name: 'annotation', after: targetText.slice(op.node.from, op.node.to).trim() });
    } else if (op.op === 'update') {
      const bn = baseNodes.get(op.baseId);
      const tn = targetNodes.get(op.targetId);
      const bSnippet = bn ? baseText.slice(bn.from, bn.to).trim() : op.oldValue;
      const tSnippet = tn ? targetText.slice(tn.from, tn.to).trim() : op.newValue;
      if (op.nodeType === 'Modifiers' || /^(?:public|protected|private|static|final|abstract|synchronized|default|sealed|non-sealed)$/.test(op.oldValue)) {
        categories.add('API modifier');
        facets.push({ name: 'modifier', before: bSnippet, after: tSnippet });
      } else if (op.nodeType === 'BinaryExpression' || op.nodeType === 'ParenthesizedExpression') {
        categories.add('condition');
        facets.push({ name: 'condition', before: bSnippet.slice(0, 120), after: tSnippet.slice(0, 120) });
      } else if (op.nodeType === 'ReturnStatement') {
        categories.add('return');
        facets.push({ name: 'return', before: bSnippet.slice(0, 120), after: tSnippet.slice(0, 120) });
      } else {
        categories.add('expression');
        if (facets.length < 12) facets.push({ name: op.nodeType, before: bSnippet.slice(0, 120), after: tSnippet.slice(0, 120) });
      }
    } else if (op.op === 'insert' || op.op === 'delete') {
      const nt = op.op === 'insert' ? op.node.type : op.nodeType;
      if (nt === 'FormalParameter' || nt === 'TypeParameters' || nt === 'Throws' || nt === 'Superclass' || nt === 'SuperInterfaces' || nt === 'Permits' || nt === 'RecordComponent') {
        categories.add('API signature');
        facets.push({ name: nt, ...(op.op === 'insert' ? { after: targetText.slice(op.node.from, op.node.to).trim().slice(0, 120) } : { before: op.value || nt }) });
      } else if (nt === 'IfStatement' || nt === 'SwitchBlockStatementGroup' || nt === 'SwitchRule') {
        categories.add('branch');
        facets.push({ name: 'branch', ...(op.op === 'insert' ? { after: nt } : { before: nt }) });
      } else if (nt === 'ForStatement' || nt === 'EnhancedForStatement' || nt === 'WhileStatement' || nt === 'DoStatement') {
        categories.add('loop');
        facets.push({ name: 'loop', ...(op.op === 'insert' ? { after: nt } : { before: nt }) });
      } else if (nt === 'TryStatement' || nt === 'CatchClause' || nt === 'ThrowStatement') {
        categories.add('exception handling');
        facets.push({ name: nt, ...(op.op === 'insert' ? { after: nt } : { before: nt }) });
      } else if (nt === 'ReturnStatement') {
        categories.add('return');
        facets.push({ name: 'return', ...(op.op === 'insert' ? { after: targetText.slice(op.node.from, op.node.to).trim().slice(0, 120) } : { before: 'return' }) });
      } else if (/Statement$/.test(nt) && facets.length < 12) {
        categories.add('statement');
        facets.push({ name: 'statement', ...(op.op === 'insert' ? { after: targetText.slice(op.node.from, op.node.to).trim().slice(0, 120) } : { before: nt }) });
      }
    }
  }

  // Also check raw assert statements deleted or @SuppressWarnings added when nested inside opaque/larger subtrees
  const baseAsserts = (baseText.match(/\bassert\b/g) ?? []).length;
  const targetAsserts = (targetText.match(/\bassert\b/g) ?? []).length;
  if (targetAsserts < baseAsserts && !evidence.includes('assertion-removed')) {
    evidence.push('assertion-removed');
    categories.add('assert removed');
  }
  if (/@SuppressWarnings\b/.test(targetText) && !/@SuppressWarnings\b/.test(baseText) && !categories.has('@SuppressWarnings added')) {
    categories.add('@SuppressWarnings added');
    facets.push({ name: 'annotation', after: '@SuppressWarnings' });
  }

  const summary = Array.from(categories).slice(0, 3).join(', ') || 'body modified';
  return { facets: facets.slice(0, 16), evidence: Array.from(new Set(evidence)), summary };
}

function javaInventory(doc: JavaDocument, verb: 'new' | 'deleted'): string {
  const types = doc.declarations.filter((d) => /^(?:class|interface|enum|record|annotation)$/.test(d.kind)).length;
  const methods = doc.declarations.filter((d) => /^(?:method|constructor)$/.test(d.kind)).length;
  const fields = doc.declarations.filter((d) => d.kind === 'field' || d.kind === 'constant').length;
  const contracts = doc.blocks.filter((b) => b.kind === 'jml').length;
  const parts: string[] = [];
  if (types) parts.push(`${types} type${types === 1 ? '' : 's'}`);
  if (methods) parts.push(`${methods} method${methods === 1 ? '' : 's'}`);
  if (fields) parts.push(`${fields} field${fields === 1 ? '' : 's'}`);
  if (contracts) parts.push(`${contracts} JML block${contracts === 1 ? '' : 's'}`);
  return `${verb} ${doc.artifact.toLowerCase()}: ${parts.join(', ') || 'empty file'}`;
}

export interface JavaDeclarationMatch {
  readonly base: JavaDefinition;
  readonly target: JavaDefinition;
  readonly provenance: MatchProvenance;
}

/** Pure, deterministic Java structural differ (GumTree + ChangeDistiller + bounds fallbacks). */
export function diffJavaDocuments(
  path: string,
  baseSource: string | undefined,
  targetSource: string | undefined,
  options: { readonly maxNodes?: number; readonly deadlineMs?: number } = {},
): FileDiffResult & { readonly baseDoc: JavaDocument | null; readonly targetDoc: JavaDocument | null; readonly declMatches: readonly JavaDeclarationMatch[] } {
  const startTime = Date.now();
  const maxNodes = options.maxNodes ?? MAX_AST_NODES;
  const deadlineMs = options.deadlineMs ?? WORKER_DEADLINE_MS;
  const baseNorm = baseSource !== undefined ? baseSource.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') : undefined;
  const targetNorm = targetSource !== undefined ? targetSource.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') : undefined;

  if (baseNorm === targetNorm) {
    return { path, differ: 'java', changes: [], baseDoc: null, targetDoc: null, declMatches: [] };
  }

  const url = `file:///${path.replace(/^\/+/, '')}`;
  const baseDoc = baseNorm !== undefined ? parseJavaDocument(baseNorm, url) : null;
  const targetDoc = targetNorm !== undefined ? parseJavaDocument(targetNorm, url) : null;

  // Focus on real member/type declarations (ignore package/import for member diff, handle them for coverage)
  const isMember = (d: JavaDefinition): boolean => d.kind !== 'package' && d.kind !== 'import';
  const baseDecls = (baseDoc?.declarations ?? []).filter(isMember);
  const targetDecls = (targetDoc?.declarations ?? []).filter(isMember);

  const declMatches: JavaDeclarationMatch[] = [];
  const matchedBase = new Set<JavaDefinition>();
  const matchedTarget = new Set<JavaDefinition>();

  // 1. Exact matching by overload key (`kind:qualifiedName`)
  for (const bd of baseDecls) {
    const td = targetDecls.find((c) => !matchedTarget.has(c) && c.kind === bd.kind && c.qualifiedName === bd.qualifiedName);
    if (td) {
      matchedBase.add(bd);
      matchedTarget.add(td);
      declMatches.push({ base: bd, target: td, provenance: 'key' });
    }
  }

  // 2. Tentative rename/move matching among unmatched declarations of compatible kind
  const candidates: { bd: JavaDefinition; td: JavaDefinition; score: number }[] = [];
  for (const bd of baseDecls) {
    if (matchedBase.has(bd)) continue;
    const bSlice = baseNorm!.slice(bd.rangeFrom, bd.rangeTo);
    for (const td of targetDecls) {
      if (matchedTarget.has(td) || bd.kind !== td.kind) continue;
      const tSlice = targetNorm!.slice(td.rangeFrom, td.rangeTo);
      const score = tokenSimilarity(bSlice, tSlice);
      if (score >= 0.55) candidates.push({ bd, td, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  for (const { bd, td } of candidates) {
    if (matchedBase.has(bd) || matchedTarget.has(td)) continue;
    matchedBase.add(bd);
    matchedTarget.add(td);
    declMatches.push({ base: bd, target: td, provenance: 'tentative' });
  }

  const changes: SemanticChange[] = [];
  let seq = 0;
  const nextId = (prefix: string): string => `${prefix}-${++seq}`;
  let partiallyParsed = false;
  let fallbackReason: string | undefined;

  // Check whole-file AST budget once
  const baseBudget = { count: 0, max: maxNodes, partiallyParsed: false };
  const targetBudget = { count: 0, max: maxNodes, partiallyParsed: false };
  let budgetExceeded = false;

  // 3. Diff matched declarations (members first; skip container types if only child members changed)
  for (const match of declMatches) {
    const { base: b, target: t, provenance } = match;
    const bRaw = baseNorm!.slice(b.rangeFrom, b.rangeTo);
    const tRaw = targetNorm!.slice(t.rangeFrom, t.rangeTo);
    if (bRaw === tRaw && b.qualifiedName === t.qualifiedName) continue;

    // For types (class/interface/enum/record), only compare header unless it has no member declarations
    const isType = /^(?:class|interface|enum|record|annotation)$/.test(t.kind);
    const anchors: Anchor[] = [
      { side: 'base', path, from: b.rangeFrom, to: b.rangeTo, line: b.line },
      { side: 'target', path, from: t.rangeFrom, to: t.rangeTo, line: t.line },
    ];
    const entity = entityForJavaKind(t.kind);

    if (isType) {
      const bHeader = bRaw.slice(0, Math.max(0, bRaw.indexOf('{')));
      const tHeader = tRaw.slice(0, Math.max(0, tRaw.indexOf('{')));
      if (stripCommentsAndSpace(bHeader) === stripCommentsAndSpace(tHeader)) continue;
      changes.push({
        id: nextId(entity),
        entity,
        key: t.qualifiedName,
        label: `${t.kind} ${t.qualifiedName}: header changed`,
        kind: provenance === 'tentative' && b.name !== t.name ? 'renamed' : 'modified',
        match: provenance,
        anchors,
        facets: [{ name: 'header', before: stripCommentsAndSpace(bHeader), after: stripCommentsAndSpace(tHeader) }],
        evidence: [],
        children: [],
      });
      continue;
    }

    if (stripCommentsAndSpace(bRaw) === stripCommentsAndSpace(tRaw)) {
      changes.push({
        id: nextId(entity),
        entity,
        key: t.qualifiedName,
        label: `${t.kind} ${t.qualifiedName}: reformatted`,
        kind: 'reformatted',
        match: provenance,
        anchors,
        facets: [],
        verdict: { direction: 'equivalent', impact: [], basis: 'syntactic', assumptions: [] },
        evidence: [],
        children: [],
      });
      continue;
    }

    const remaining = deadlineMs - (Date.now() - startTime);
    if (remaining <= 0 || budgetExceeded) {
      fallbackReason = remaining <= 0 ? `Java AST diff exceeded ${deadlineMs} ms deadline; fell back to declaration diff` : `Java AST exceeded ${maxNodes} nodes; fell back to declaration diff`;
      changes.push({
        id: nextId(entity),
        entity,
        key: t.qualifiedName,
        label: `${t.kind} ${t.qualifiedName}: modified (declaration-level fallback)`,
        kind: provenance === 'tentative' && b.name !== t.name ? 'renamed' : 'modified',
        match: provenance,
        anchors,
        facets: [{ name: 'signature', before: b.signature, after: t.signature }],
        evidence: [],
        children: [],
      });
      continue;
    }

    const bSyn = findNodeAtRange(baseDoc!.tree, b.rangeFrom, b.rangeTo);
    const tSyn = findNodeAtRange(targetDoc!.tree, t.rangeFrom, t.rangeTo);
    const bAst = buildNormalizedAst(baseNorm!, bSyn, baseBudget);
    const tAst = buildNormalizedAst(targetNorm!, tSyn, targetBudget);
    if (baseBudget.partiallyParsed || targetBudget.partiallyParsed) partiallyParsed = true;

    if (!bAst || !tAst) {
      budgetExceeded = true;
      fallbackReason = `Java AST exceeded ${maxNodes} nodes; fell back to declaration diff`;
      changes.push({
        id: nextId(entity),
        entity,
        key: t.qualifiedName,
        label: `${t.kind} ${t.qualifiedName}: modified (declaration-level fallback)`,
        kind: 'modified',
        match: provenance,
        anchors,
        facets: [],
        evidence: [],
        children: [],
      });
      continue;
    }

    if (astIsomorphic(bAst, tAst)) {
      changes.push({
        id: nextId(entity),
        entity,
        key: t.qualifiedName,
        label: `${t.kind} ${t.qualifiedName}: reformatted`,
        kind: 'reformatted',
        match: provenance,
        anchors,
        facets: [],
        verdict: { direction: 'equivalent', impact: [], basis: 'syntactic', assumptions: [] },
        evidence: [],
        children: [],
      });
      continue;
    }

    if (b.qualifiedName === t.qualifiedName && isLocalRenameOnly(bAst, tAst)) {
      changes.push({
        id: nextId(entity),
        entity,
        key: t.qualifiedName,
        label: `${t.kind} ${t.qualifiedName}: local variable renamed only`,
        kind: 'renamed',
        match: provenance,
        anchors,
        facets: [{ name: 'local-rename', before: 'alpha-equivalent', after: 'renamed only' }],
        verdict: { direction: 'equivalent', impact: [], basis: 'syntactic', assumptions: ['alpha-equivalent local variables'] },
        evidence: [],
        children: [],
      });
      continue;
    }

    const { matches: astMatches, reverse: astReverse } = gumTreeMatch(bAst, tAst, Math.max(50, remaining));
    const script = generateEditScript(bAst, tAst, astMatches, astReverse);
    const bMap = collectNodes(bAst).nodes;
    const tMap = collectNodes(tAst).nodes;
    const classified = classifyJavaEdit(baseNorm!, targetNorm!, script, bMap, tMap);

    changes.push({
      id: nextId(entity),
      entity,
      key: t.qualifiedName,
      label: `${t.kind} ${t.qualifiedName}: ${classified.summary}${baseBudget.partiallyParsed || targetBudget.partiallyParsed ? ' (partially parsed)' : ''}`,
      kind: provenance === 'tentative' && b.name !== t.name ? 'renamed' : 'modified',
      match: provenance,
      anchors,
      facets: classified.facets,
      evidence: classified.evidence,
      children: [],
    });
  }

  // Added declarations
  for (const td of targetDecls) {
    if (matchedTarget.has(td)) continue;
    const entity = entityForJavaKind(td.kind);
    changes.push({
      id: nextId(entity),
      entity,
      key: td.qualifiedName,
      label: `${td.kind} ${td.qualifiedName}`,
      kind: 'added',
      anchors: [{ side: 'target', path, from: td.rangeFrom, to: td.rangeTo, line: td.line }],
      facets: [{ name: 'signature', after: td.signature }],
      evidence: [],
      children: [],
    });
  }

  // Removed declarations
  for (const bd of baseDecls) {
    if (matchedBase.has(bd)) continue;
    const entity = entityForJavaKind(bd.kind);
    const bRaw = baseNorm!.slice(bd.rangeFrom, bd.rangeTo);
    const hadAssert = /\bassert\b/.test(bRaw);
    changes.push({
      id: nextId(entity),
      entity,
      key: bd.qualifiedName,
      label: `${bd.kind} ${bd.qualifiedName}`,
      kind: 'removed',
      anchors: [{ side: 'base', path, from: bd.rangeFrom, to: bd.rangeTo, line: bd.line }],
      facets: [{ name: 'signature', before: bd.signature }],
      evidence: hadAssert ? ['assertion-removed'] : [],
      children: [],
    });
  }

  // Imports / package changes
  const baseImports = (baseDoc?.declarations ?? []).filter((d) => d.kind === 'import' || d.kind === 'package');
  const targetImports = (targetDoc?.declarations ?? []).filter((d) => d.kind === 'import' || d.kind === 'package');
  const baseImpSet = new Set(baseImports.map((d) => `${d.kind}:${d.signature}`));
  const targetImpSet = new Set(targetImports.map((d) => `${d.kind}:${d.signature}`));
  for (const ti of targetImports) {
    if (!baseImpSet.has(`${ti.kind}:${ti.signature}`)) {
      changes.push({
        id: nextId('java-import'), entity: 'java-import', key: `${ti.kind}:${ti.signature}`, label: `${ti.kind} ${ti.signature}`,
        kind: 'added', anchors: [{ side: 'target', path, from: ti.rangeFrom, to: ti.rangeTo, line: ti.line }],
        facets: [], evidence: [], children: [],
      });
    }
  }
  for (const bi of baseImports) {
    if (!targetImpSet.has(`${bi.kind}:${bi.signature}`)) {
      changes.push({
        id: nextId('java-import'), entity: 'java-import', key: `${bi.kind}:${bi.signature}`, label: `${bi.kind} ${bi.signature}`,
        kind: 'removed', anchors: [{ side: 'base', path, from: bi.rangeFrom, to: bi.rangeTo, line: bi.line }],
        facets: [], evidence: [], children: [],
      });
    }
  }

  // Coverage invariant: comments, formatting, or top-level edits never disappear
  if (changes.length === 0 && baseNorm !== targetNorm) {
    const sameCode = stripCommentsAndSpace(baseNorm ?? '') === stripCommentsAndSpace(targetNorm ?? '');
    changes.push({
      id: nextId('java-file'),
      entity: 'java-file',
      key: path,
      label: sameCode ? 'Formatting or comments changed' : 'Unclassified Java edit',
      kind: sameCode ? 'reformatted' : 'unclassified',
      anchors: [
        ...(baseNorm !== undefined ? [{ side: 'base' as const, path, from: 0, to: baseNorm.length, line: 1 }] : []),
        ...(targetNorm !== undefined ? [{ side: 'target' as const, path, from: 0, to: targetNorm.length, line: 1 }] : []),
      ],
      facets: [],
      ...(sameCode ? { verdict: { direction: 'equivalent' as const, impact: [] as const, basis: 'syntactic' as const, assumptions: [] as const } } : {}),
      evidence: [],
      children: [],
    });
  }

  const inventory = !baseDoc && targetDoc
    ? javaInventory(targetDoc, 'new')
    : baseDoc && !targetDoc
      ? javaInventory(baseDoc, 'deleted')
      : undefined;

  return {
    path,
    differ: 'java',
    changes,
    ...(inventory ? { inventory } : {}),
    ...(partiallyParsed ? { partiallyParsed: true } : {}),
    ...(fallbackReason ? { fallbackReason } : {}),
    baseDoc,
    targetDoc,
    declMatches,
  };
}
