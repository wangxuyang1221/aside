// Aside 0.6.0-alpha observation (G2 + S3 inspect), unified target resolution,
// and unified edit & DOM/business-identity guards.

import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import type { Frame, JSHandle, Locator, Page } from 'playwright-core'
import { clean, fail, guard, jsonBytes, safeURL, token } from './errors.js'
import {
  FrameTracker,
  frameOrigin,
  frameOriginChain,
  type FrameChainLink,
  type FrameInfo,
  type FrameSignal,
} from './frames.js'
import {
  defaultSettings,
  originAllowed,
  replaceAuthorized,
  type EffectiveSettings,
  type Policy,
  type Rules,
} from './policy.js'
import type { FocusInfo, NodeInfo } from './tools.js'

// --- Public 0.6 Target & Inspect Types ---

export type NodeTarget =
  | string
  | { ref: string }
  | { css: string; frame?: string; hint?: string }
  | { role: string; name?: string; frame?: string }
  | { text: string; frame?: string }
  | { label: string; frame?: string }
  | { testId: string; frame?: string }

export type TreeCondition =
  | { text: string }
  | { gone: string }
  | { role: string }
  | { host: string }
  | { path: string }
  | { url: string }

export type TreeFindOptions = {
  query: string
  regex?: boolean
  limit?: number
  neighbors?: number
}

export type TreeWhenOptions = {
  conditions: TreeCondition[]
  match?: 'all' | 'any'
  timeoutMs?: number
}

export type InspectTreeInput = {
  page?: string
  cache?: boolean
  kind?: 'tree'
  when?: TreeWhenOptions
  target?: NodeTarget
  depth?: number
  boxes?: boolean
  values?: boolean
  find?: TreeFindOptions
}

export type InspectTextOrLinksInput = {
  page?: string
  cache?: boolean
  kind: 'text' | 'links'
  target?: NodeTarget
}

export type InspectExistsInput = {
  page?: string
  kind: 'exists'
  target: NodeTarget
}

export type InspectDiffInput = {
  page?: string
  cache?: boolean
  kind: 'diff'
  base: string
}

export type InspectCursorInput = {
  page?: string
  cursor: string
}

export type InspectInput =
  | InspectTreeInput
  | InspectTextOrLinksInput
  | InspectExistsInput
  | InspectDiffInput
  | InspectCursorInput

export type LinkEntry = {
  text: string
  link: string
  href?: string
  ref?: string
}

export type DiffChange = {
  index: number
  remove: number
  insert: NodeInfo[]
}

export type InspectBase = {
  page: string
  version: string
  document: string
  title?: string
  url?: string
  signals?: string[]
  focus?: FocusInfo
  frames?: FrameInfo[]
  more?: string
  gaps?: string[]
  ariaYaml?: string
}

export type InspectResult =
  | (InspectBase & { kind: 'tree'; nodes: NodeInfo[]; total?: number })
  | (InspectBase & { kind: 'text'; text: string })
  | (InspectBase & { kind: 'links'; links: LinkEntry[] })
  | (InspectBase & { kind: 'exists'; exists: boolean })
  | (InspectBase & { kind: 'diff'; base: string; changes: DiffChange[] })

export type ElementWitness = {
  nodeId: number
  tag: string
  type: string
  name: string
  id: string
  ariaLabel: string
  labelText: string
  formAction: string
  formId: string
  formName: string
  role: string
  href: string
  dataAttrs: Record<string, string>
  editable: boolean
  sensitive: boolean
  editEpoch: number
  elementEditEpoch: number
  userEdited: boolean
  editedAfterAttach: boolean
  clearedAfterEdit: boolean
  hadPreAttachValue: boolean
  hasNonEmptyValue: boolean
  agentWritten: boolean
  agentValueMatches: boolean
  valueDigest: string
}

export type ResolvedTarget = {
  locator: Locator
  frame: Frame
  frameId: string
  document: string
  frameChain: FrameChainLink[]
  witness: ElementWitness
  ref?: string
  selector?: string
}

export type ResolveTargetOptions = {
  timeoutMs?: number
  signal?: AbortSignal
  notFoundCode?: 'NOT_FOUND' | 'STALE_TARGET' | 'STALE_REF'
  checkValue?: boolean
}

export type AssertEditableSafeOptions = {
  replaceRef?: string
  frame?: Frame
  allowReplaceRef?: boolean
  witness?: ElementWitness
}

export type LinkTicketRecord = {
  ticket: string
  url: string
  origin: string
  document: string
  frameId: string
  text: string
  ref?: string
}

export type ObservationsOptions = {
  policy?: Pick<Policy, 'replace' | 'settings'>
  profile?: string
  frameTracker?: FrameTracker
}

// --- Internal Types ---

type RawAriaTree = {
  role: string
  name?: string
  text?: string
  ref?: string
  url?: string
  children?: (RawAriaTree | string)[]
  box?: { x: number; y: number; width: number; height: number }
  [key: string]: unknown
}

type StoredRef = {
  ref: string
  native: string
  frame: Frame
  frameId: string
  document: string
  frameChain: FrameChainLink[]
  snapshotVersion: string
  witness: ElementWitness
  valueDigest: string
  editEpoch: number
  href?: string
  linkIndex?: number
  name?: string
  selector?: string
}

type ReplaceTokenRecord = {
  token: string
  ref?: string
  selector: string
  document: string
  frameChain: FrameChainLink[]
  witness: ElementWitness
  editEpoch: number
  used: boolean
  createdAt: number
}

type StoredSnapshot = {
  version: string
  document: string
  createdAt: number
  projection: {
    target?: NodeTarget
    depth?: number
    boxes?: boolean
    values?: boolean
    find?: TreeFindOptions
  }
  nodes: NodeInfo[]
}

type CursorEntry = {
  cursor: string
  page: string
  document: string
  version: string
  kind: 'tree' | 'text' | 'links' | 'diff'
  expiresAt: number
  title?: string
  url?: string
  signals?: string[]
  focus?: FocusInfo
  frames?: FrameInfo[]
  gaps?: string[]
  total?: number
  base?: string
  // Frozen payload items
  nodes?: NodeInfo[]
  links?: LinkEntry[]
  changes?: DiffChange[]
  text?: string
  offset: number
}

// --- Constants & Helpers ---

export const SECRET_FIELDS =
  'input[type=password],input[autocomplete*=password],input[autocomplete=one-time-code],input[autocomplete^=cc-]'

const MAX_REFS = 4096
const MAX_REPLACE_REFS = 1024
const MAX_SNAPSHOTS = 16
const SNAPSHOT_TTL_MS = 120_000
const MAX_CURSORS = 32
const CURSOR_TTL_MS = 60_000
const MAX_LINKS = 2048
const MAX_REGEX_LEN = 1024
const MAX_CANDIDATES = 5

const NESTED_QUANTIFIER_RE = /\([^)]*[*+{][^)]*\)\s*[*+{]/

const BUSINESS_DATA_KEYS = [
  'data-record',
  'data-record-id',
  'data-order',
  'data-order-id',
  'data-id',
  'data-item',
  'data-item-id',
  'data-entity',
  'data-entity-id',
  'data-key',
  'data-account',
  'data-account-id',
  'data-user-id',
  'data-customer-id',
  'data-invoice-id',
  'data-testid',
]

const EDIT_OBSERVER_SCRIPT = `(() => {
  const SYM = Symbol.for('__aside_edit_observer_v6__');
  if (window[SYM]) return;
  let editEpoch = 0;
  let nextNodeId = 1;
  let agentWriteDepth = 0;
  const nodeIds = new WeakMap();
  const records = new WeakMap();

  const isEditableEl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === 'textarea' || tag === 'select') return true;
    if (tag === 'input') {
      const t = (el.type || 'text').toLowerCase();
      return !['button', 'submit', 'reset', 'image', 'hidden'].includes(t);
    }
    if (el.isContentEditable) return true;
    const role = (el.getAttribute('role') || '').toLowerCase();
    return ['textbox', 'searchbox', 'spinbutton', 'combobox'].includes(role);
  };

  const isSensitiveEl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    try {
      return el.matches(${JSON.stringify(SECRET_FIELDS)});
    } catch {
      return false;
    }
  };

  const readVal = (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'checkbox' || t === 'radio') return el.checked ? '1' : '0';
      return typeof el.value === 'string' ? el.value : '';
    }
    if (tag === 'textarea' || tag === 'select') {
      return typeof el.value === 'string' ? el.value : '';
    }
    if (el.isContentEditable) {
      return el.textContent || '';
    }
    return '';
  };

  const hashText = (str) => {
    // Non-reversible FNV-1a 64-bit pair digest so secrets never leave page plaintext
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 ^= ch;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= ch + (i & 0xff);
      h2 = Math.imul(h2, 0x85ebca6b);
    }
    return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0') + ':' + str.length;
  };

  const hasInitialNonEmpty = (el, val) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'checkbox' || t === 'radio') return el.checked !== el.defaultChecked;
      if (t === 'range') {
        const attrVal = el.getAttribute('value');
        if (attrVal !== null) return el.value !== attrVal;
        const min = el.min !== '' ? Number(el.min) : 0;
        const max = el.max !== '' ? Number(el.max) : 100;
        const mid = max < min ? min : min + (max - min) / 2;
        return Number(el.value) !== mid;
      }
      if (t === 'color') {
        const attrVal = el.getAttribute('value');
        return el.value.toLowerCase() !== (attrVal !== null ? attrVal.toLowerCase() : '#000000');
      }
      return val.length > 0;
    }
    if (tag === 'select') {
      const opts = el.options ? Array.from(el.options) : [];
      if (opts.some((o) => o.defaultSelected)) {
        return opts.some((o) => o.selected !== o.defaultSelected);
      }
      if (el.multiple) return opts.some((o) => o.selected);
      const firstEnabled = opts.findIndex((o) => !o.disabled);
      return opts.some((o, idx) => o.selected !== (idx === firstEnabled));
    }
    if (tag === 'textarea') return val.length > 0;
    if (el.isContentEditable) return val.trim().length > 0;
    return false;
  };

  const getNodeId = (el) => {
    let id = nodeIds.get(el);
    if (!id) {
      id = nextNodeId++;
      nodeIds.set(el, id);
    }
    return id;
  };

  const ensureRecord = (el) => {
    let rec = records.get(el);
    if (!rec) {
      const val = readVal(el);
      rec = {
        initialHash: hashText(val),
        hadPreAttachValue: hasInitialNonEmpty(el, val),
        userEdited: false,
        editedAfterAttach: false,
        clearedAfterEdit: false,
        lastEditEpoch: 0,
        agentWritten: false,
        agentLastHash: '',
      };
      records.set(el, rec);
    }
    return rec;
  };

  const findEditableTarget = (target) => {
    let cur = target && target.nodeType === 3 ? target.parentElement : target;
    while (cur && cur.nodeType === 1) {
      if (isEditableEl(cur)) return cur;
      cur = cur.parentElement;
    }
    return null;
  };

  const onUserEvent = (ev) => {
    const el = findEditableTarget(ev.target);
    if (!el) return;
    const rec = ensureRecord(el);
    const val = readVal(el);
    const digest = hashText(val);
    if (agentWriteDepth > 0) {
      rec.agentWritten = true;
      rec.agentLastHash = digest;
      return;
    }
    if (ev.type === 'keydown') {
      const key = ev.key || '';
      if (['Tab', 'Shift', 'Control', 'Alt', 'Meta', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'CapsLock'].includes(key)) {
        return;
      }
    }
    editEpoch++;
    rec.userEdited = true;
    rec.editedAfterAttach = true;
    rec.lastEditEpoch = editEpoch;
    rec.agentWritten = false;
    if (val.length === 0) rec.clearedAfterEdit = true;
  };

  for (const type of ['beforeinput', 'input', 'change', 'keydown', 'paste', 'cut', 'compositionstart', 'drop']) {
    document.addEventListener(type, onUserEvent, true);
  }

  // Snapshot any already-populated editable elements present at attach time
  try {
    const existing = document.querySelectorAll('input,textarea,select,[contenteditable],[role="textbox"],[role="searchbox"],[role="spinbutton"],[role="combobox"]');
    for (const el of existing) {
      getNodeId(el);
      ensureRecord(el);
    }
  } catch {}

  const api = {
    getEpoch() {
      return editEpoch;
    },
    startAgentWrite() {
      agentWriteDepth++;
    },
    endAgentWrite(el) {
      if (agentWriteDepth > 0) agentWriteDepth--;
      if (el && el.nodeType === 1 && isEditableEl(el)) {
        const rec = ensureRecord(el);
        const val = readVal(el);
        rec.agentWritten = true;
        rec.agentLastHash = hashText(val);
        rec.userEdited = false;
        rec.editedAfterAttach = false;
        rec.clearedAfterEdit = false;
        rec.hadPreAttachValue = false;
      }
    },
    inspect(el, extraDataKeys) {
      const nodeId = getNodeId(el);
      const editable = isEditableEl(el);
      const sensitive = isSensitiveEl(el);
      const rec = editable ? ensureRecord(el) : null;
      const val = editable ? readVal(el) : '';
      const valHash = editable ? hashText(val) : '';

      // Detect out-of-band value changes (e.g., script/human edit while detached from listener)
      if (rec && editable) {
        if (rec.agentWritten && valHash !== rec.agentLastHash) {
          editEpoch++;
          rec.userEdited = true;
          rec.editedAfterAttach = true;
          rec.lastEditEpoch = editEpoch;
          rec.agentWritten = false;
          if (val.length === 0) rec.clearedAfterEdit = true;
        } else if (!rec.agentWritten && valHash !== rec.initialHash && !rec.userEdited) {
          editEpoch++;
          rec.userEdited = true;
          rec.editedAfterAttach = true;
          rec.lastEditEpoch = editEpoch;
          if (val.length === 0) rec.clearedAfterEdit = true;
        }
      }

      const tag = el.tagName ? el.tagName.toLowerCase() : '';
      const type = tag === 'input' ? String(el.type || 'text').toLowerCase() : '';
      const name = el.getAttribute ? (el.getAttribute('name') || '') : '';
      const id = el.id || '';
      const ariaLabel = el.getAttribute ? (el.getAttribute('aria-label') || '') : '';
      let labelText = '';
      try {
        if (el.labels && el.labels.length) {
          labelText = Array.from(el.labels).map((l) => (l.textContent || '').trim()).filter(Boolean).join(' ');
        } else if (el.getAttribute && el.getAttribute('aria-labelledby')) {
          const ids = el.getAttribute('aria-labelledby').split(/\\s+/).filter(Boolean);
          labelText = ids.map((refId) => (document.getElementById(refId)?.textContent || '').trim()).filter(Boolean).join(' ');
        }
      } catch {}

      const form = el.form || (el.closest ? el.closest('form') : null);
      const formAction = form ? String(form.action || '') : '';
      const formId = form ? String(form.id || '') : '';
      const formName = form && form.getAttribute ? String(form.getAttribute('name') || '') : '';
      const role = el.getAttribute ? String(el.getAttribute('role') || '') : '';
      const href = tag === 'a' || tag === 'area' ? String(el.href || '') : '';

      const keys = Array.isArray(extraDataKeys) ? extraDataKeys : [];
      const dataAttrs = {};
      // Capture business identity data-* attributes on the element and nearest record/order ancestors
      for (const attr of Array.from(el.attributes || [])) {
        if (attr.name.startsWith('data-') && (keys.includes(attr.name) || /record|order|item|entity|account|invoice|id|key/i.test(attr.name))) {
          dataAttrs['self:' + attr.name] = String(attr.value).slice(0, 256);
        }
      }
      let anc = el.parentElement;
      let depth = 0;
      while (anc && depth < 8) {
        for (const k of keys) {
          const v = anc.getAttribute && anc.getAttribute(k);
          if (v !== null && v !== undefined && !(('anc:' + k) in dataAttrs)) {
            dataAttrs['anc:' + k] = String(v).slice(0, 256);
          }
        }
        anc = anc.parentElement;
        depth++;
      }

      const hasNonEmpty = editable ? hasInitialNonEmpty(el, val) : false;

      return {
        nodeId,
        tag,
        type,
        name: name.slice(0, 256),
        id: id.slice(0, 256),
        ariaLabel: ariaLabel.slice(0, 256),
        labelText: labelText.slice(0, 256),
        formAction: formAction.slice(0, 512),
        formId: formId.slice(0, 256),
        formName: formName.slice(0, 256),
        role: role.slice(0, 128),
        href: href.slice(0, 1024),
        dataAttrs,
        editable,
        sensitive,
        editEpoch,
        elementEditEpoch: rec ? rec.lastEditEpoch : 0,
        userEdited: rec ? rec.userEdited : false,
        editedAfterAttach: rec ? rec.editedAfterAttach : false,
        clearedAfterEdit: rec ? rec.clearedAfterEdit : false,
        hadPreAttachValue: rec ? rec.hadPreAttachValue : false,
        hasNonEmptyValue: hasNonEmpty,
        agentWritten: rec ? rec.agentWritten : false,
        agentValueMatches: rec ? (rec.agentWritten && rec.agentLastHash === valHash) : false,
        valueDigest: valHash,
      };
    },
  };

  Object.defineProperty(window, SYM, {
    value: api,
    enumerable: false,
    configurable: false,
    writable: false,
  });
})();`

function cssAttrEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function safeAttrName(name: string): string {
  return /^[a-zA-Z_][a-zA-Z0-9_:-]*$/.test(name) ? name : 'data-testid'
}

export function origins(frame: Frame): string[] {
  return frameOriginChain(frame)
}

export function fieldInfo(element: Element, selectors: string[]) {
  const el = element as HTMLInputElement
  // Redaction applies to every match. Only grant delivery requires a unique target.
  const matches = selectors.filter((s) => {
    try {
      return el.matches(s)
    } catch {
      return false
    }
  })
  return {
    type: el.type,
    connected: el.isConnected,
    focus: el === el.ownerDocument.activeElement,
    action: el.form?.action || el.ownerDocument.URL,
    sensitive: el.matches(
      'input[type=password],input[autocomplete*=password],input[autocomplete=one-time-code],input[autocomplete^=cc-]',
    ),
    value: el.value,
    matches,
    uniqueSelectors: matches.filter((s) => el.ownerDocument.querySelectorAll(s).length === 1),
  }
}

export type Field = ReturnType<typeof fieldInfo>

export function permitted(rule: Rules, frame: Frame, field: Field): boolean {
  return (
    rule.expires > Date.now() &&
    rule.uses > 0 &&
    JSON.stringify(rule.origins) === JSON.stringify(origins(frame)) &&
    field.connected &&
    field.uniqueSelectors.includes(rule.selector) &&
    field.type === rule.type &&
    field.action === rule.action
  )
}

export function parseBoundedRegex(pattern: string): { source: string; flags: string } {
  if (!pattern || pattern.length > MAX_REGEX_LEN) {
    fail('INVALID_ARGUMENT', 'filter', 'none', 'fix', { reason: 'regex pattern too long or empty' })
  }
  let source = pattern
  let flags = 'i'
  if (pattern.startsWith('/') && pattern.length > 1) {
    const literal = /^\/((?:[^/\\]|\\.)+)\/([a-zA-Z]*)$/.exec(pattern)
    if (literal && (literal[2] === '' || literal[2] === 'i')) {
      source = literal[1]
      flags = literal[2]
    } else if (literal && /^[gimsuvy]+$/.test(literal[2])) {
      fail('INVALID_ARGUMENT', 'filter', 'none', 'fix', { reason: 'only bare or /pattern/i flags are allowed' })
    }
  }
  if (NESTED_QUANTIFIER_RE.test(source)) {
    fail('INVALID_ARGUMENT', 'filter', 'none', 'fix', { reason: 'nested quantifier regex rejected' })
  }
  // Validate syntax up-front
  try {
    new RegExp(source, flags)
  } catch {
    fail('INVALID_ARGUMENT', 'filter', 'none', 'fix', { reason: 'invalid regular expression' })
  }
  return { source, flags }
}

export function filterMatches(values: string[], pattern: string): boolean[] {
  const { source, flags } = parseBoundedRegex(pattern)
  try {
    // Only data enters the VM. Bound backtracking even on adversarial page text.
    return runInNewContext(
      'const re=new RegExp(source,flags); values.map(v=>{re.lastIndex=0;return re.test(v)})',
      { values, source, flags },
      { timeout: 100 },
    ) as boolean[]
  } catch {
    fail('INVALID_ARGUMENT', 'filter', 'none', 'fix', { reason: 'regex evaluation timed out or failed' })
  }
}

function focusProbe({ el }: { el: Element | null }, secret: string) {
  if (!el) return null
  const sensitive = el.matches(secret)
  const tag = el.tagName.toLowerCase()
  const editable =
    tag === 'textarea' ||
    tag === 'select' ||
    (tag === 'input' && !['button', 'submit', 'reset', 'image', 'hidden'].includes((el as HTMLInputElement).type)) ||
    (el as HTMLElement).isContentEditable
  const name = el.getAttribute('aria-label') || (el as HTMLElement).innerText?.trim() || ''
  return {
    connected: el.isConnected,
    focus: el === el.ownerDocument.activeElement,
    nested: el.matches('iframe,frame'),
    role: el.getAttribute('role') || tag,
    editable,
    name: name.slice(0, 256),
    value: sensitive ? undefined : (el as HTMLInputElement).value,
    sensitive,
  }
}

function nodeKeyForDiff(node: NodeInfo): string {
  return JSON.stringify({
    role: node.role,
    depth: node.depth,
    frame: node.frame,
    name: node.name,
    text: node.text,
    href: node.href,
    box: node.box,
    value: node.value,
    match: node.match,
    states: node.states,
    grantMatch: node.grantMatch,
  })
}

function computeReverseSpliceDiff(before: NodeInfo[], after: NodeInfo[]): DiffChange[] {
  const aKeys = before.map(nodeKeyForDiff)
  const bKeys = after.map(nodeKeyForDiff)

  // Trim common prefix and suffix for fast, compact diffs
  let prefix = 0
  while (prefix < aKeys.length && prefix < bKeys.length && aKeys[prefix] === bKeys[prefix]) {
    prefix++
  }
  let suffix = 0
  while (
    suffix < aKeys.length - prefix &&
    suffix < bKeys.length - prefix &&
    aKeys[aKeys.length - 1 - suffix] === bKeys[bKeys.length - 1 - suffix]
  ) {
    suffix++
  }

  const aMid = aKeys.slice(prefix, aKeys.length - suffix)
  const bMid = bKeys.slice(prefix, bKeys.length - suffix)
  const bMidNodes = after.slice(prefix, after.length - suffix)

  if (aMid.length === 0 && bMid.length === 0) return []

  // For modest middle ranges, compute LCS-based hunks; for very large diffs, emit one coalesced hunk.
  if (aMid.length * bMid.length > 250_000) {
    return [{ index: prefix, remove: aMid.length, insert: bMidNodes }]
  }

  const m = aMid.length
  const n = bMid.length
  const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1))
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = aMid[i] === bMid[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }

  const forwardHunks: DiffChange[] = []
  let i = 0
  let j = 0
  while (i < m || j < n) {
    if (i < m && j < n && aMid[i] === bMid[j]) {
      i++
      j++
      continue
    }
    const startI = i
    const startJ = j
    while (i < m || j < n) {
      if (i < m && j < n && aMid[i] === bMid[j]) break
      if (i < m && (j === n || dp[i + 1][j] >= dp[i][j + 1])) {
        i++
      } else {
        j++
      }
    }
    forwardHunks.push({
      index: prefix + startI,
      remove: i - startI,
      insert: bMidNodes.slice(startJ, j),
    })
  }

  // Reverse-order splice indices so callers can apply sequentially without index shifting
  return forwardHunks.reverse()
}

function renderAriaYaml(nodes: NodeInfo[]): string {
  const lines: string[] = []
  for (const n of nodes) {
    const indent = '  '.repeat(n.depth ?? 0)
    const parts: string[] = [n.role]
    if (n.name) parts.push(JSON.stringify(n.name))
    if (n.states?.length) parts.push(`[${n.states.join(', ')}]`)
    if (n.ref) parts.push(`[ref=${n.ref}]`)
    if (n.href) parts.push(`[href=${JSON.stringify(n.href)}]`)
    if (n.text && n.role !== 'text') parts.push(`: ${JSON.stringify(n.text)}`)
    else if (n.role === 'text' && n.text) parts.push(JSON.stringify(n.text))
    lines.push(`${indent}- ${parts.join(' ')}`)
  }
  return lines.join('\n')
}

function redactPatternList(settings: EffectiveSettings): string[] {
  return settings.redact
}

function valueIsRedacted(value: string, patterns: string[]): boolean {
  if (!patterns.length) return false
  for (const p of patterns) {
    if (value.toLowerCase().includes(p.toLowerCase())) return true
  }
  return false
}

export function witnessMatchesBusinessIdentity(expected: ElementWitness, live: ElementWitness): boolean {
  if (expected.nodeId !== live.nodeId) return false
  if (expected.tag !== live.tag) return false
  if (expected.type !== live.type) return false
  if (expected.name !== live.name) return false
  if (expected.id !== live.id) return false
  if (expected.ariaLabel !== live.ariaLabel) return false
  if (expected.labelText !== live.labelText) return false
  if (expected.formAction !== live.formAction) return false
  if (expected.formId !== live.formId) return false
  if (expected.formName !== live.formName) return false
  if (expected.role !== live.role) return false
  if (expected.href !== live.href) return false
  const eKeys = Object.keys(expected.dataAttrs).sort()
  const lKeys = Object.keys(live.dataAttrs).sort()
  if (eKeys.length !== lKeys.length) return false
  for (let i = 0; i < eKeys.length; i++) {
    const k = eKeys[i]
    if (k !== lKeys[i] || expected.dataAttrs[k] !== live.dataAttrs[k]) return false
  }
  return true
}

function evaluateTreeCondition(
  cond: TreeCondition,
  treeTextLower: string,
  roles: Set<string>,
  parsedUrl: URL | null,
): boolean {
  if ('role' in cond) return roles.has(cond.role)
  if ('host' in cond) return parsedUrl?.host === cond.host
  if ('path' in cond) return parsedUrl?.pathname === cond.path
  if ('url' in cond) return parsedUrl?.href === cond.url
  if ('gone' in cond) return !treeTextLower.includes(cond.gone.toLowerCase())
  return treeTextLower.includes(cond.text.toLowerCase())
}

function collectUncroppedTreeSignals(entries: (RawAriaTree | string)[]): { textLower: string; roles: Set<string> } {
  const labels: string[] = []
  const roles = new Set<string>()
  const walk = (list: (RawAriaTree | string)[]) => {
    for (const item of list) {
      if (typeof item === 'string') {
        labels.push(item)
        continue
      }
      roles.add(item.role)
      if (item.name) labels.push(item.name)
      if (['textbox', 'searchbox', 'spinbutton'].includes(item.role)) continue
      if (item.text) labels.push(item.text)
      if (item.children) walk(item.children)
    }
  }
  walk(entries)
  return { textLower: labels.join('\n').toLowerCase(), roles }
}

// --- Observations Class ---

export class Observations {
  readonly grantedFields = new Set<string>()
  readonly frames: FrameTracker

  private readonly policy: Pick<Policy, 'replace' | 'settings'>
  private readonly profile?: string
  private readonly refs = new Map<string, StoredRef>()
  private readonly replaceRefs = new Map<string, ReplaceTokenRecord>()
  private readonly snapshots = new Map<string, StoredSnapshot>()
  private readonly cursors = new Map<string, CursorEntry>()
  private readonly links = new Map<string, LinkTicketRecord>()
  private initScriptInstalled = false

  private focused?: {
    frame: Frame
    handle: JSHandle<{ el: Element | null }>
    doc: string
    value?: string
    sensitive: boolean
    witness?: ElementWitness
  }
  private view?: string
  private rootStamp = ''

  constructor(
    readonly page: Page,
    readonly tab: string,
    document?: string,
    options?: ObservationsOptions,
  ) {
    this.policy = options?.policy ?? { replace: [], settings: defaultSettings }
    this.profile = options?.profile
    this.frames =
      options?.frameTracker ??
      new FrameTracker(page, document, {
        onMainNavigate: () => {
          this.invalidateDocumentScopedState()
        },
      })
  }

  get settings(): EffectiveSettings {
    return this.policy.settings
  }

  get maskedFields(): string {
    return [SECRET_FIELDS, ...this.grantedFields].join(',')
  }

  private get dataKeys(): string[] {
    const customTestId = safeAttrName(this.policy.settings.testId)
    return BUSINESS_DATA_KEYS.includes(customTestId)
      ? BUSINESS_DATA_KEYS
      : [...BUSINESS_DATA_KEYS, customTestId]
  }

  private invalidateDocumentScopedState(): void {
    this.refs.clear()
    this.replaceRefs.clear()
    this.links.clear()
    void this.focused?.handle.dispose().catch(() => {})
    this.focused = undefined
  }

  document(frame = this.page.mainFrame()): string {
    return this.frames.document(frame)
  }

  syncDocument(id: string): void {
    const prev = this.frames.mainDocument
    this.frames.syncMainDocument(id)
    if (prev !== id) {
      this.invalidateDocumentScopedState()
    }
  }

  get stamp(): string {
    return this.frames.stamp
  }

  get latest(): string | undefined {
    return this.view
  }

  consume(id: string): void {
    if (this.view !== id || this.rootStamp !== this.stamp) fail('STALE_REF', 'view')
    this.view = undefined
  }

  // --- Edit Observer & Identity Witness (Counterexample 2 Defense) ---

  async ensureEditObserver(targetPageOrFrame: Page | Frame = this.page): Promise<void> {
    if (!this.initScriptInstalled) {
      this.initScriptInstalled = true
      await this.page.addInitScript(EDIT_OBSERVER_SCRIPT).catch(() => {})
    }
    if ('frames' in targetPageOrFrame && typeof targetPageOrFrame.frames === 'function') {
      await Promise.all(
        targetPageOrFrame.frames().map((f) => f.evaluate(EDIT_OBSERVER_SCRIPT).catch(() => {})),
      )
    } else {
      await (targetPageOrFrame as Frame).evaluate(EDIT_OBSERVER_SCRIPT).catch(() => {})
    }
  }

  async markAgentWriteStart(frame: Frame = this.page.mainFrame()): Promise<void> {
    await this.ensureEditObserver(frame)
    await frame
      .evaluate(() => {
        const api = (window as unknown as Record<symbol, { startAgentWrite: () => void }>)[
          Symbol.for('__aside_edit_observer_v6__')
        ]
        api?.startAgentWrite()
      })
      .catch(() => {})
  }

  async markAgentWriteEnd(locator?: Locator, frame: Frame = this.page.mainFrame()): Promise<void> {
    if (locator) {
      await locator
        .evaluate((el) => {
          const api = (window as unknown as Record<symbol, { endAgentWrite: (node?: Element) => void }>)[
            Symbol.for('__aside_edit_observer_v6__')
          ]
          api?.endAgentWrite(el)
        })
        .catch(async () => {
          await frame
            .evaluate(() => {
              const api = (window as unknown as Record<symbol, { endAgentWrite: (node?: Element) => void }>)[
                Symbol.for('__aside_edit_observer_v6__')
              ]
              api?.endAgentWrite()
            })
            .catch(() => {})
        })
      return
    }
    await frame
      .evaluate(() => {
        const api = (window as unknown as Record<symbol, { endAgentWrite: (node?: Element) => void }>)[
          Symbol.for('__aside_edit_observer_v6__')
        ]
        api?.endAgentWrite()
      })
      .catch(() => {})
  }

  async captureElementWitness(locator: Locator, frame?: Frame): Promise<ElementWitness> {
    await this.ensureEditObserver(frame ?? this.page)
    const keys = this.dataKeys
    const witness = await locator
      .evaluate(
        (el, extraKeys) => {
          const sym = Symbol.for('__aside_edit_observer_v6__')
          const api = (window as unknown as Record<symbol, { inspect: (node: Element, k: string[]) => ElementWitness }>)[
            sym
          ]
          if (!api) return null
          return api.inspect(el, extraKeys)
        },
        keys,
        { timeout: 2000 },
      )
      .catch(() => null)

    if (!witness) {
      fail('STALE_TARGET', 'locate', 'none', 'inspect', { reason: 'failed to capture live element witness' })
    }
    return witness
  }

  async verifyElementWitness(
    locator: Locator,
    expected: ElementWitness,
    opts?: { checkValue?: boolean; checkEditEpoch?: boolean; frame?: Frame },
  ): Promise<ElementWitness> {
    const live = await this.captureElementWitness(locator, opts?.frame)
    if (!witnessMatchesBusinessIdentity(expected, live)) {
      fail('STALE_TARGET', 'locate', 'none', 'inspect', {
        reason: 'element identity or business record context changed before dispatch',
      })
    }
    if (opts?.checkEditEpoch && live.elementEditEpoch !== expected.elementEditEpoch) {
      fail('USER_EDITED', 'locate', 'none', 'review', {
        reason: 'element was edited since observation',
      })
    }
    if (opts?.checkValue && live.valueDigest !== expected.valueDigest) {
      fail('USER_EDITED', 'locate', 'none', 'review', {
        reason: 'element value changed since observation',
      })
    }
    return live
  }

  async assertEditableSafe(locator: Locator, opts: AssertEditableSafeOptions = {}): Promise<ElementWitness> {
    const frame = opts.frame ?? this.page.mainFrame()
    const live = opts.witness ?? (await this.captureElementWitness(locator, frame))

    const needsReplace =
      live.userEdited ||
      live.editedAfterAttach ||
      live.clearedAfterEdit ||
      (!live.agentWritten && (live.hadPreAttachValue || live.hasNonEmptyValue)) ||
      (live.agentWritten && !live.agentValueMatches)

    if (!needsReplace) {
      if (opts.replaceRef !== undefined) {
        await this.consumeReplaceRef(opts.replaceRef, locator, frame, live)
      }
      return live
    }

    if (!opts.replaceRef || opts.allowReplaceRef === false) {
      fail('USER_EDITED', 'locate', 'none', 'review', {
        reason: live.userEdited || live.clearedAfterEdit
          ? 'editable field was modified by user'
          : 'editable field has an existing value and requires an authorized replaceRef',
      })
    }

    await this.consumeReplaceRef(opts.replaceRef, locator, frame, live)
    return live
  }

  async consumeReplaceRef(
    replaceRefToken: string,
    locator: Locator,
    frame: Frame = this.page.mainFrame(),
    liveWitness?: ElementWitness,
  ): Promise<void> {
    const record = this.replaceRefs.get(replaceRefToken)
    if (!record) {
      fail('USER_EDITED', 'locate', 'none', 'review', { reason: 'unknown or unauthorized replaceRef' })
    }
    if (record.used) {
      this.replaceRefs.delete(replaceRefToken)
      fail('STALE_REF', 'locate', 'none', 'inspect', { reason: 'replaceRef has already been used' })
    }

    // Single-use: consume immediately even if verification subsequently fails
    record.used = true
    this.replaceRefs.delete(replaceRefToken)

    const chainCheck = this.frames.verifyChain(record.frameChain)
    if (!chainCheck.ok) {
      fail(chainCheck.code, 'locate', 'none', 'inspect', { reason: chainCheck.reason })
    }
    if (this.frames.document(frame) !== record.document) {
      fail('DOCUMENT_CHANGED', 'locate', 'none', 'inspect', { reason: 'document changed since replaceRef was issued' })
    }

    const live = liveWitness ?? (await this.captureElementWitness(locator, frame))
    if (!witnessMatchesBusinessIdentity(record.witness, live)) {
      fail('STALE_REF', 'locate', 'none', 'inspect', { reason: 'target element or business record swapped' })
    }
    if (live.editEpoch !== record.editEpoch || live.valueDigest !== record.witness.valueDigest) {
      fail('USER_EDITED', 'locate', 'none', 'review', { reason: 'field was edited after replaceRef was issued' })
    }

    const stillMatchesRule = await locator
      .evaluate((el, sel) => {
        try {
          return el.matches(sel)
        } catch {
          return false
        }
      }, record.selector)
      .catch(() => false)

    if (!stillMatchesRule || !replaceAuthorized(this.policy, this.profile, frame.url(), record.selector)) {
      fail('USER_EDITED', 'locate', 'none', 'review', { reason: 'replace policy no longer matches live element' })
    }
  }

  private issueReplaceRef(
    frame: Frame,
    selector: string,
    witness: ElementWitness,
    ref?: string,
  ): string | undefined {
    if (!replaceAuthorized(this.policy, this.profile, frame.url(), selector)) return undefined
    if (this.replaceRefs.size >= MAX_REPLACE_REFS) {
      const oldest = this.replaceRefs.keys().next().value
      if (oldest) this.replaceRefs.delete(oldest)
    }
    const id = token('rep')
    this.replaceRefs.set(id, {
      token: id,
      ref,
      selector,
      document: this.frames.document(frame),
      frameChain: this.frames.chainOf(frame),
      witness,
      editEpoch: witness.editEpoch,
      used: false,
      createdAt: Date.now(),
    })
    return id
  }

  private matchingReplaceSelectors(frame: Frame): string[] {
    const origin = frameOrigin(frame)
    if (origin === 'null') return []
    return this.policy.replace
      .filter((r) => r.origin === origin && (r.profile === undefined || r.profile === this.profile))
      .map((r) => r.selector)
  }

  // --- Link Tickets ---

  private registerLinkTicket(frame: Frame, href: string, text: string, ref?: string): string | undefined {
    if (!originAllowed(this.policy.settings, href)) return undefined
    if (this.links.size >= MAX_LINKS) {
      const oldest = this.links.keys().next().value
      if (oldest) this.links.delete(oldest)
    }
    let origin = ''
    try {
      origin = new URL(href).origin
    } catch {
      return undefined
    }
    const ticket = token('lnk')
    this.links.set(ticket, {
      ticket,
      url: href,
      origin,
      document: this.frames.document(frame),
      frameId: this.frames.idOf(frame),
      text: clean(text, 256),
      ref,
    })
    return ticket
  }

  resolveLinkTicket(ticket: string): LinkTicketRecord {
    const rec = this.links.get(ticket)
    if (!rec) fail('STALE_REF', 'locate', 'none', 'inspect', { reason: 'unknown or expired link ticket' })
    if (!originAllowed(this.policy.settings, rec.url)) {
      fail('DENIED', 'authorize', 'none', 'allow', { reason: 'link origin is not allowed by policy' })
    }
    return rec
  }

  // --- Unified Target Resolution ---

  private async buildCandidates(locator: Locator, frameId: string, count: number): Promise<NodeInfo[]> {
    const limit = Math.min(count, MAX_CANDIDATES)
    const out: NodeInfo[] = []
    for (let i = 0; i < limit; i++) {
      const nth = locator.nth(i)
      const info = await nth
        .evaluate((el, secret) => {
          const sensitive = el.matches(secret)
          const tag = el.tagName.toLowerCase()
          const role = el.getAttribute('role') || tag
          const name = el.getAttribute('aria-label') || (el as HTMLElement).innerText?.trim() || ''
          const id = el.id ? '#' + el.id : ''
          const cls =
            typeof el.className === 'string' && el.className.trim()
              ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
              : ''
          const r = el.getBoundingClientRect()
          return {
            role,
            name: sensitive ? '' : name.slice(0, 160),
            selector: `${tag}${id}${cls}`.slice(0, 160),
            box: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
          }
        }, this.maskedFields)
        .catch(() => null)
      if (info) {
        out.push({
          role: clean(info.role, 64) || 'generic',
          frame: frameId,
          ...(info.name ? { name: clean(info.name, 160) } : {}),
          ...(info.selector ? { selector: clean(info.selector, 160) } : {}),
          box: info.box,
        })
      }
    }
    return out
  }

  private buildLocatorForNonRef(
    target: Exclude<NodeTarget, { ref: string }>,
  ): { locator: Locator; frame: Frame; frameId: string; document: string; chain: FrameChainLink[]; selector?: string } {
    if (typeof target === 'string') {
      if (!target.trim() || /aria-ref\s*=/.test(target)) {
        fail('INVALID_ARGUMENT', 'locate', 'none', 'fix', { reason: 'invalid CSS selector' })
      }
      const res = this.frames.resolveFrame(undefined)
      if (!res.ok) fail(res.code, 'locate', 'none', 'inspect', { reason: res.reason })
      return {
        locator: res.frame.locator(target),
        frame: res.frame,
        frameId: res.id,
        document: res.document,
        chain: res.chain,
        selector: target,
      }
    }

    const res = this.frames.resolveFrame(target.frame)
    if (!res.ok) fail(res.code, 'locate', 'none', 'inspect', { reason: res.reason })

    if ('css' in target) {
      if (!target.css.trim() || /aria-ref\s*=/.test(target.css)) {
        fail('INVALID_ARGUMENT', 'locate', 'none', 'fix', { reason: 'invalid CSS selector' })
      }
      let loc = res.frame.locator(target.css)
      if (target.hint) loc = loc.describe(target.hint)
      return {
        locator: loc,
        frame: res.frame,
        frameId: res.id,
        document: res.document,
        chain: res.chain,
        selector: target.css,
      }
    }

    if ('role' in target) {
      const loc = res.frame.getByRole(
        target.role as Parameters<Frame['getByRole']>[0],
        target.name !== undefined ? { name: target.name, exact: true } : undefined,
      )
      return { locator: loc, frame: res.frame, frameId: res.id, document: res.document, chain: res.chain }
    }

    if ('text' in target) {
      const normalized = target.text.replace(/\s+/g, ' ').trim()
      if (!normalized) fail('INVALID_ARGUMENT', 'locate', 'none', 'fix', { reason: 'empty text target' })
      const loc = res.frame.getByText(normalized, { exact: true })
      return { locator: loc, frame: res.frame, frameId: res.id, document: res.document, chain: res.chain }
    }

    if ('label' in target) {
      const loc = res.frame.getByLabel(target.label, { exact: true })
      return { locator: loc, frame: res.frame, frameId: res.id, document: res.document, chain: res.chain }
    }

    if ('testId' in target) {
      const attr = safeAttrName(this.policy.settings.testId)
      const sel = `[${attr}="${cssAttrEscape(target.testId)}"]`
      const loc = res.frame.locator(sel)
      return {
        locator: loc,
        frame: res.frame,
        frameId: res.id,
        document: res.document,
        chain: res.chain,
        selector: sel,
      }
    }

    fail('INVALID_ARGUMENT', 'locate', 'none', 'fix', { reason: 'unsupported target shape' })
  }

  async resolveTarget(target: NodeTarget, opts: ResolveTargetOptions = {}): Promise<ResolvedTarget> {
    if (typeof target === 'object' && target !== null && 'ref' in target) {
      const stored = this.refs.get(target.ref)
      if (!stored) {
        fail('STALE_REF', 'locate', 'none', 'inspect', { reason: 'ref not found in current document' })
      }
      const chainRes = this.frames.verifyChain(stored.frameChain)
      if (!chainRes.ok) {
        fail(chainRes.code, 'locate', 'none', 'inspect', { reason: chainRes.reason })
      }
      if (this.frames.document(stored.frame) !== stored.document) {
        fail('DOCUMENT_CHANGED', 'locate', 'none', 'inspect', { reason: 'frame navigated since ref was observed' })
      }

      const locator = this.page.locator('aria-ref=' + stored.native)
      const count = await locator.count().catch(() => 0)
      if (count !== 1) {
        fail('STALE_TARGET', 'locate', 'none', 'inspect', { reason: 'observed node is no longer uniquely attached' })
      }

      const liveWitness = await this.verifyElementWitness(locator, stored.witness, {
        frame: stored.frame,
        checkValue: opts.checkValue === true,
      })

      if (stored.href) {
        const linkLive = await locator
          .evaluate((el) => {
            const a = el as HTMLAnchorElement
            return {
              href: a.href,
              index: Array.from(document.links).indexOf(a),
              name: el.getAttribute('aria-label') || el.textContent?.trim() || '',
            }
          })
          .catch(() => null)
        if (
          !linkLive ||
          linkLive.href !== stored.href ||
          (stored.linkIndex !== undefined && linkLive.index !== stored.linkIndex) ||
          (stored.name && linkLive.name && linkLive.name !== stored.name)
        ) {
          fail('STALE_TARGET', 'locate', 'none', 'inspect', { reason: 'link target changed since observation' })
        }
      }

      return {
        locator,
        frame: stored.frame,
        frameId: stored.frameId,
        document: stored.document,
        frameChain: stored.frameChain,
        witness: liveWitness,
        ref: stored.ref,
        selector: stored.selector,
      }
    }

    const built = this.buildLocatorForNonRef(target)
    const timeoutMs = opts.timeoutMs ?? 0
    const deadline = Date.now() + timeoutMs

    for (;;) {
      if (opts.signal) guard(opts.signal)
      const count = await built.locator.count().catch(() => -1)
      if (count === 1) {
        const witness = await this.captureElementWitness(built.locator, built.frame)
        return {
          locator: built.locator,
          frame: built.frame,
          frameId: built.frameId,
          document: built.document,
          frameChain: built.chain,
          witness,
          selector: built.selector,
        }
      }
      if (count > 1) {
        const candidates = await this.buildCandidates(built.locator, built.frameId, count)
        fail('AMBIGUOUS', 'locate', 'none', 'choose', {
          candidates,
          reason: `target matched ${count} elements`,
        })
      }
      if (Date.now() >= deadline) {
        const code = opts.notFoundCode ?? 'NOT_FOUND'
        fail(code, 'locate', 'none', code === 'NOT_FOUND' ? 'status' : 'inspect', {
          reason: 'target did not match any element',
        })
      }
      await delay(Math.min(75, Math.max(10, deadline - Date.now())), undefined, { signal: opts.signal })
    }
  }

  // --- Basic Metadata & Focus ---

  async basic(): Promise<{ view: string; document: string; title: string; url: string }> {
    const stamp = this.stamp
    this.rootStamp = stamp
    const title = clean(await this.page.title().catch(() => ''))
    if (stamp !== this.stamp) fail('DOCUMENT_CHANGED', 'observe', 'none', 'inspect')
    this.view = token('view')
    return { view: this.view, document: this.document(), title, url: safeURL(this.page.url()) }
  }

  async focus(): Promise<FocusInfo | undefined> {
    let frame = this.page.mainFrame()
    for (;;) {
      const handle = await frame.evaluateHandle(() => ({ el: document.activeElement })).catch(() => null)
      if (!handle) return undefined
      const meta = await handle.evaluate(focusProbe, this.maskedFields).catch(() => null)
      if (!meta) {
        await handle.dispose().catch(() => {})
        return undefined
      }
      if (meta.nested) {
        const owner = await handle.getProperty('el').catch(() => null)
        const nested = await owner?.asElement()?.contentFrame().catch(() => null)
        await owner?.dispose().catch(() => {})
        if (nested) {
          await handle.dispose().catch(() => {})
          frame = nested
          continue
        }
      }
      void this.focused?.handle.dispose().catch(() => {})
      this.focused = {
        frame,
        handle,
        doc: this.frames.document(frame),
        value: meta.value,
        sensitive: meta.sensitive,
      }
      const frameId = this.frames.recordObserved(frame)
      return {
        frame: frameId,
        role: clean(meta.role, 64),
        receiver: token('focus'),
        editable: meta.editable,
        ...(meta.name ? { name: clean(meta.name, 256) } : {}),
      }
    }
  }

  async checkFocus(checkValue = true): Promise<void> {
    const f = this.focused
    if (!f || f.frame.isDetached() || this.frames.document(f.frame) !== f.doc) {
      fail('FOCUS_CHANGED', 'locate', 'none', 'inspect')
    }
    const current = await f.handle.evaluate(focusProbe, this.maskedFields).catch(() => null)
    if (!current?.connected || !current.focus) {
      fail('FOCUS_CHANGED', 'locate', 'none', 'inspect')
    }
    if (current.sensitive || f.sensitive) {
      fail('GRANT_REQUIRED', 'authorize', 'none', 'allow')
    }
    if (checkValue && f.value !== current.value) {
      fail('USER_EDITED', 'locate', 'none', 'review')
    }
    let child: Frame | null = f.frame
    while (child.parentFrame()) {
      const owner = await child.frameElement().catch(() => null)
      if (!owner) fail('FOCUS_CHANGED', 'locate', 'none', 'inspect')
      const match = await owner.evaluate((el) => el === el.ownerDocument?.activeElement).catch(() => false)
      await owner.dispose().catch(() => {})
      if (!match) fail('FOCUS_CHANGED', 'locate', 'none', 'inspect')
      child = child.parentFrame()!
    }
  }

  // --- Cursor Storage & Pagination ---

  private pruneCursors(): void {
    const now = Date.now()
    for (const [k, c] of this.cursors) {
      if (c.expiresAt <= now) this.cursors.delete(k)
    }
    while (this.cursors.size >= MAX_CURSORS) {
      const oldest = this.cursors.keys().next().value
      if (!oldest) break
      this.cursors.delete(oldest)
    }
  }

  private storeCursor(entry: Omit<CursorEntry, 'cursor' | 'expiresAt'>): string {
    this.pruneCursors()
    const id = token('cur')
    this.cursors.set(id, {
      ...entry,
      cursor: id,
      expiresAt: Date.now() + CURSOR_TTL_MS,
    })
    return id
  }

  private continueCursor(pageId: string, cursorId: string): InspectResult {
    this.pruneCursors()
    const entry = this.cursors.get(cursorId)
    if (!entry) {
      fail('EXPIRED', 'observe', 'none', 'reconcile', { reason: 'inspect cursor expired or evicted' })
    }
    if (entry.page !== pageId) {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', { reason: 'cursor belongs to a different page' })
    }
    if (entry.document !== this.document()) {
      this.cursors.delete(cursorId)
      fail('DOCUMENT_CHANGED', 'locate', 'none', 'inspect', { reason: 'document navigated since cursor was created' })
    }
    // Consume current cursor token and issue a fresh one if more remains
    this.cursors.delete(cursorId)
    return this.sliceFromCursor(entry)
  }

  private sliceFromCursor(entry: CursorEntry): InspectResult {
    const budget = Math.max(1024, this.policy.settings.outputBytes - 1024)
    const base: InspectBase = {
      page: entry.page,
      version: entry.version,
      document: entry.document,
      ...(entry.title !== undefined ? { title: entry.title } : {}),
      ...(entry.url !== undefined ? { url: entry.url } : {}),
      ...(entry.signals?.length ? { signals: entry.signals } : {}),
      ...(entry.focus ? { focus: entry.focus } : {}),
      ...(entry.frames?.length ? { frames: entry.frames } : {}),
      ...(entry.gaps?.length ? { gaps: entry.gaps } : {}),
    }

    if (entry.kind === 'text') {
      const full = entry.text ?? ''
      const start = entry.offset
      // Slice UTF-8 safely within byte budget
      let end = Math.min(full.length, start + budget)
      while (end > start && Buffer.byteLength(full.slice(start, end), 'utf8') > budget) {
        end = Math.max(start + 1, Math.floor((start + end) / 2))
      }
      const chunk = full.slice(start, end)
      const more = end < full.length ? this.storeCursor({ ...entry, offset: end }) : undefined
      return { ...base, kind: 'text', text: chunk, ...(more ? { more } : {}) }
    }

    if (entry.kind === 'links') {
      const all = entry.links ?? []
      const slice: LinkEntry[] = []
      let used = 0
      let idx = entry.offset
      while (idx < all.length) {
        const item = all[idx]
        const sz = jsonBytes(item) + 2
        if (slice.length > 0 && used + sz > budget) break
        slice.push(item)
        used += sz
        idx++
      }
      const more = idx < all.length ? this.storeCursor({ ...entry, offset: idx }) : undefined
      return { ...base, kind: 'links', links: slice, ...(more ? { more } : {}) }
    }

    if (entry.kind === 'diff') {
      const all = entry.changes ?? []
      const slice: DiffChange[] = []
      let used = 0
      let idx = entry.offset
      while (idx < all.length) {
        const item = all[idx]
        const sz = jsonBytes(item) + 2
        if (slice.length > 0 && used + sz > budget) break
        slice.push(item)
        used += sz
        idx++
      }
      const more = idx < all.length ? this.storeCursor({ ...entry, offset: idx }) : undefined
      return { ...base, kind: 'diff', base: entry.base ?? '', changes: slice, ...(more ? { more } : {}) }
    }

    // kind === 'tree'
    const all = entry.nodes ?? []
    const slice: NodeInfo[] = []
    let used = 0
    let idx = entry.offset
    while (idx < all.length) {
      const item = all[idx]
      const sz = jsonBytes(item) + 2
      if (slice.length > 0 && used + sz > budget) break
      slice.push(item)
      used += sz
      idx++
    }
    const more = idx < all.length ? this.storeCursor({ ...entry, offset: idx }) : undefined
    return {
      ...base,
      kind: 'tree',
      nodes: slice,
      total: entry.total ?? all.length,
      ...(more ? { more } : {}),
    }
  }

  // --- Snapshot Storage for `diff` ---

  private pruneSnapshots(): void {
    const now = Date.now()
    for (const [ver, snap] of this.snapshots) {
      if (now - snap.createdAt > SNAPSHOT_TTL_MS) this.snapshots.delete(ver)
    }
    while (this.snapshots.size >= MAX_SNAPSHOTS) {
      const oldest = this.snapshots.keys().next().value
      if (!oldest) break
      this.snapshots.delete(oldest)
    }
  }

  private saveSnapshot(snap: StoredSnapshot): void {
    this.pruneSnapshots()
    this.snapshots.set(snap.version, snap)
  }

  // --- 0.6 `inspect` Entry Point (Does NOT consume `page` ticket!) ---

  async inspect(
    input: InspectInput,
    options: { pageId?: string; rules?: Rules[]; signal?: AbortSignal } = {},
  ): Promise<InspectResult> {
    const pageId = options.pageId ?? input.page ?? this.tab
    const rules = options.rules ?? []
    const signal = options.signal

    if ('cursor' in input && input.cursor) {
      return this.continueCursor(pageId, input.cursor)
    }

    await this.ensureEditObserver(this.page)

    const kind = 'kind' in input && input.kind ? input.kind : 'tree'

    if (kind === 'exists') {
      const existsInput = input as InspectExistsInput
      return this.inspectExists(pageId, existsInput.target, signal)
    }

    if (kind === 'text') {
      const textInput = input as InspectTextOrLinksInput
      return this.inspectText(pageId, textInput.target, signal)
    }

    if (kind === 'links') {
      const linksInput = input as InspectTextOrLinksInput
      return this.inspectLinks(pageId, linksInput.target, signal)
    }

    if (kind === 'diff') {
      const diffInput = input as InspectDiffInput
      return this.inspectDiff(pageId, diffInput.base, Boolean(diffInput.cache), rules, signal)
    }

    return this.inspectTree(pageId, input as InspectTreeInput, rules, signal)
  }

  private async inspectExists(
    pageId: string,
    target: NodeTarget,
    signal?: AbortSignal,
  ): Promise<Extract<InspectResult, { kind: 'exists' }>> {
    if (signal) guard(signal)
    const version = token('ver')
    const document = this.document()
    const title = clean(await this.page.title().catch(() => ''))
    const url = safeURL(this.page.url())

    if (typeof target === 'object' && target !== null && 'ref' in target) {
      const stored = this.refs.get(target.ref)
      if (!stored) {
        return { page: pageId, version, document, title, url, kind: 'exists', exists: false }
      }
      const chainRes = this.frames.verifyChain(stored.frameChain)
      if (!chainRes.ok) {
        return { page: pageId, version, document, title, url, kind: 'exists', exists: false }
      }
      const loc = this.page.locator('aria-ref=' + stored.native)
      const count = await loc.count().catch(() => 0)
      if (count !== 1) {
        return { page: pageId, version, document, title, url, kind: 'exists', exists: false }
      }
      const live = await this.captureElementWitness(loc, stored.frame).catch(() => null)
      const exists = Boolean(live && witnessMatchesBusinessIdentity(stored.witness, live))
      return { page: pageId, version, document, title, url, kind: 'exists', exists }
    }

    const built = this.buildLocatorForNonRef(target)
    const count = await built.locator.count().catch(() => 0)
    if (count > 1) {
      const candidates = await this.buildCandidates(built.locator, built.frameId, count)
      fail('AMBIGUOUS', 'locate', 'none', 'choose', {
        candidates,
        reason: `exists target matched ${count} elements`,
      })
    }
    return {
      page: pageId,
      version,
      document,
      title,
      url,
      kind: 'exists',
      exists: count === 1,
    }
  }

  private async inspectText(
    pageId: string,
    target?: NodeTarget,
    signal?: AbortSignal,
  ): Promise<Extract<InspectResult, { kind: 'text' }>> {
    if (signal) guard(signal)
    const stamp = this.stamp
    const resolved = target ? await this.resolveTarget(target, { signal }) : undefined
    const [frameSnap, focus, title] = await Promise.all([
      this.frames.snapshot(),
      this.focus().catch(() => undefined),
      this.page.title().catch(() => ''),
    ])

    const rawText = resolved
      ? await resolved.locator
          .evaluate((el) => ((el as HTMLElement).innerText ?? el.textContent ?? '').trim())
          .catch(() => '')
      : await this.page
          .evaluate(() => (document.body?.innerText ?? document.documentElement?.textContent ?? '').trim())
          .catch(() => '')

    if (signal) guard(signal)
    if (stamp !== this.stamp) fail('DOCUMENT_CHANGED', 'observe', 'none', 'inspect')

    const sanitized = clean(rawText, rawText.length)
    const entry: CursorEntry = {
      cursor: '',
      page: pageId,
      document: this.document(),
      version: token('ver'),
      kind: 'text',
      expiresAt: Date.now() + CURSOR_TTL_MS,
      title: clean(title),
      url: safeURL(this.page.url()),
      signals: frameSnap.signals,
      focus,
      frames: frameSnap.frames,
      gaps: frameSnap.gaps.length ? frameSnap.gaps : undefined,
      text: sanitized,
      offset: 0,
    }
    return this.sliceFromCursor(entry) as Extract<InspectResult, { kind: 'text' }>
  }

  private async inspectLinks(
    pageId: string,
    target?: NodeTarget,
    signal?: AbortSignal,
  ): Promise<Extract<InspectResult, { kind: 'links' }>> {
    if (signal) guard(signal)
    const stamp = this.stamp
    const resolved = target ? await this.resolveTarget(target, { signal }) : undefined
    const targetFrame = resolved?.frame ?? this.page.mainFrame()

    const [frameSnap, focus, title] = await Promise.all([
      this.frames.snapshot(),
      this.focus().catch(() => undefined),
      this.page.title().catch(() => ''),
    ])

    const rawLinks = resolved
      ? await resolved.locator
          .evaluate((root) => {
            const anchors: HTMLAnchorElement[] = root.matches('a[href]')
              ? [root as HTMLAnchorElement]
              : Array.from(root.querySelectorAll<HTMLAnchorElement>('a[href]'))
            return anchors.slice(0, 1024).map((a) => ({
              text: (a.getAttribute('aria-label') || a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim(),
              href: a.href,
            }))
          })
          .catch(() => [] as Array<{ text: string; href: string }>)
      : await targetFrame
          .evaluate(() =>
            Array.from(document.querySelectorAll('a[href]'))
              .slice(0, 1024)
              .map((a) => ({
                text: (a.getAttribute('aria-label') || (a as HTMLElement).innerText || a.textContent || '')
                  .replace(/\s+/g, ' ')
                  .trim(),
                href: (a as HTMLAnchorElement).href,
              })),
          )
          .catch(() => [] as Array<{ text: string; href: string }>)

    if (signal) guard(signal)
    if (stamp !== this.stamp) fail('DOCUMENT_CHANGED', 'observe', 'none', 'inspect')

    const items: LinkEntry[] = []
    for (const item of rawLinks) {
      const ticket = this.registerLinkTicket(targetFrame, item.href, item.text)
      if (!ticket) continue
      items.push({
        text: clean(item.text, 256),
        link: ticket,
        href: safeURL(item.href),
      })
    }

    const entry: CursorEntry = {
      cursor: '',
      page: pageId,
      document: this.document(),
      version: token('ver'),
      kind: 'links',
      expiresAt: Date.now() + CURSOR_TTL_MS,
      title: clean(title),
      url: safeURL(this.page.url()),
      signals: frameSnap.signals,
      focus,
      frames: frameSnap.frames,
      gaps: frameSnap.gaps.length ? frameSnap.gaps : undefined,
      links: items,
      offset: 0,
    }
    return this.sliceFromCursor(entry) as Extract<InspectResult, { kind: 'links' }>
  }

  private async inspectDiff(
    pageId: string,
    baseVersion: string,
    cache: boolean,
    rules: Rules[],
    signal?: AbortSignal,
  ): Promise<Extract<InspectResult, { kind: 'diff' }>> {
    this.pruneSnapshots()
    const baseSnap = this.snapshots.get(baseVersion)
    if (!baseSnap || baseSnap.document !== this.document()) {
      fail('BASE_EXPIRED', 'observe', 'none', 'inspect', {
        reason: 'base snapshot is missing, expired, or from a different document',
      })
    }

    const current = await this.captureTreeNodes(
      pageId,
      {
        kind: 'tree',
        cache,
        target: baseSnap.projection.target,
        depth: baseSnap.projection.depth,
        boxes: baseSnap.projection.boxes,
        values: baseSnap.projection.values,
        find: baseSnap.projection.find,
      },
      rules,
      signal,
    )

    const changes = computeReverseSpliceDiff(baseSnap.nodes, current.nodes)
    const entry: CursorEntry = {
      cursor: '',
      page: pageId,
      document: current.document,
      version: current.version,
      kind: 'diff',
      expiresAt: Date.now() + CURSOR_TTL_MS,
      title: current.title,
      url: current.url,
      signals: current.signals,
      focus: current.focus,
      frames: current.frames,
      gaps: current.gaps.length ? current.gaps : undefined,
      base: baseVersion,
      changes,
      offset: 0,
    }
    const result = this.sliceFromCursor(entry) as Extract<InspectResult, { kind: 'diff' }>
    if (cache) result.ariaYaml = renderAriaYaml(current.nodes)
    return result
  }

  private async inspectTree(
    pageId: string,
    input: InspectTreeInput,
    rules: Rules[],
    signal?: AbortSignal,
  ): Promise<Extract<InspectResult, { kind: 'tree' }>> {
    const captured = await this.captureTreeNodes(pageId, input, rules, signal)

    const entry: CursorEntry = {
      cursor: '',
      page: pageId,
      document: captured.document,
      version: captured.version,
      kind: 'tree',
      expiresAt: Date.now() + CURSOR_TTL_MS,
      title: captured.title,
      url: captured.url,
      signals: captured.signals,
      focus: captured.focus,
      frames: captured.frames,
      gaps: captured.gaps.length ? captured.gaps : undefined,
      nodes: captured.nodes,
      total: captured.nodes.length,
      offset: 0,
    }

    const result = this.sliceFromCursor(entry) as Extract<InspectResult, { kind: 'tree' }>
    if (input.cache) {
      result.ariaYaml = renderAriaYaml(captured.nodes)
    }
    return result
  }

  private async captureTreeNodes(
    pageId: string,
    input: InspectTreeInput,
    rules: Rules[],
    signal?: AbortSignal,
  ): Promise<{
    version: string
    document: string
    title: string
    url: string
    signals: string[]
    focus?: FocusInfo
    frames: FrameInfo[]
    gaps: string[]
    nodes: NodeInfo[]
  }> {
    // Validate regex upfront before polling/waiting
    if (input.find?.regex) {
      parseBoundedRegex(input.find.query)
    }

    const resolvedUnder = input.target
      ? await this.resolveTarget(input.target, {
          timeoutMs: input.when?.timeoutMs ?? 0,
          signal,
        })
      : undefined

    const waitTimeout = input.when ? (input.when.timeoutMs ?? this.policy.settings.waitMs) : 0
    const until = Date.now() + waitTimeout

    for (;;) {
      if (signal) guard(signal)
      const stamp = this.stamp
      let rawTree: (RawAriaTree | string)[]
      try {
        const snapTarget = resolvedUnder ? resolvedUnder.locator : this.page
        rawTree = (await (
          snapTarget as unknown as {
            ariaSnapshotJSON: (opts: { mode: string; boxes?: boolean; timeout: number }) => Promise<unknown>
          }
        ).ariaSnapshotJSON({
          mode: 'ai',
          boxes: Boolean(input.boxes),
          timeout: Math.max(5000, waitTimeout),
        })) as (RawAriaTree | string)[]
      } catch {
        if (input.when && Date.now() < until) {
          await delay(75, undefined, { signal })
          continue
        }
        fail('INCOMPLETE', 'observe', 'none', 'reconcile', { reason: 'failed to capture accessibility tree' })
      }

      // Evaluate `when` against the EXACT same uncropped accessible tree + document URL
      if (input.when) {
        const { textLower, roles } = collectUncroppedTreeSignals(rawTree)
        let parsedUrl: URL | null = null
        try {
          parsedUrl = new URL(this.page.url())
        } catch {
          parsedUrl = null
        }
        const matchMode = input.when.match ?? 'all'
        const ok =
          matchMode === 'any'
            ? input.when.conditions.some((c) => evaluateTreeCondition(c, textLower, roles, parsedUrl))
            : input.when.conditions.every((c) => evaluateTreeCondition(c, textLower, roles, parsedUrl))
        if (!ok) {
          if (Date.now() >= until) {
            fail('WAIT_TIMEOUT', 'observe', 'none', 'status', {
              reason: 'inspect when conditions were not satisfied before timeout',
            })
          }
          await delay(80, undefined, { signal })
          continue
        }
      }

      if (stamp !== this.stamp) {
        if (Date.now() < until) continue
        fail('DOCUMENT_CHANGED', 'observe', 'none', 'inspect', { reason: 'document navigated during observation' })
      }

      const version = token('ver')
      const [frameSnap, focus, title] = await Promise.all([
        this.frames.snapshot(),
        this.focus().catch(() => undefined),
        this.page.title().catch(() => ''),
      ])

      const signals = new Set<string>(frameSnap.signals)
      const gaps: string[] = [...frameSnap.gaps]
      const nodes: NodeInfo[] = []
      const fieldTasks: Promise<void>[] = []
      const redactPatterns = redactPatternList(this.policy.settings)

      const render = async (list: (RawAriaTree | string)[], depth: number, frame: Frame) => {
        if (input.depth !== undefined && depth > input.depth) return
        for (const entry of list) {
          const frameId = this.frames.recordObserved(frame)
          if (typeof entry === 'string') {
            nodes.push({ frame: frameId, depth, role: 'text', text: clean(entry, 4096) })
            continue
          }
          const { role, ref: nativeRef, box } = entry
          const editable = ['textbox', 'searchbox', 'spinbutton', 'combobox'].includes(role)
          const row: NodeInfo = {
            frame: frameId,
            depth,
            role,
            ...(entry.name ? { name: clean(entry.name, 512) } : {}),
            ...(!editable && entry.text ? { text: clean(entry.text, 4096) } : {}),
            ...(entry.url ? { href: safeURL(entry.url) } : {}),
          }

          const states: string[] = []
          for (const key of [
            'checked',
            'disabled',
            'selected',
            'expanded',
            'pressed',
            'active',
            'level',
            'required',
            'readonly',
            'invalid',
          ]) {
            const val = entry[key]
            if (val === true) states.push(key)
            else if (key === 'expanded' && val === false) states.push('collapsed')
            else if (val !== undefined && val !== false) states.push(`${key}=${String(val)}`)
          }
          if (states.length) row.states = states
          if (box) row.box = { x: box.x, y: box.y, w: box.width, h: box.height }
          nodes.push(row)

          let nextFrame = frame
          if (nativeRef && /^(f\d+)?e\d+$/.test(nativeRef)) {
            const locator = this.page.locator('aria-ref=' + nativeRef)
            const refId = token('ref')
            row.ref = refId

            if (role === 'iframe') {
              const handle = await locator.elementHandle({ timeout: 500 }).catch(() => null)
              const child = await handle?.contentFrame().catch(() => null)
              await handle?.dispose().catch(() => {})
              if (!child || !entry.children?.length) {
                gaps.push('FRAME_UNAVAILABLE')
                continue
              }
              nextFrame = child
            }

            if (role === 'link' && entry.url) {
              const linkTicket = this.registerLinkTicket(frame, entry.url, entry.name ?? entry.text ?? '', refId)
              if (linkTicket) row.link = linkTicket
            }

            const replaceSelectors = editable ? this.matchingReplaceSelectors(frame) : []
            const ruleSelectors = editable ? rules.map((r) => r.selector) : []

            fieldTasks.push(
              (async () => {
                const witness = await this.captureElementWitness(locator, frame).catch(() => null)
                if (!witness) {
                  delete row.ref
                  return
                }

                if (['row', 'treeitem', 'button', 'combobox', 'listitem'].includes(role)) {
                  const [expanded, label] = await Promise.all([
                    locator.getAttribute('aria-expanded', { timeout: 500 }).catch(() => null),
                    row.name ? Promise.resolve(null) : locator.getAttribute('aria-label', { timeout: 500 }).catch(() => null),
                  ])
                  if (label && !row.name) row.name = clean(label, 512)
                  if (expanded !== null) {
                    const st = expanded === 'true' ? 'expanded' : 'collapsed'
                    row.states ??= []
                    if (!row.states.includes(st)) row.states.push(st)
                  }
                }

                if (frame !== this.page.mainFrame() && input.boxes) {
                  const b = await locator.boundingBox({ timeout: 500 }).catch(() => null)
                  if (b) row.box = { x: b.x, y: b.y, w: b.width, h: b.height }
                }

                let linkHref: string | undefined
                let linkIndex: number | undefined
                let linkName: string | undefined
                if (role === 'link' && entry.url) {
                  const linkInfo = await locator
                    .evaluate(
                      (el) => ({
                        index: Array.from(el.ownerDocument.links).indexOf(el as HTMLAnchorElement),
                        href: (el as HTMLAnchorElement).href,
                        name: el.getAttribute('aria-label') || el.textContent?.trim() || '',
                      }),
                      undefined,
                      { timeout: 500 },
                    )
                    .catch(() => null)
                  if (linkInfo) {
                    linkHref = linkInfo.href
                    linkIndex = linkInfo.index
                    linkName = linkInfo.name
                  }
                }

                if (editable) {
                  if (ruleSelectors.length || input.values || replaceSelectors.length) {
                    const info = await locator
                      .evaluate(
                        (el, payload) => {
                          const inputEl = el as HTMLInputElement
                          const matchedRules = payload.ruleSelectors.filter((s) => {
                            try {
                              return inputEl.matches(s)
                            } catch {
                              return false
                            }
                          })
                          const matchedReplace = payload.replaceSelectors.filter((s) => {
                            try {
                              return inputEl.matches(s)
                            } catch {
                              return false
                            }
                          })
                          return {
                            type: inputEl.type,
                            connected: inputEl.isConnected,
                            focus: inputEl === inputEl.ownerDocument.activeElement,
                            action: inputEl.form?.action || inputEl.ownerDocument.URL,
                            sensitive: inputEl.matches(payload.secretFields),
                            value: inputEl.value,
                            matches: matchedRules,
                            uniqueSelectors: matchedRules.filter((s) => inputEl.ownerDocument.querySelectorAll(s).length === 1),
                            matchedReplace,
                          }
                        },
                        { ruleSelectors, replaceSelectors, secretFields: SECRET_FIELDS },
                        { timeout: 500 },
                      )
                      .catch(() => null)

                    if (info) {
                      if (rules.some((rule) => permitted(rule, frame, info))) row.grantMatch = true
                      const isGranted = row.grantMatch || info.matches.some((s) => this.grantedFields.has(s))
                      if (
                        input.values &&
                        !info.sensitive &&
                        !isGranted &&
                        typeof info.value === 'string' &&
                        !valueIsRedacted(info.value, redactPatterns)
                      ) {
                        row.value = clean(info.value, 512)
                      }
                      if (info.matchedReplace.length > 0) {
                        const rep = this.issueReplaceRef(frame, info.matchedReplace[0], witness, refId)
                        if (rep) row.replaceRef = rep
                      }
                    }
                  }
                }

                if (this.refs.size >= MAX_REFS) {
                  const oldest = this.refs.keys().next().value
                  if (oldest) this.refs.delete(oldest)
                }
                this.refs.set(refId, {
                  ref: refId,
                  native: nativeRef,
                  frame,
                  frameId,
                  document: this.frames.document(frame),
                  frameChain: this.frames.chainOf(frame),
                  snapshotVersion: version,
                  witness,
                  valueDigest: witness.valueDigest,
                  editEpoch: witness.editEpoch,
                  href: linkHref,
                  linkIndex,
                  name: linkName,
                })
              })(),
            )
          }

          if (entry.children && (!editable || role === 'combobox')) {
            await render(entry.children, depth + 1, nextFrame)
          }
        }
      }

      await render(rawTree, 0, resolvedUnder?.frame ?? this.page.mainFrame())
      await Promise.all(fieldTasks)

      if (signal) guard(signal)
      if (stamp !== this.stamp) {
        fail('DOCUMENT_CHANGED', 'observe', 'none', 'inspect', { reason: 'document navigated during tree build' })
      }
      if (nodes.length < 3) signals.add('sparse')

      let visible = nodes
      if (input.find) {
        visible = this.applyFind(nodes, input.find)
      }

      const document = this.document()
      this.saveSnapshot({
        version,
        document,
        createdAt: Date.now(),
        projection: {
          target: input.target,
          depth: input.depth,
          boxes: input.boxes,
          values: input.values,
          find: input.find,
        },
        nodes: visible,
      })

      return {
        version,
        document,
        title: clean(title),
        url: safeURL(this.page.url()),
        signals: [...signals],
        focus,
        frames: frameSnap.frames,
        gaps: [...new Set(gaps)],
        nodes: visible,
      }
    }
  }

  private applyFind(nodes: NodeInfo[], find: TreeFindOptions): NodeInfo[] {
    const searchable = nodes.map((r) => [r.name, r.text, r.href, r.value].filter(Boolean).join(' '))
    const matches = find.regex
      ? filterMatches(searchable, find.query)
      : searchable.map((v) => v.toLowerCase().includes(find.query.toLowerCase()))

    const keep = new Set<number>()
    const parentIdxStack: number[] = []
    let remaining = find.limit ?? Infinity
    const neighbors = Math.max(0, Math.min(10, find.neighbors ?? 0))

    for (let i = 0; i < nodes.length; i++) {
      const depth = nodes[i].depth ?? 0
      parentIdxStack.length = depth
      if (matches[i] && remaining > 0) {
        remaining--
        nodes[i].match = true
        keep.add(i)
        for (const pIdx of parentIdxStack) keep.add(pIdx)
        if (neighbors > 0) {
          for (let k = Math.max(0, i - neighbors); k <= Math.min(nodes.length - 1, i + neighbors); k++) {
            keep.add(k)
          }
        }
      }
      parentIdxStack.push(i)
    }

    return nodes.filter((_, idx) => keep.has(idx))
  }
}

export function digestValue(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export type { FrameInfo, FrameSignal }
