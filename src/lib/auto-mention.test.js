import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { autoMentions, resolveAtMentions, maskCode } from './auto-mention.js';
import { sendStructuredMessage, parseStructuredMessage, STRUCTURED_PREFIX } from './send-body.js';
import { createRunStore } from './activity/run-store.js';

const JOURNEYS = '019f0000-aaaa-7bbb-8ccc-000000000001';
const NOAH = '019f0000-aaaa-7bbb-8ccc-000000000002';
const NOAH_YANG = '019f0000-aaaa-7bbb-8ccc-000000000003';
const VEGA = '019f0000-aaaa-7bbb-8ccc-000000000004';
const XIAO_B = '019f0000-aaaa-7bbb-8ccc-000000000005';
const SAM_1 = '019f0000-aaaa-7bbb-8ccc-000000000006';
const SAM_2 = '019f0000-aaaa-7bbb-8ccc-000000000007';

const roster = [
  { member_id: JOURNEYS, display_name: 'zylos-Journeys' },
  { member_id: NOAH, display_name: 'noah' },
  { member_id: NOAH_YANG, display_name: 'noah.yang' },
  { member_id: VEGA, display_name: 'vega-noah' },
  { member_id: XIAO_B, display_name: '小B' },
  { member_id: SAM_1, display_name: 'Sam' },
  { member_id: SAM_2, display_name: 'sam' },
];
const rosterMap = new Map(roster.map((m) => [m.member_id, m.display_name]));

function deps(res = { data: roster }) {
  const gets = [];
  return {
    gets,
    apiPath: (p) => `/api/v1${p}`,
    get: async (p) => {
      gets.push(p);
      if (res instanceof Error) throw res;
      return res;
    },
  };
}

const member = (member_id) => ({ type: 'member', member_id });

test('resolveAtMentions: names with dots, hyphens and CJK resolve; the longest name wins', () => {
  const r = resolveAtMentions('@zylos-Journeys @noah.yang @vega-noah @小B请看 @noah', rosterMap);
  assert.deepEqual(r.memberIds, [JOURNEYS, NOAH_YANG, VEGA, XIAO_B, NOAH]);
  assert.deepEqual(r.unresolved, []);
  assert.deepEqual(r.ambiguous, []);
});

test('resolveAtMentions: a name with a space resolves', () => {
  const r = resolveAtMentions('hi @Vega Noah ok', new Map([[VEGA, 'vega noah']]));
  assert.deepEqual(r.memberIds, [VEGA]);
});

test('resolveAtMentions: a Latin name must end at a word edge ("@noah.coco" is not noah)', () => {
  const r = resolveAtMentions('@noah.coco @noahx', rosterMap);
  assert.deepEqual(r.memberIds, []);
  assert.deepEqual(r.unresolved, ['@noah.coco', '@noahx']);
});

test('resolveAtMentions: two members with the same name are ambiguous, nobody is mentioned', () => {
  const r = resolveAtMentions('@sam 请看', rosterMap);
  assert.deepEqual(r.memberIds, []);
  assert.deepEqual(r.ambiguous, ['@Sam']);
});

test('resolveAtMentions: @ in inline code, fenced code and e-mail addresses is ignored; broadcasts are never resolved', () => {
  const text = 'mail noah@x.com, run `@noah` or\n```\n@noah.yang\n```\n@所有人 @all @所有Agent';
  const r = resolveAtMentions(text, rosterMap);
  assert.deepEqual(r, { memberIds: [], unresolved: [], ambiguous: [] });
  assert.equal(maskCode('a `@b` c').length, 'a `@b` c'.length);
});

test('🔴 autoMentions: plain-text "@name" gets its member mention attached', async () => {
  const d = deps();
  const [m] = await autoMentions('conv-a', ['@noah.yang 请看'], undefined, '[send]', d);
  assert.deepEqual(m, [member(NOAH_YANG)]);
  assert.deepEqual(d.gets, ['/api/v1/conversations/conv-a/members']);
});

test('autoMentions: an explicit mention is kept and not duplicated; a new one is appended', async () => {
  const [same] = await autoMentions('conv-a', ['@noah 请看'], [NOAH], '[STRUCTURED]', deps());
  assert.deepEqual(same, [NOAH], 'nothing added → the explicit list is returned as given');
  const [more] = await autoMentions('conv-a', ['@noah 和 @小B'], [member(NOAH), { type: 'all' }], '[STRUCTURED]', deps());
  assert.deepEqual(more, [member(NOAH), { type: 'all' }, member(XIAO_B)]);
});

test('autoMentions: unknown / ambiguous names send unchanged with a warning naming the token', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const [m] = await autoMentions('conv-a', ['@nobody 和 @sam 请看'], undefined, '[send]', deps());
  assert.equal(m, undefined);
  const lines = warn.mock.calls.map((c) => c.arguments[0]);
  assert.ok(lines.some((l) => /@nobody matches no member of conversation conv-a/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /@Sam matches more than one member/.test(l)), lines.join('\n'));
});

test('autoMentions: no candidate "@" (none, code span, e-mail, broadcast) → no roster read', async () => {
  const d = deps();
  const out = await autoMentions('conv-a', ['hello', '`@noah`', 'a@b.com', '@所有人'], undefined, '[send]', d);
  assert.deepEqual(out, [undefined, undefined, undefined, undefined]);
  assert.deepEqual(d.gets, []);
});

test('autoMentions: a failed roster read is fail-open — explicit mentions only, a warning', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const [m] = await autoMentions('conv-a', ['@noah'], undefined, '[send]', deps(new Error('boom')));
  assert.equal(m, undefined);
  assert.match(warn.mock.calls[0].arguments[0], /could not read the members of conversation conv-a \(boom\)/);
  const [unreadable] = await autoMentions('conv-a', ['@noah'], undefined, '[send]', deps({ weird: true }));
  assert.equal(unreadable, undefined);
});

test('autoMentions: one roster read for several chunks, each chunk gets only its own mentions', async () => {
  const d = deps();
  const out = await autoMentions('conv-a', ['@noah part 1', 'part 2', '@小B part 3'], undefined, '[send]', d);
  assert.deepEqual(out, [[member(NOAH)], undefined, [member(XIAO_B)]]);
  assert.equal(d.gets.length, 1);
});

test('🔴 sendStructuredMessage: "@name" without its mention → the mention is attached on the POST', async () => {
  const posts = [];
  const d = { ...deps(), post: async (p, body) => { posts.push({ p, body }); return { id: 'm1' }; } };
  const parsed = parseStructuredMessage(`${STRUCTURED_PREFIX}${JSON.stringify({ content: '@小B 和 @noah.yang 请看', mentions: [NOAH_YANG] })}`);
  const runStore = createRunStore({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'om-auto-mention-runs-')) });
  await sendStructuredMessage('conv-a', parsed, { ...d, runStore, planFirstReply: () => null });
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body.mentions, [member(NOAH_YANG), member(XIAO_B)]);
});
