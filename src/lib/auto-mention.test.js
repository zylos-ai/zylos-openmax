import assert from 'node:assert/strict';
import test from 'node:test';
import {
  mentionCandidates, resolveTextMentions, planAutoMentions, conversationKind, AUTO_MENTION_KINDS,
} from './auto-mention.js';

const SELF = 'm-self';
const roster = [
  { member_id: 'm-luna', display_name: 'luna', kind: 'agent' },
  { member_id: 'm-luna-coco', display_name: 'luna.coco', kind: 'agent' },
  { member_id: 'm-gavin', display_name: 'gavin' },
  { member_id: 'm-gavin-yang', display_name: 'Gavin.Yang', kind: 'human' },
  { member_id: 'm-xiaoming', display_name: '小明', kind: 'human' },
  { member_id: 'm-lisa-h', display_name: 'Lisa', kind: 'human' },
  { member_id: 'm-lisa-a', display_name: 'lisa', kind: 'agent' },
  { member_id: SELF, display_name: 'Zylos', kind: 'agent' },
  { member_id: 'm-bob', display_name: 'Bob', kind: 'human' },
  { member_id: 'm-bob-agent', display_name: 'Bob', kind: 'agent' },
];
const resolve = (text) => resolveTextMentions(text, roster, { selfMemberId: SELF });
const ids = (r) => r.mentions.map((m) => m.member_id);

test('exact hit, case-insensitive', () => {
  assert.deepEqual(ids(resolve('@luna 请看')), ['m-luna']);
  assert.deepEqual(ids(resolve('@LUNA 请看')), ['m-luna']);
  assert.deepEqual(ids(resolve('@gavin.yang ok')), ['m-gavin-yang']);
  assert.deepEqual(resolve('@luna 请看').unresolved, []);
});

test('boundary: luna vs luna.coco, gavin vs gavin.yang (longest wins, no prefix match)', () => {
  assert.deepEqual(ids(resolve('@luna.coco please')), ['m-luna-coco']);
  assert.deepEqual(ids(resolve('@gavin.yang please')), ['m-gavin-yang']);
  assert.deepEqual(ids(resolve('@gavin please')), ['m-gavin']);
  assert.deepEqual(ids(resolve('@gavin.')), ['m-gavin'], 'a sentence-ending dot is not part of the name');
  const r = resolve('@lunatic @gavin_x @gavin-y @luna.cocox');
  assert.deepEqual(ids(r), []);
  assert.deepEqual(r.unresolved, ['lunatic', 'gavin_x', 'gavin-y', 'luna.cocox']);
});

test('a CJK name may run into the following text', () => {
  assert.deepEqual(ids(resolve('@小明PR已合并')), ['m-xiaoming']);
  assert.deepEqual(ids(resolve('谢谢@小明，请看')), ['m-xiaoming'], 'CJK before the @ is fine');
});

test('more than one member with the exact name is ambiguous (person and Agent)', () => {
  const r = resolve('@Lisa 请看');
  assert.deepEqual(r.mentions, []);
  assert.equal(r.ambiguous.length, 1);
  assert.deepEqual(r.ambiguous[0].candidates.map((c) => [c.member_id, c.kind]), [['m-lisa-h', 'human'], ['m-lisa-a', 'agent']]);
});

test('broadcast words are never converted nor reported', () => {
  for (const t of ['@所有人 看下', '@everyone hi', '@all hi', '@所有Agent 看下', '@all agents hi', '@all_agents', '@allagents', '@ALL']) {
    const r = resolveTextMentions(t, [...roster, { member_id: 'm-all', display_name: 'all' }, { member_id: 'm-every', display_name: 'everyone' }]);
    assert.deepEqual(r.mentions, [], t);
    assert.deepEqual(r.unresolved, [], t);
  }
});

test('the sending Agent itself is never mentioned; a name it shares goes to the other member', () => {
  const r = resolve('@zylos 我自己');
  assert.deepEqual(r.mentions, []);
  assert.deepEqual(r.unresolved, []);
  const shared = resolveTextMentions('@Max hi', [{ member_id: SELF, display_name: 'Max' }, { member_id: 'm-max', display_name: 'max' }], { selfMemberId: SELF });
  assert.deepEqual(ids(shared), ['m-max']);
  assert.deepEqual(shared.ambiguous, []);
});

test('code spans, emails and paths are not mentions', () => {
  const text = 'see `@luna` and\n```\n@gavin\n```\nmail luna@luna.coco, path a/@luna, v1@luna';
  assert.deepEqual(mentionCandidates(text), []);
  const r = resolve(text);
  assert.deepEqual(r.mentions, []);
  assert.deepEqual(r.unresolved, []);
  assert.deepEqual(ids(resolve('`code` then @luna')), ['m-luna']);
  assert.deepEqual(ids(resolve('mid-line ``` is no fence @luna')), ['m-luna']);
});

test('fences: ~~~ blocks, indented and longer fences, an unclosed fence (rest is code), ``double`` inline code', () => {
  const none = (t) => {
    assert.deepEqual(mentionCandidates(t), [], t);
    assert.deepEqual(resolve(t).unresolved, [], t);
  };
  none('~~~\n@luna\n~~~');
  none('~~~js\n@luna\n~~~');
  none('  ```\n@luna\n  ```');
  none('````\n```\n@luna\n````');
  none('text\n```\n@luna never closed\n@gavin');
  none('text\n~~~\n@luna never closed');
  none('``a `@luna` b``');
  none('```\r\n@luna\r\n```');
  // A ~~~ fence is not closed by ``` (and the reverse): still code.
  none('~~~\n```\n@luna\n');
  // After a closed fence, text is scanned again.
  assert.deepEqual(ids(resolve('~~~\n@gavin\n~~~\n@luna hi')), ['m-luna']);
  assert.deepEqual(ids(resolve('```\n@gavin\n```\r\n@luna hi')), ['m-luna']);
  // An unmatched backtick run is ordinary text.
  assert.deepEqual(ids(resolve('a ` b @luna')), ['m-luna']);
  // Documented limit: 4-space indented code is not recognised (it cannot be
  // told from a list item's continuation without a Markdown parse).
  assert.deepEqual(ids(resolve('para\n\n    @luna')), ['m-luna']);
});

test('longest name wins: "Gavin" and "Gavin Yang", "小明" and "小明明"', () => {
  const people = [
    { member_id: 'm-g', display_name: 'Gavin' },
    { member_id: 'm-gy', display_name: 'Gavin Yang' },
    { member_id: 'm-xm', display_name: '小明' },
    { member_id: 'm-xmm', display_name: '小明明' },
  ];
  // Both roster orders: the result must not depend on it.
  for (const r of [people, [...people].reverse()]) {
    assert.deepEqual(ids(resolveTextMentions('@Gavin Yang hi', r)), ['m-gy']);
    assert.deepEqual(ids(resolveTextMentions('@小明明 你好', r)), ['m-xmm']);
    assert.deepEqual(ids(resolveTextMentions('@Gavin hi', r)), ['m-g']);
    assert.deepEqual(ids(resolveTextMentions('@小明 你好', r)), ['m-xm']);
  }
});

test('CJK name runs into the next text: "@张三丰来了" → 张三 unless 张三丰 is a member', () => {
  assert.deepEqual(ids(resolveTextMentions('@张三丰来了', [{ member_id: 'm-zs', display_name: '张三' }])), ['m-zs']);
  assert.deepEqual(ids(resolveTextMentions('@张三丰来了', [
    { member_id: 'm-zs', display_name: '张三' }, { member_id: 'm-zsf', display_name: '张三丰' },
  ])), ['m-zsf']);
  // A quoted line is parsed too.
  assert.deepEqual(ids(resolve('> @luna 说过\n好的')), ['m-luna']);
});

test('a name starting with an emoji or punctuation: same result alone or next to other names', () => {
  const cat = [...roster, { member_id: 'm-cat', display_name: '🐱Cat' }, { member_id: 'm-bot', display_name: '[bot]' }];
  for (const t of ['@🐱Cat hi', '@luna @🐱Cat hi']) {
    assert.ok(ids(resolveTextMentions(t, cat)).includes('m-cat'), t);
  }
  assert.deepEqual(ids(resolveTextMentions('@[bot] run', cat)), ['m-bot']);
  // Unknown: reported as unresolved either way.
  assert.deepEqual(resolve('@🐶Dog hi').unresolved, ['🐶Dog']);
  assert.deepEqual(resolve('@luna @🐶Dog，你好').unresolved, ['🐶Dog']);
});

test('several names, duplicates once, in text order', () => {
  const r = resolve('@小明 @luna and @luna again, @nobody');
  assert.deepEqual(ids(r), ['m-xiaoming', 'm-luna']);
  assert.deepEqual(r.unresolved, ['nobody']);
});

// ---- planAutoMentions ------------------------------------------------------

function deps({ kind = 'group', members = roster, membersError, fetchConv, stored = null } = {}) {
  const calls = [];
  const warnings = [];
  return {
    calls,
    warnings,
    getMembers: async (id) => {
      calls.push(`members:${id}`);
      if (membersError) throw membersError;
      return { data: members };
    },
    lookupRecord: () => stored,
    fetchConversation: async (id) => {
      calls.push(`conv:${id}`);
      if (fetchConv instanceof Error) throw fetchConv;
      return fetchConv ?? { type: kind.toUpperCase() };
    },
    selfMemberId: SELF,
    warn: (m) => warnings.push(m),
  };
}

test('group endpoint: mentions resolved, roster read once', async () => {
  const d = deps();
  const out = await planAutoMentions({ conversationId: 'c1', endpointType: 'group' }, ['@luna hi'], d);
  assert.deepEqual(out.perChunk, [[{ type: 'member', member_id: 'm-luna' }]]);
  assert.deepEqual(out.mentioned, [{ member_id: 'm-luna', name: 'luna', chunk: 0 }]);
  assert.deepEqual(d.calls, ['members:c1']);
});

test('sub-conversation under a group and group topic are resolved; DM and DM topic are never looked up', async () => {
  for (const endpointType of ['sub', 'group-topic']) {
    const out = await planAutoMentions({ conversationId: 'c', endpointType }, ['@luna'], deps());
    assert.equal(out.mentioned.length, 1, endpointType);
  }
  for (const endpointType of ['dm', 'dm-topic']) {
    const d = deps();
    const out = await planAutoMentions({ conversationId: 'c', endpointType }, ['@luna hi'], d);
    assert.deepEqual(out.perChunk, [undefined]);
    assert.deepEqual(out.unresolved, []);
    assert.deepEqual(d.calls, [], endpointType);
  }
  assert.deepEqual([...AUTO_MENTION_KINDS].sort(), ['group', 'group-topic', 'sub']);
});

test('app sub-conversation: mentions only when its parent is a group (record type); a DM one is a DM', async () => {
  const sub = { conversationId: 'c', endpointType: 'sub' };
  // Parent type from the stored record: no request for it.
  const storedGroup = deps({ stored: { type: 'GROUP', sub: true, parentId: 'p', ownerKind: 'app' } });
  assert.equal((await planAutoMentions(sub, ['@luna'], storedGroup)).mentioned.length, 1);
  assert.deepEqual(storedGroup.calls, ['members:c']);

  const storedDm = deps({ stored: { type: 'DM', sub: true, parentId: 'p', ownerKind: 'app' } });
  const dmOut = await planAutoMentions(sub, ['@luna hi'], storedDm);
  assert.deepEqual(dmOut, { perChunk: [undefined], mentioned: [], unresolved: [] });
  assert.deepEqual(storedDm.calls, [], 'a DM sub-conversation is never looked up');
  assert.deepEqual(storedDm.warnings, []);

  // Not stored: GET /conversations/{id} tells the parent type.
  const fetchedDm = deps({ fetchConv: { data: { type: 'DM', parent_conversation_id: 'p', context_owner_kind: 'app' } } });
  assert.deepEqual((await planAutoMentions(sub, ['@luna'], fetchedDm)).perChunk, [undefined]);
  assert.deepEqual(fetchedDm.calls, ['conv:c']);

  // Bare endpoint of a DM sub-conversation: the one record read gives both.
  const bareDm = deps({ fetchConv: { data: { type: 'DM', parent_conversation_id: 'p', context_owner_kind: 'app' } } });
  assert.deepEqual((await planAutoMentions({ conversationId: 'c' }, ['@luna'], bareDm)).perChunk, [undefined]);
  assert.deepEqual(bareDm.calls, ['conv:c']);
  const bareGroup = deps({ fetchConv: { data: { type: 'GROUP', parent_conversation_id: 'p', context_owner_kind: 'app' } } });
  assert.equal((await planAutoMentions({ conversationId: 'c' }, ['@luna'], bareGroup)).mentioned.length, 1);
  assert.deepEqual(bareGroup.calls, ['conv:c', 'members:c']);

  // Parent type cannot be told: fail closed — plain text, no roster lookup, no mention, a warning.
  for (const fetchConv of [new Error('timeout'), { data: { parent_conversation_id: 'p' } }]) {
    const d = deps({ fetchConv });
    const out = await planAutoMentions(sub, ['@luna hi'], d);
    assert.deepEqual(out.perChunk, [undefined]);
    assert.deepEqual(out.mentioned, []);
    assert.ok(!d.calls.includes('members:c'));
    assert.match(d.warnings.join('\n'), /sub-conversation/);
    assert.deepEqual(out.unresolved, ['luna']);
    assert.match(out.unavailable, /sub-conversation/);
  }
});

test('a long run of backticks is scanned in linear time', async () => {
  const text = `a ${'`'.repeat(3000)} @luna b`;
  const start = process.hrtime.bigint();
  for (let i = 0; i < 5; i += 1) mentionCandidates(text);
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  assert.ok(ms < 200, `scan took ${ms} ms`);
  assert.equal(mentionCandidates(`x \`@luna\` y @luna`).length, 1);
});

test('the candidate pre-check matches the resolver: "@🐱Cat hi" alone reads the roster', async () => {
  const members = [...roster, { member_id: 'm-cat', display_name: '🐱Cat' }];
  const d = deps({ members });
  const out = await planAutoMentions({ conversationId: 'c', endpointType: 'group' }, ['@🐱Cat hi'], d);
  assert.deepEqual(out.perChunk, [[{ type: 'member', member_id: 'm-cat' }]]);
  assert.deepEqual(d.calls, ['members:c']);
  // "@" followed by a space is no candidate: no lookup.
  const none = deps();
  await planAutoMentions({ conversationId: 'c', endpointType: 'group' }, ['a @ b'], none);
  assert.deepEqual(none.calls, []);
});

test('no @ candidate → no lookup at all', async () => {
  const d = deps();
  const out = await planAutoMentions({ conversationId: 'c' }, ['hello foo@bar.com `@luna` @所有人'], d);
  assert.deepEqual(d.calls, []);
  assert.deepEqual(out.perChunk, [undefined]);
});

test('bare endpoint: type from the stored record, else GET /conversations/{id}', async () => {
  const fromStore = deps({ stored: { type: 'GROUP' } });
  await planAutoMentions({ conversationId: 'c' }, ['@luna'], fromStore);
  assert.deepEqual(fromStore.calls, ['members:c']);

  const dm = deps({ kind: 'dm' });
  const out = await planAutoMentions({ conversationId: 'c' }, ['@luna'], dm);
  assert.deepEqual(dm.calls, ['conv:c']);
  assert.deepEqual(out.perChunk, [undefined]);

  assert.equal(await conversationKind({ conversationId: 'c' }, {
    lookupRecord: () => ({ type: 'DM', sub: true, parentId: 'p' }), // 2.36.x record, no owner kind
    fetchConversation: async () => ({ data: { type: 'DM', parent_conversation_id: 'p', context_owner_kind: 'platform' } }),
  }), 'dm-topic');
});

test('ambiguous name → throws mention_ambiguous with every candidate', async () => {
  await assert.rejects(
    planAutoMentions({ conversationId: 'c', endpointType: 'group' }, ['@luna and @lisa'], deps()),
    (e) => {
      assert.equal(e.code, 'mention_ambiguous');
      assert.equal(e.status, 400);
      assert.match(e.message, /m-lisa-h, human/);
      assert.match(e.message, /m-lisa-a, agent/);
      assert.match(e.message, /\[STRUCTURED\]/);
      assert.deepEqual(e.candidates[0].members.map((m) => m.member_id), ['m-lisa-h', 'm-lisa-a']);
      return true;
    },
  );
});

test('no match → unresolved_mentions and a warning', async () => {
  const d = deps();
  const out = await planAutoMentions({ conversationId: 'c', endpointType: 'group' }, ['@lunna typo'], d);
  assert.deepEqual(out.perChunk, [undefined]);
  assert.deepEqual(out.unresolved, ['lunna']);
  assert.match(d.warnings.join('\n'), /@lunna/);
});

test('roster cannot be read → no mentions, flagged, warning; not thrown', async () => {
  const d = deps({ membersError: new Error('ECONNRESET') });
  const out = await planAutoMentions({ conversationId: 'c', endpointType: 'group' }, ['@luna hi'], d);
  assert.deepEqual(out.perChunk, [undefined]);
  assert.deepEqual(out.unresolved, ['luna']);
  assert.match(out.unavailable, /ECONNRESET/);
  assert.equal(d.warnings.length, 1);

  const typeFail = deps({ fetchConv: new Error('timeout') });
  const out2 = await planAutoMentions({ conversationId: 'c' }, ['@luna hi'], typeFail);
  assert.match(out2.unavailable, /timeout/);
  assert.deepEqual(out2.unresolved, ['luna']);
});

test('chunks: each chunk carries the mentions it names; a repeated member only on its first chunk', async () => {
  const chunks = ['@luna part one', 'part two @小明 and @luna', 'part three'];
  const out = await planAutoMentions({ conversationId: 'c', endpointType: 'group' }, chunks, deps());
  assert.deepEqual(out.perChunk, [
    [{ type: 'member', member_id: 'm-luna' }],
    [{ type: 'member', member_id: 'm-xiaoming' }],
    undefined,
  ]);
  assert.deepEqual(out.mentioned.map((m) => [m.member_id, m.chunk]), [['m-luna', 0], ['m-xiaoming', 1]]);
});
