/**
 * Automatic mentions for plain-text c4-send messages (scripts/send.js
 * sendText), by owner decision (gavin.yang, 2026-12-08). It reverses the 2.35
 * "`@name` in text is plain text" rule (#265 / #267) for that one path only,
 * with the safeguards that rule was protecting:
 *
 *   - GROUP conversations only: endpoint kinds `group`, `group-topic`, and
 *     `sub` when its parent is a group (the conversation record's `type`, which
 *     for a sub-conversation is its parent's DM / GROUP — the type the bridge's
 *     DM / group policy reads). A DM, a DM topic and an app sub-conversation
 *     under a DM are never looked up; neither is a `sub` whose parent type
 *     cannot be told (fail closed: plain text, no mention, a warning).
 *   - EXACT match against the conversation roster's display names
 *     (GET /conversations/{id}/members, read like #354's mention_not_in_text
 *     check): case-insensitive, whole name, same boundary rule
 *     (send-body.js startsWithAtName) — a name ending in a Latin letter, digit
 *     or "_" must end the word, so "@luna.coco" never resolves to "luna"
 *     (#85) and "@gavin" never to "gavin.yang"; any other name may run into
 *     the next text ("@小明PR" → 小明). The longest matching name wins
 *     ("@gavin.yang" → gavin.yang when "gavin" also exists). No fuzzy or
 *     prefix matching.
 *   - Two or more members with that exact name → the whole send is refused
 *     (code mention_ambiguous); the Agent resends with explicit [STRUCTURED]
 *     mentions.
 *   - No match → sent as plain text; the name is reported back as unresolved.
 *   - Broadcast words (@所有人, @everyone, @all, @所有Agent, @all agents, …)
 *     are never converted; the sending Agent's own member_id is never
 *     mentioned; code is skipped — fenced blocks (``` and ~~~, possibly
 *     indented; an unclosed fence runs to the end; media-message.js
 *     splitFencedCode) and `inline` / ``inline`` code — while 4-space
 *     indented code is NOT recognised (it cannot be told from a list item's
 *     continuation line without a full Markdown parse); an "@"
 *     glued to a preceding word/path character (foo@bar.com, a/@b, v1.2@3) is
 *     not a mention (same guard as zylos-lark's at-mention.js).
 *
 * Explicit mentions ([STRUCTURED] with or without `mentions`, [MEDIA:…] +
 * [MENTIONS], [CARD]) never come here: those paths are unchanged.
 */

import { rosterMembers, startsWithAtName, startsWithBroadcastWord } from './send-body.js';
import { endpointKindOf } from './session-group.js';
import { convRecordFields } from './conv-org.js';
import { splitFencedCode } from './media-message.js';

/** Endpoint kinds whose plain-text sends get automatic mentions. */
export const AUTO_MENTION_KINDS = new Set(['group', 'group-topic', 'sub']);

// An inline code span on one line: a run of backticks up to the next run of
// the same length (CommonMark). An unmatched run is ordinary text. A span
// starts at a whole run (never inside one), which keeps the scan linear on
// long runs of backticks.
const INLINE_CODE = /(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g;

// An "@" right after one of these is part of an email, path, version or word.
const GLUED_BEFORE_AT = /[A-Za-z0-9_.+/\\-]/;

// The name-like token after an unmatched "@", for the unresolved report; a
// name starting with anything else (an emoji, punctuation) is reported up to
// the next space or separator.
const TOKEN_RE = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*/u;
const OTHER_TOKEN_RE = /^[^\s,，。、;；:：!?！？()（）[\]【】{}<>《》"'“”‘’`@]+/u;

function unresolvedToken(rest) {
  const m = TOKEN_RE.exec(rest) || OTHER_TOKEN_RE.exec(rest);
  return m ? m[0].replace(/[.-]+$/, '') : '';
}

// Every display name is trimmed and non-empty, so a name can only follow an
// "@" whose next character is not a space; that is the one pre-check, so a
// lookup never depends on which other names the message holds.
const NAME_START = /^[^\s@]/u;

// The non-code parts of `text`: [{start, text}] (fenced blocks and inline
// code spans removed).
function codeFreeParts(text) {
  const parts = [];
  let offset = 0;
  for (const run of splitFencedCode(text)) {
    if (!run.code) {
      let last = 0;
      for (const m of run.text.matchAll(INLINE_CODE)) {
        parts.push({ start: offset + last, text: run.text.slice(last, m.index) });
        last = m.index + m[0].length;
      }
      parts.push({ start: offset + last, text: run.text.slice(last) });
    }
    offset += run.text.length;
  }
  return parts.filter((p) => p.text !== '');
}

export function mentionAmbiguousError(ambiguous) {
  const lines = ambiguous.map(({ name, candidates }) => `"@${name}" matches ${candidates.length} members: `
    + candidates.map((c) => `${c.display_name} (member_id ${c.member_id}${c.kind ? `, ${c.kind}` : ''})`).join('; '));
  return Object.assign(
    new Error(`${lines.join(' | ')}. Nothing was sent: more than one member of this conversation has that exact name, `
      + 'so the plain-text @name cannot tell who is meant. Send it again as [STRUCTURED]{"content":"…","mentions":["<member_id>"]} '
      + 'with the member_id of the one you mean (keep "@<name>" in the text).'),
    {
      status: 400,
      code: 'mention_ambiguous',
      candidates: ambiguous.map(({ name, candidates }) => ({ name, members: candidates })),
    },
  );
}

/**
 * The "@" positions in `text` that may be mentions: outside code spans, not
 * glued to a preceding word/path character, and not a broadcast word.
 * @returns {{at:number, rest:string}[]} rest = the text after the "@"
 */
export function mentionCandidates(text) {
  if (typeof text !== 'string' || !text.includes('@')) return [];
  const out = [];
  for (const { start, text: segment } of codeFreeParts(text)) {
    for (let at = segment.indexOf('@'); at !== -1; at = segment.indexOf('@', at + 1)) {
      if (at > 0 && GLUED_BEFORE_AT.test(segment[at - 1])) continue;
      // A broadcast word ends at its own boundary, so the word may continue
      // into other text; the rest of the segment is what it is checked on.
      if (startsWithBroadcastWord(segment.slice(at))) continue;
      out.push({ at: start + at, rest: segment.slice(at + 1) });
    }
  }
  return out;
}

/** Whether `text` has anything the resolution could act on (no lookup otherwise). */
export function hasMentionCandidates(text) {
  return mentionCandidates(text).some(({ rest }) => NAME_START.test(rest));
}

/**
 * Resolve the `@name`s of one text against a roster.
 *
 * @param {string} text
 * @param {{member_id:string, display_name:string, kind?:string}[]} roster - rosterMembers()
 * @param {{selfMemberId?:string}} [opts]
 * @returns {{mentions:{type:'member', member_id:string, name:string}[], unresolved:string[],
 *   ambiguous:{name:string, candidates:object[]}[]}}
 *   mentions in text order, de-duplicated; unresolved names de-duplicated.
 */
export function resolveTextMentions(text, roster, { selfMemberId } = {}) {
  // display name (lower case) → members with that exact name
  const byName = new Map();
  for (const m of roster || []) {
    const key = m.display_name.toLowerCase();
    if (!byName.has(key)) byName.set(key, []);
    const list = byName.get(key);
    if (!list.some((x) => x.member_id === m.member_id)) list.push(m);
  }
  const names = [...byName.keys()].sort((a, b) => b.length - a.length);
  const mentions = [];
  const unresolved = [];
  const ambiguous = [];
  for (const { rest } of mentionCandidates(text)) {
    const key = names.find((n) => startsWithAtName(rest, byName.get(n)[0].display_name));
    if (key === undefined) {
      const token = unresolvedToken(rest);
      if (token && !unresolved.includes(token)) unresolved.push(token);
      continue;
    }
    // Self is never mentioned; when self shares the name with others, the
    // others are who is meant.
    const candidates = byName.get(key).filter((m) => !selfMemberId || m.member_id !== selfMemberId);
    if (!candidates.length) continue;
    if (candidates.length > 1) {
      if (!ambiguous.some((a) => a.name.toLowerCase() === key)) {
        ambiguous.push({ name: rest.slice(0, key.length), candidates });
      }
      continue;
    }
    const [m] = candidates;
    if (!mentions.some((x) => x.member_id === m.member_id)) {
      mentions.push({ type: 'member', member_id: m.member_id, name: m.display_name });
    }
  }
  return { mentions, unresolved, ambiguous };
}

/**
 * The target conversation: its endpoint kind (the endpoint's `|type:`, else
 * the stored record, else GET /conversations/{id}) and, when one was read,
 * its record fields (conv-org.js convRecordFields shape).
 */
async function readTarget(ep, { lookupRecord, fetchConversation, onFetched }) {
  const fetchFields = async () => {
    const res = await fetchConversation(ep.conversationId);
    const conv = res?.data && !res.type ? res.data : res;
    onFetched?.(conv);
    return convRecordFields(conv);
  };
  if (ep.endpointType) return { kind: ep.endpointType, fields: null, fetchFields };
  const stored = lookupRecord(ep.conversationId);
  // A sub-conversation stored without its owner kind (2.36.x) may be a DM
  // topic: look it up again, as session-group.js does.
  if (stored && !(stored.sub === true && !stored.ownerKind)) {
    const kind = endpointKindOf(stored);
    if (kind) return { kind, fields: stored, fetchFields };
  }
  const fields = await fetchFields();
  return { kind: endpointKindOf(fields), fields, fetchFields };
}

/**
 * The endpoint kind of the target conversation: the endpoint's `|type:`, else
 * the stored record, else GET /conversations/{id}. null when it cannot be told.
 *
 * @param {{conversationId:string, endpointType?:string}} ep - parseEndpoint result
 * @param {object} deps
 * @param {function} deps.lookupRecord - id → stored fields | null (conv-org.js lookupConvRecord)
 * @param {function} deps.fetchConversation - id → Promise<record> (GET /conversations/{id})
 * @param {function} [deps.onFetched] - (record) → void, e.g. store its type
 */
export async function conversationKind(ep, deps) {
  return (await readTarget(ep, deps)).kind;
}

/**
 * Whether an app sub-conversation (`sub`) sits under a group. Its record's
 * `type` is the parent's (DM / GROUP): the same field the bridge reads to
 * apply the DM or the group policy to it. Read from the fields already at
 * hand, else the stored record, else GET /conversations/{id}.
 * @returns {Promise<'group'|'not-group'|null>} null when it cannot be told
 */
async function subParent(target, ep, { lookupRecord }) {
  const typeOf = (f) => (f && typeof f.type === 'string' && f.type.trim() ? f.type.trim().toLowerCase() : '');
  let type = typeOf(target.fields) || typeOf(lookupRecord(ep.conversationId));
  if (!type) {
    try {
      type = typeOf(await target.fetchFields());
    } catch {
      return null;
    }
  }
  if (!type) return null;
  return type === 'group' ? 'group' : 'not-group';
}

/**
 * Plan the automatic mentions of a plain-text send, one entry per chunk.
 *
 * Each chunk mentions the members it names; a member named in several chunks
 * is mentioned once, on the first of them (one notification per send).
 *
 * @param {object} ep - parseEndpoint result
 * @param {string[]} chunks - splitMessage result
 * @param {object} deps
 * @param {function} deps.getMembers - id → Promise<GET /conversations/{id}/members answer>
 * @param {function} deps.lookupRecord
 * @param {function} deps.fetchConversation
 * @param {function} [deps.onFetched]
 * @param {string} [deps.selfMemberId]
 * @param {function} [deps.warn]
 * @returns {Promise<{perChunk:(object[]|undefined)[], mentioned:object[], unresolved:string[],
 *   unavailable?:string}>} perChunk[i] = wire mentions for chunk i, or undefined
 * @throws {Error} code mention_ambiguous — nothing may be sent
 */
export async function planAutoMentions(ep, chunks, deps) {
  const none = { perChunk: chunks.map(() => undefined), mentioned: [], unresolved: [] };
  if (!chunks.some((c) => hasMentionCandidates(c))) return none;
  const warn = deps.warn || ((m) => console.warn(m));
  const unavailable = (why) => {
    const unresolved = [];
    for (const c of chunks) {
      for (const { rest } of mentionCandidates(c)) {
        const token = unresolvedToken(rest);
        if (token && !unresolved.includes(token)) unresolved.push(token);
      }
    }
    warn(`[send] @name not resolved (${why}); sent as plain text, nobody was notified: ${unresolved.map((n) => `@${n}`).join(', ')}`);
    return { ...none, unresolved, unavailable: why };
  };

  let target;
  try {
    target = await readTarget(ep, deps);
  } catch (e) {
    return unavailable(`could not read the conversation type: ${e.message}`);
  }
  const { kind } = target;
  if (!kind) return unavailable('could not tell whether the conversation is a group or a DM');
  if (!AUTO_MENTION_KINDS.has(kind)) return none;
  if (kind === 'sub') {
    // An app sub-conversation is a DM when its parent is one: unchanged, like
    // a DM. When the parent cannot be told, fail closed the same way (no
    // roster lookup, plain text, nobody mentioned) — never guess "group".
    const parent = await subParent(target, ep, deps);
    if (parent === null) return unavailable('could not tell whether this sub-conversation is under a group or a DM');
    if (parent !== 'group') return none;
  }

  let roster;
  try {
    roster = rosterMembers(await deps.getMembers(ep.conversationId));
  } catch (e) {
    return unavailable(`could not read the conversation members: ${e.message}`);
  }
  if (!roster) return unavailable('the conversation members answer had no member list');

  const results = chunks.map((c) => resolveTextMentions(c, roster, { selfMemberId: deps.selfMemberId }));
  const ambiguous = [];
  for (const r of results) {
    for (const a of r.ambiguous) {
      if (!ambiguous.some((x) => x.name.toLowerCase() === a.name.toLowerCase())) ambiguous.push(a);
    }
  }
  if (ambiguous.length) throw mentionAmbiguousError(ambiguous);

  const seen = new Set();
  const mentioned = [];
  const perChunk = results.map((r, i) => {
    const fresh = r.mentions.filter((m) => !seen.has(m.member_id));
    fresh.forEach((m) => {
      seen.add(m.member_id);
      mentioned.push({ member_id: m.member_id, name: m.name, chunk: i });
    });
    return fresh.length ? fresh.map((m) => ({ type: 'member', member_id: m.member_id })) : undefined;
  });
  const unresolved = [];
  for (const r of results) for (const n of r.unresolved) if (!unresolved.includes(n)) unresolved.push(n);
  if (unresolved.length) {
    warn(`[send] no member of this conversation is named ${unresolved.map((n) => `@${n}`).join(', ')}; `
      + 'sent as plain text, nobody was notified for it');
  }
  return { perChunk, mentioned, unresolved };
}
