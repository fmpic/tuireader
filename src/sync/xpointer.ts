/**
 * CREngine XPointer <-> TUIReader chapter character-offset conversion.
 *
 * Matches BookOrbit's `xpointer.utils.ts` and `chapter-text-index.ts` as well as
 * `bookorbit.koplugin/bookorbit_annotations.lua` (`verifyRange` / `repairRange`),
 * so highlights created in TUIReader render natively in BookOrbit's web reader and
 * KOReader devices, and vice versa.
 */

import { parseDocument } from 'htmlparser2';
import { isTag, isText, type ChildNode, type Document, type Element, type Text } from 'domhandler';
import type { BlockNode, BookChapter, ParsedBook } from '../formats/types.js';

export interface XPointerStep {
  name: string;
  index: number;
}

export interface ParsedXPointer {
  docFragmentIndex: number; // 1-based spine index
  steps: XPointerStep[];
  textIndex: number | null;
  offset: number | null;
}

const XPOINTER_RE = /^\/body(?:\[1\])?\/DocFragment(?:\[(\d+)\])?(.*)$/;
const STEP_RE = /^([A-Za-z][\w:-]*)(?:\[(\d+)\])?$/;
const TEXT_STEP_RE = /^text\(\)(?:\[(\d+)\])?$/;

const SKIP_TAGS = new Set(['script', 'style', 'head', 'title', 'noscript', 'meta', 'link']);
const BLOCK_ELEMENTS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'body',
  'caption',
  'center',
  'dd',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
]);

export function normalizeAnnotationText(text: string): string {
  return text.normalize('NFC').replace(/\s+/g, ' ').trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parseXPointer(raw: string | null | undefined): ParsedXPointer | null {
  if (!raw) return null;
  const match = XPOINTER_RE.exec(raw.trim());
  if (!match) return null;
  const docFragmentIndex = match[1] ? Number.parseInt(match[1], 10) : 1;
  if (!Number.isInteger(docFragmentIndex) || docFragmentIndex < 1) return null;

  let rest = match[2] ?? '';
  let offset: number | null = null;
  const offsetMatch = /\.(\d+)$/.exec(rest);
  if (offsetMatch) {
    offset = Number.parseInt(offsetMatch[1]!, 10);
    rest = rest.slice(0, -offsetMatch[0].length);
  }

  const steps: XPointerStep[] = [];
  let textIndex: number | null = null;
  for (const segment of rest.split('/')) {
    if (!segment) continue;
    const textMatch = TEXT_STEP_RE.exec(segment);
    if (textMatch) {
      textIndex = textMatch[1] ? Number.parseInt(textMatch[1], 10) : 1;
      continue;
    }
    if (textIndex !== null) return null;
    const stepMatch = STEP_RE.exec(segment);
    if (!stepMatch) return null;
    steps.push({
      name: stepMatch[1]!,
      index: stepMatch[2] ? Number.parseInt(stepMatch[2], 10) : 1,
    });
  }

  if (offset !== null && textIndex === null) {
    textIndex = 1;
  }

  return { docFragmentIndex, steps, textIndex, offset };
}

function getDocumentElement(root: Document | Element): Element | null {
  let cur: ChildNode | Document | null = root;
  while (cur && cur.parent) {
    cur = cur.parent;
  }
  const doc = cur as Document | null;
  if (!doc || !doc.children) return null;
  const htmlEl = doc.children.find((c): c is Element => isTag(c) && c.name.toLowerCase() === 'html');
  if (htmlEl) return htmlEl;
  return doc.children.find((c): c is Element => isTag(c)) ?? null;
}

function sameNameElementIndex(element: Element): { index: number; count: number } {
  const name = element.name.toLowerCase();
  const siblings = (element.parent?.children ?? []).filter(
    (child): child is Element => isTag(child) && child.name.toLowerCase() === name,
  );
  return { index: siblings.indexOf(element) + 1, count: siblings.length };
}

export function buildXPointerPath(element: Element, docFragmentIndex: number): string | null {
  const documentElement = getDocumentElement(element);
  if (!documentElement) return null;

  const segments: string[] = [];
  let current: ChildNode | Document | null = element;
  while (current && current !== documentElement) {
    if (!isTag(current)) return null;
    const { index, count } = sameNameElementIndex(current);
    if (index === 0) return null;
    segments.unshift(count > 1 ? `${current.name}[${index}]` : current.name);
    current = current.parent;
  }
  if (current !== documentElement) return null;
  return `/body/DocFragment[${docFragmentIndex}]/${segments.join('/')}`;
}

export function buildXPointer(
  element: Element,
  docFragmentIndex: number,
  textIndex: number | null,
  textNodeCount: number,
  offset: number | null,
): string | null {
  const path = buildXPointerPath(element, docFragmentIndex);
  if (!path) return null;
  if (textIndex === null) return path;
  const textStep = textNodeCount > 1 ? `text()[${textIndex}]` : 'text()';
  const suffix = offset !== null ? `.${offset}` : '';
  return `${path}/${textStep}${suffix}`;
}

function resolveXPointerElement(root: Document, steps: XPointerStep[]): Element | null {
  const documentElement = getDocumentElement(root);
  if (!documentElement) return null;
  let current: Element = documentElement;

  for (const step of steps) {
    const children = current.children.filter(
      (child): child is Element =>
        isTag(child) && child.name.toLowerCase() === step.name.toLowerCase(),
    );
    const next = children[step.index - 1];
    if (!next) return null;
    current = next;
  }
  return current;
}

interface DomTextRun {
  parts: { node: Text; rawLength: number }[];
  parent: Element;
  runIndex: number;
  runCount: number;
  collapsedStart: number;
  collapsedLength: number;
  engineRawOffsets: Int32Array;
  engineRawEnd: number;
}

class DomChapterIndex {
  readonly root: Document;
  readonly collapsed: string;
  readonly collapsedCpLength: number;
  readonly runs: DomTextRun[];
  private readonly runByPoint: Int32Array;
  private readonly rawOffsetByPoint: Int32Array;
  private readonly cpByUtf16: Int32Array;
  private readonly runsByParent = new Map<Element, DomTextRun[]>();
  private readonly runInfoByNode = new Map<Text, { run: DomTextRun; rawStart: number }>();

  constructor(rawHtml: string) {
    const wrapped = /<html[\s>]/i.test(rawHtml)
      ? rawHtml
      : /<body[\s>]/i.test(rawHtml)
        ? `<html>${rawHtml}</html>`
        : `<html><body>${rawHtml}</body></html>`;
    this.root = parseDocument(wrapped, { decodeEntities: true });

    const collapsedPoints: string[] = [];
    const runByPoint: number[] = [];
    const rawOffsetByPoint: number[] = [];
    const state = {
      atBoundary: true,
      lastWasSpace: false,
      separatorPending: false,
    };
    const runs: DomTextRun[] = [];

    const docEl = getDocumentElement(this.root);
    const body =
      docEl?.children.find((c): c is Element => isTag(c) && c.name.toLowerCase() === 'body') ??
      docEl;

    const emitRun = (partNodes: Text[], parent: Element) => {
      const run: DomTextRun = {
        parts: partNodes.map((node) => ({ node, rawLength: node.data.length })),
        parent,
        runIndex: 0,
        runCount: 0,
        collapsedStart: collapsedPoints.length,
        collapsedLength: 0,
        engineRawOffsets: new Int32Array(),
        engineRawEnd: 0,
      };
      const runIdx = runs.length;
      let emittedAny = false;
      let rawConcatOffset = 0;
      const engineRawOffsets: number[] = [];
      let engineLastWasSpace = false;
      const whitespaceOnly = run.parts.every((p) => /^[ \t\r\n]*$/.test(p.node.data));

      for (const part of run.parts) {
        this.runInfoByNode.set(part.node, { run, rawStart: rawConcatOffset });
        for (const cp of part.node.data) {
          const engineSpace = /^[ \t\r\n]$/.test(cp);
          if (!whitespaceOnly && (!engineSpace || !engineLastWasSpace)) {
            engineRawOffsets.push(rawConcatOffset);
          }
          engineLastWasSpace = engineSpace;

          if (/\s/.test(cp)) {
            if (!state.atBoundary && !state.lastWasSpace) {
              collapsedPoints.push(' ');
              runByPoint.push(runIdx);
              rawOffsetByPoint.push(rawConcatOffset);
              state.lastWasSpace = true;
              if (!emittedAny) {
                run.collapsedStart = collapsedPoints.length - 1;
                emittedAny = true;
              }
            }
          } else {
            if (state.separatorPending) {
              collapsedPoints.push(' ');
              runByPoint.push(-1);
              rawOffsetByPoint.push(-1);
              state.separatorPending = false;
            }
            if (!emittedAny) {
              run.collapsedStart = collapsedPoints.length;
              emittedAny = true;
            }
            collapsedPoints.push(cp);
            runByPoint.push(runIdx);
            rawOffsetByPoint.push(rawConcatOffset);
            state.atBoundary = false;
            state.lastWasSpace = false;
          }
          rawConcatOffset += cp.length;
        }
      }

      run.collapsedLength = emittedAny ? collapsedPoints.length - run.collapsedStart : 0;
      run.engineRawOffsets = Int32Array.from(engineRawOffsets);
      run.engineRawEnd = rawConcatOffset;
      runs.push(run);
    };

    const walk = (el: Element) => {
      const children = el.children;
      let i = 0;
      while (i < children.length) {
        const child = children[i]!;
        if (isText(child)) {
          const parts: Text[] = [];
          while (i < children.length && isText(children[i]!)) {
            parts.push(children[i] as Text);
            i += 1;
          }
          emitRun(parts, el);
          continue;
        }
        if (isTag(child)) {
          const tag = child.name.toLowerCase();
          if (!SKIP_TAGS.has(tag)) {
            const isBlock = BLOCK_ELEMENTS.has(tag);
            if (isBlock) {
              state.atBoundary = true;
              state.separatorPending = collapsedPoints.length > 0;
            }
            walk(child);
            if (isBlock) {
              state.atBoundary = true;
              state.separatorPending = collapsedPoints.length > 0;
            }
          }
        }
        i += 1;
      }
    };

    if (body) walk(body);

    this.runs = runs;
    this.collapsed = collapsedPoints.join('');
    this.collapsedCpLength = collapsedPoints.length;
    this.runByPoint = Int32Array.from(runByPoint);
    this.rawOffsetByPoint = Int32Array.from(rawOffsetByPoint);

    this.cpByUtf16 = new Int32Array(this.collapsed.length + 1);
    let utf16 = 0;
    for (let cp = 0; cp < collapsedPoints.length; cp += 1) {
      const len = collapsedPoints[cp]!.length;
      for (let k = 0; k < len; k += 1) this.cpByUtf16[utf16 + k] = cp;
      utf16 += len;
    }
    this.cpByUtf16[this.collapsed.length] = collapsedPoints.length;

    for (const run of runs) {
      if (!run.engineRawOffsets.length) continue;
      const list = this.runsByParent.get(run.parent) ?? [];
      list.push(run);
      this.runsByParent.set(run.parent, list);
    }
    for (const list of this.runsByParent.values()) {
      for (let i = 0; i < list.length; i += 1) {
        list[i]!.runIndex = i + 1;
        list[i]!.runCount = list.length;
      }
    }
  }

  runsOfParent(el: Element): DomTextRun[] {
    return this.runsByParent.get(el) ?? [];
  }

  firstRunWithin(node: ChildNode): DomTextRun | null {
    if (isText(node)) {
      return this.runInfoByNode.get(node)?.run ?? null;
    }
    if (isTag(node)) {
      for (const child of node.children) {
        const found = this.firstRunWithin(child);
        if (found) return found;
      }
    }
    return null;
  }

  private utf16IndexOfCp(cpIndex: number): number {
    let lo = 0;
    let hi = this.collapsed.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.cpByUtf16[mid]! < cpIndex) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  extractCollapsed(startCp: number, endCpExclusive: number): string {
    const s = this.utf16IndexOfCp(Math.max(0, startCp));
    const e = this.utf16IndexOfCp(Math.min(endCpExclusive, this.collapsedCpLength));
    return this.collapsed.slice(s, e);
  }

  private rawPointAt(cpIndex: number): { node: Text; offset: number } | null {
    const runIdx = this.runByPoint[cpIndex]!;
    if (runIdx < 0) return null;
    const run = this.runs[runIdx]!;
    let rawOffset = this.rawOffsetByPoint[cpIndex]!;
    for (const part of run.parts) {
      if (rawOffset <= part.rawLength) {
        if (rawOffset === part.rawLength && part !== run.parts[run.parts.length - 1]) {
          rawOffset = 0;
          continue;
        }
        return { node: part.node, offset: rawOffset };
      }
      rawOffset -= part.rawLength;
    }
    return null;
  }

  startPointFromCollapsed(cpIndex: number): { node: Text; offset: number } | null {
    let i = Math.max(0, Math.min(cpIndex, this.collapsedCpLength - 1));
    while (i < this.collapsedCpLength && this.runByPoint[i]! < 0) i += 1;
    if (i >= this.collapsedCpLength) return null;
    return this.rawPointAt(i);
  }

  endPointFromCollapsed(cpExclusive: number): { node: Text; offset: number } | null {
    let i = Math.min(cpExclusive, this.collapsedCpLength) - 1;
    while (i >= 0 && this.runByPoint[i]! < 0) i -= 1;
    if (i < 0) return null;
    const point = this.rawPointAt(i);
    if (!point) return null;
    const cpLen = String.fromCodePoint(
      this.collapsed.codePointAt(this.utf16IndexOfCp(i)) ?? 32,
    ).length;
    return { node: point.node, offset: point.offset + cpLen };
  }

  enginePointOfRawPoint(
    node: Text,
    offset: number,
  ): { run: DomTextRun; offset: number } | null {
    const info = this.runInfoByNode.get(node);
    if (!info || !info.run.engineRawOffsets.length) return null;
    const target = info.rawStart + offset;
    const offsets = info.run.engineRawOffsets;
    let lo = 0;
    let hi = offsets.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid]! < target) lo = mid + 1;
      else hi = mid;
    }
    return { run: info.run, offset: lo };
  }

  collapsedFromRawPoint(node: Text, utf16Offset: number): number | null {
    const info = this.runInfoByNode.get(node);
    if (!info) return null;
    const target = info.rawStart + utf16Offset;
    let lo = info.run.collapsedStart;
    let hi = info.run.collapsedStart + info.run.collapsedLength;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.rawOffsetByPoint[mid]! < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  resolveAnchor(pos: string, exclusiveEnd: boolean): { cp: number; resolved: boolean } | null {
    const parsed = parseXPointer(pos);
    if (!parsed) return null;
    const el = resolveXPointerElement(this.root, parsed.steps);
    if (!el) return null;
    const directRuns = this.runsOfParent(el);
    const run =
      (parsed.textIndex !== null ? directRuns[parsed.textIndex - 1] : null) ??
      this.firstRunWithin(el);
    if (!run) return null;
    if (parsed.offset === null) {
      return {
        cp: exclusiveEnd ? run.collapsedStart + run.collapsedLength : run.collapsedStart,
        resolved: false,
      };
    }
    if (parsed.offset < 0) return null;
    const withinRange = parsed.offset <= run.engineRawOffsets.length;
    const clampedOffset = Math.min(parsed.offset, run.engineRawOffsets.length);
    let rawOffset = run.engineRawOffsets[clampedOffset] ?? run.engineRawEnd;
    for (const part of run.parts) {
      if (rawOffset < part.rawLength || part === run.parts[run.parts.length - 1]) {
        const cp = this.collapsedFromRawPoint(part.node, rawOffset) ?? run.collapsedStart;
        return { cp, resolved: withinRange };
      }
      rawOffset -= part.rawLength;
    }
    return { cp: run.collapsedStart, resolved: false };
  }

  searchNormalized(
    needle: string,
    hintCp: number | null,
  ): { startCp: number; endCp: number; count: number; ambiguous: boolean } | null {
    const norm = normalizeAnnotationText(needle);
    if (!norm) return null;
    const tokens = norm.split(' ').map(escapeRegExp);
    let regex: RegExp;
    try {
      regex = new RegExp(tokens.join('\\s+'), 'g');
    } catch {
      return null;
    }

    let best: { startCp: number; endCp: number; distance: number } | null = null;
    let count = 0;
    let ambiguous = false;

    for (const m of this.collapsed.matchAll(regex)) {
      count += 1;
      const startCp = this.cpByUtf16[m.index!]!;
      const endCp = this.cpByUtf16[m.index! + m[0].length - 1]! + 1;
      const dist = hintCp === null ? 0 : Math.abs(startCp - hintCp);
      if (!best) {
        best = { startCp, endCp, distance: dist };
      } else if (hintCp !== null) {
        if (dist < best.distance) {
          best = { startCp, endCp, distance: dist };
          ambiguous = false;
        } else if (dist === best.distance) {
          ambiguous = true;
        }
      } else {
        ambiguous = true;
      }
    }

    if (!best) return null;
    return { startCp: best.startCp, endCp: best.endCp, count, ambiguous };
  }

  buildRangeXPointer(
    chapterIndex: number,
    startCp: number,
    endCp: number,
  ): { pos0: string; pos1: string } | null {
    const startPt = this.startPointFromCollapsed(startCp);
    const endPt = this.endPointFromCollapsed(endCp);
    if (!startPt || !endPt) return null;
    const eng0 = this.enginePointOfRawPoint(startPt.node, startPt.offset);
    const eng1 = this.enginePointOfRawPoint(endPt.node, endPt.offset);
    if (!eng0 || !eng1) return null;
    const frag = chapterIndex + 1;
    const pos0 = buildXPointer(eng0.run.parent, frag, eng0.run.runIndex, eng0.run.runCount, eng0.offset);
    const pos1 = buildXPointer(eng1.run.parent, frag, eng1.run.runIndex, eng1.run.runCount, eng1.offset);
    if (!pos0 || !pos1) return null;
    return { pos0, pos1 };
  }
}

interface BlockTextIndex {
  normalized: string;
  startOffsets: number[];
  endOffsets: number[];
}

function buildBlockTextIndex(blocks: BlockNode[]): BlockTextIndex {
  const chars: string[] = [];
  const startOffsets: number[] = [];
  const endOffsets: number[] = [];
  let charOffset = 0;
  let lastWasSpace = true;

  const appendText = (raw: string, baseOffset: number) => {
    let localOff = baseOffset;
    if (chars.length > 0 && !lastWasSpace) {
      chars.push(' ');
      startOffsets.push(-1);
      endOffsets.push(-1);
      lastWasSpace = true;
    }
    for (const ch of raw) {
      const isWs = /\s/.test(ch);
      if (isWs) {
        if (!lastWasSpace) {
          chars.push(' ');
          startOffsets.push(localOff);
          endOffsets.push(localOff + ch.length);
          lastWasSpace = true;
        }
      } else {
        chars.push(ch);
        startOffsets.push(localOff);
        endOffsets.push(localOff + ch.length);
        lastWasSpace = false;
      }
      localOff += ch.length;
    }
  };

  const walk = (list: BlockNode[]) => {
    for (const block of list) {
      switch (block.type) {
        case 'heading': {
          if (block.text.length > 0) appendText(block.text, charOffset);
          charOffset += Math.max(1, block.text.length);
          break;
        }
        case 'paragraph':
        case 'list_item': {
          const text = block.spans.map((s) => s.text).join('');
          if (text.length > 0) appendText(text, charOffset);
          charOffset += Math.max(1, text.length);
          break;
        }
        case 'blockquote': {
          const before = charOffset;
          walk(block.blocks);
          if (charOffset === before) charOffset += 1;
          break;
        }
        case 'code': {
          for (const line of block.lines) {
            if (line.length > 0) appendText(line, charOffset);
            charOffset += line.length + 1;
          }
          break;
        }
        case 'hr':
          charOffset += 4;
          break;
        case 'image':
          charOffset += 120;
          break;
      }
    }
  };

  walk(blocks);
  while (chars.length > 0 && chars[chars.length - 1] === ' ') {
    chars.pop();
    startOffsets.pop();
    endOffsets.pop();
  }

  return { normalized: chars.join(''), startOffsets, endOffsets };
}

function findInBlockIndex(
  blockIdx: BlockTextIndex,
  needle: string,
  hintCharOffset: number | null,
): { startOffset: number; endOffset: number; count: number; ambiguous: boolean } | null {
  const norm = normalizeAnnotationText(needle);
  if (!norm || !blockIdx.normalized) return null;

  // Allow CJK text that had spaces removed during HTML block parsing to match even if needle had spaces or vice versa
  const tokens = norm.split(' ').map(escapeRegExp);
  let regex: RegExp;
  try {
    regex = new RegExp(tokens.join('\\s*'), 'g');
  } catch {
    return null;
  }

  // Map UTF-16 index in blockIdx.normalized -> code-point index in startOffsets/endOffsets
  const cpByUtf16 = new Int32Array(blockIdx.normalized.length + 1);
  let u16 = 0;
  let cpIdx = 0;
  for (const ch of blockIdx.normalized) {
    for (let k = 0; k < ch.length; k += 1) cpByUtf16[u16 + k] = cpIdx;
    u16 += ch.length;
    cpIdx += 1;
  }
  cpByUtf16[blockIdx.normalized.length] = cpIdx;

  let best: { startOffset: number; endOffset: number; distance: number } | null = null;
  let count = 0;
  let ambiguous = false;

  for (const m of blockIdx.normalized.matchAll(regex)) {
    if (!m[0]) continue;
    let firstCp = cpByUtf16[m.index!]!;
    let lastCp = cpByUtf16[m.index! + m[0].length - 1]!;
    while (firstCp <= lastCp && blockIdx.startOffsets[firstCp]! < 0) firstCp += 1;
    while (lastCp >= firstCp && blockIdx.endOffsets[lastCp]! < 0) lastCp -= 1;
    if (firstCp > lastCp) continue;

    const sOff = blockIdx.startOffsets[firstCp]!;
    const eOff = blockIdx.endOffsets[lastCp]!;
    count += 1;
    const dist = hintCharOffset === null ? 0 : Math.abs(sOff - hintCharOffset);

    if (!best) {
      best = { startOffset: sOff, endOffset: eOff, distance: dist };
    } else if (hintCharOffset !== null) {
      if (dist < best.distance) {
        best = { startOffset: sOff, endOffset: eOff, distance: dist };
        ambiguous = false;
      } else if (dist === best.distance) {
        ambiguous = true;
      }
    } else {
      ambiguous = true;
    }
  }

  if (!best) return null;
  return {
    startOffset: best.startOffset,
    endOffset: best.endOffset,
    count,
    ambiguous,
  };
}

const domIndexCache = new WeakMap<BookChapter, DomChapterIndex>();
const blockIndexCache = new WeakMap<BookChapter, BlockTextIndex>();

function getDomIndex(chapter: BookChapter): DomChapterIndex | null {
  if (!chapter.rawHtml) return null;
  let cached = domIndexCache.get(chapter);
  if (!cached) {
    cached = new DomChapterIndex(chapter.rawHtml);
    domIndexCache.set(chapter, cached);
  }
  return cached;
}

function getBlockIndex(chapter: BookChapter): BlockTextIndex {
  let cached = blockIndexCache.get(chapter);
  if (!cached) {
    cached = buildBlockTextIndex(chapter.blocks);
    blockIndexCache.set(chapter, cached);
  }
  return cached;
}

/**
 * Generates CREngine-compatible `(pos0, pos1)` XPointers from a TUIReader highlight.
 */
export function chapterHighlightToXPointer(
  chapter: BookChapter,
  startOffset: number,
  endOffset: number,
  text: string,
): { pos0: string; pos1: string } {
  const dom = getDomIndex(chapter);
  if (dom && dom.collapsedCpLength > 0 && text.trim()) {
    const hintCp = Math.round(
      (Math.max(0, startOffset) / Math.max(1, chapter.charCount)) * dom.collapsedCpLength,
    );
    const match = dom.searchNormalized(text, hintCp);
    if (match) {
      const pair = dom.buildRangeXPointer(chapter.index, match.startCp, match.endCp);
      if (pair) return pair;
    }
  }

  const frag = chapter.index + 1;
  return {
    pos0: `/body/DocFragment[${frag}]/body/p/text().${Math.max(0, startOffset)}`,
    pos1: `/body/DocFragment[${frag}]/body/p/text().${Math.max(startOffset + 1, endOffset)}`,
  };
}

export type ResolvedBookXPointer =
  | {
      ok: true;
      chapterIndex: number;
      startOffset: number;
      endOffset: number;
      text: string;
      pos0: string;
      pos1: string;
      corrected: boolean;
    }
  | {
      ok: false;
      reason: string;
    };

/**
 * Verifies or repairs an incoming BookOrbit / KOReader XPointer range against a `ParsedBook`,
 * matching `BookOrbitAnnotations.applyLive` (`verifyRange` + `repairRange`).
 */
export function resolveXPointerInBook(
  book: ParsedBook,
  entry: { pos0?: string | null; pos1?: string | null; text?: string | null },
): ResolvedBookXPointer {
  const wantedText = entry.text ? normalizeAnnotationText(entry.text) : '';
  const p0 = parseXPointer(entry.pos0);
  const p1 = entry.pos1 ? parseXPointer(entry.pos1) : null;

  // Case 1: Valid DocFragment index pointing to a specific chapter
  if (p0 && p0.docFragmentIndex >= 1 && p0.docFragmentIndex <= book.chapters.length) {
    const chapterIndex = p0.docFragmentIndex - 1;
    const chapter = book.chapters[chapterIndex]!;
    const dom = getDomIndex(chapter);
    const blockIdx = getBlockIndex(chapter);

    if (dom && dom.collapsedCpLength > 0) {
      const anchor0 = entry.pos0 ? dom.resolveAnchor(entry.pos0, false) : null;
      const anchor1 = entry.pos1 ? dom.resolveAnchor(entry.pos1, true) : null;
      const hintCharOffset =
        anchor0 !== null
          ? Math.round((anchor0.cp / Math.max(1, dom.collapsedCpLength)) * chapter.charCount)
          : null;

      // Exact structural verification when both endpoints resolve in DOM
      if (
        anchor0 &&
        anchor1 &&
        anchor0.resolved &&
        anchor1.resolved &&
        anchor1.cp > anchor0.cp &&
        (!p1 || p1.docFragmentIndex === p0.docFragmentIndex)
      ) {
        const extractedDom = normalizeAnnotationText(dom.extractCollapsed(anchor0.cp, anchor1.cp));
        if (!wantedText || extractedDom === wantedText) {
          const targetNeedle = wantedText || extractedDom;
          const blockHit = findInBlockIndex(blockIdx, targetNeedle, hintCharOffset ?? 0);
          if (blockHit && (!blockHit.ambiguous || hintCharOffset !== null)) {
            return {
              ok: true,
              chapterIndex,
              startOffset: blockHit.startOffset,
              endOffset: blockHit.endOffset,
              text: entry.text?.trim() || extractedDom,
              pos0: entry.pos0!,
              pos1: entry.pos1 || entry.pos0!,
              corrected: false,
            };
          }
        }
      }

      // Repair by text search within chapter (with structural hint if pos0 resolved)
      if (wantedText) {
        const blockHit = findInBlockIndex(blockIdx, wantedText, hintCharOffset);
        if (blockHit) {
          if (blockHit.count > 1 && (hintCharOffset === null || blockHit.ambiguous)) {
            return { ok: false, reason: 'ambiguous_repeated_text' };
          }
          const repaired = chapterHighlightToXPointer(
            chapter,
            blockHit.startOffset,
            blockHit.endOffset,
            entry.text!,
          );
          return {
            ok: true,
            chapterIndex,
            startOffset: blockHit.startOffset,
            endOffset: blockHit.endOffset,
            text: entry.text!.trim(),
            pos0: repaired.pos0,
            pos1: repaired.pos1,
            corrected: repaired.pos0 !== entry.pos0 || repaired.pos1 !== entry.pos1,
          };
        }
      }

      return { ok: false, reason: 'unverifiable_in_chapter' };
    }

    // Chapter without rawHtml (e.g. synthetic test chapter): check fallback offsets + block search
    const hintOff = p0.offset !== null ? p0.offset : null;
    if (wantedText) {
      const blockHit = findInBlockIndex(blockIdx, wantedText, hintOff);
      if (blockHit) {
        if (blockHit.count > 1 && (hintOff === null || blockHit.ambiguous)) {
          return { ok: false, reason: 'ambiguous_repeated_text' };
        }
        const exactOffsets =
          p0.offset === blockHit.startOffset && p1?.offset === blockHit.endOffset;
        const repaired = exactOffsets
          ? { pos0: entry.pos0!, pos1: entry.pos1! }
          : chapterHighlightToXPointer(
              chapter,
              blockHit.startOffset,
              blockHit.endOffset,
              entry.text!,
            );
        return {
          ok: true,
          chapterIndex,
          startOffset: blockHit.startOffset,
          endOffset: blockHit.endOffset,
          text: entry.text!.trim(),
          pos0: repaired.pos0,
          pos1: repaired.pos1,
          corrected: !exactOffsets,
        };
      }
    }
    return { ok: false, reason: 'unverifiable_without_html' };
  }

  // Case 2: Broken/unparsable XPointer — only repair if text appears uniquely across the entire book
  if (!wantedText) {
    return { ok: false, reason: 'unparsable_xpointer' };
  }

  const globalHits: { chapter: BookChapter; startOffset: number; endOffset: number }[] = [];
  for (const ch of book.chapters) {
    const blockIdx = getBlockIndex(ch);
    const hit = findInBlockIndex(blockIdx, wantedText, null);
    if (hit) {
      if (hit.count > 1) {
        return { ok: false, reason: 'ambiguous_repeated_text' };
      }
      globalHits.push({ chapter: ch, startOffset: hit.startOffset, endOffset: hit.endOffset });
      if (globalHits.length > 1) {
        return { ok: false, reason: 'ambiguous_repeated_text' };
      }
    }
  }

  if (globalHits.length === 1) {
    const only = globalHits[0]!;
    const repaired = chapterHighlightToXPointer(
      only.chapter,
      only.startOffset,
      only.endOffset,
      entry.text!,
    );
    return {
      ok: true,
      chapterIndex: only.chapter.index,
      startOffset: only.startOffset,
      endOffset: only.endOffset,
      text: entry.text!.trim(),
      pos0: repaired.pos0,
      pos1: repaired.pos1,
      corrected: true,
    };
  }

  return { ok: false, reason: 'text_not_found' };
}
