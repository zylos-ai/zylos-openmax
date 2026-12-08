import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Automatic mentions of a plain-text c4-send message (src/lib/auto-mention.js),
// end to end through scripts/send.js: group / sub-conversation only, exact
// roster names, ambiguous → refused with nothing posted, no match →
// unresolved_mentions, DM never looked up, explicit paths unchanged.

const SEND_JS = fileURLToPath(new URL('./send.js', import.meta.url));
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'om-send-auto-mention-'));

const CONV = '01a1ecc0-6935-7910-b5e5-598b2ef4cee4';
const CONV_PATH = `/api/v1/conversations/${CONV}`;
const SELF = '01a1ecbc-0000-7000-8000-00000000self';
const LUNA = '01a1ecbc-0000-7000-8000-0000000luna';
const LUNA_COCO = '01a1ecbc-0000-7000-8000-00000lunacoco';
const LISA_H = '01a1ecbc-0000-7000-8000-00000lisa0h';
const LISA_A = '01a1ecbc-0000-7000-8000-00000lisa0a';
const ROSTER = { status: 200, body: { data: [
  { member_id: SELF, display_name: 'Zylos', kind: 'agent' },
  { member_id: LUNA, display_name: 'luna', kind: 'agent' },
  { member_id: LUNA_COCO, display_name: 'luna.coco', kind: 'agent' },
  { member_id: LISA_H, display_name: 'Lisa', kind: 'human' },
  { member_id: LISA_A, display_name: 'Lisa', kind: 'agent' },
] } };

// The sending Agent's own member_id, read by send.js from config.json.
fs.mkdirSync(path.join(HOME, 'zylos/components/openmax'), { recursive: true });
fs.writeFileSync(path.join(HOME, 'zylos/components/openmax/config.json'), JSON.stringify({
  orgs: { test: { enabled: true, org_id: 'org-test', self: { member_id: SELF } } },
}));

async function send(message, {
  endpoint = `${CONV}|type:group`,
  members = ROSTER,
  conversation = { status: 200, body: { id: CONV, type: 'GROUP', can_mention_all: true } },
} = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined });
      let reply;
      if (req.method === 'GET' && req.url === CONV_PATH) reply = conversation;
      else if (req.method === 'GET' && req.url === `${CONV_PATH}/members`) reply = members;
      else if (req.method === 'POST') reply = { status: 200, body: { id: `m${requests.length}` } };
      else reply = { status: 404, body: {} };
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const outcome = await new Promise((resolve) => {
      const child = spawn(process.execPath, [SEND_JS, endpoint, message], {
        env: {
          ...process.env,
          HOME,
          COCO_ORG_ID: 'org-test',
          COCO_API_URL: `http://127.0.0.1:${port}`,
          COCO_AUTH_TOKEN: 'test-token',
          COCO_RPC_LOG: '0',
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('close', (code) => resolve({
        code,
        stderr,
        result: code ? null : JSON.parse(stdout.trim().split('\n').pop()),
        failure: code ? JSON.parse(stderr.trim().split('\n').pop()) : null,
      }));
    });
    return {
      ...outcome,
      messages: requests.filter((r) => r.method === 'POST' && r.url === `${CONV_PATH}/messages`),
      memberGets: requests.filter((r) => r.method === 'GET' && r.url === `${CONV_PATH}/members`),
      convGets: requests.filter((r) => r.method === 'GET' && r.url === CONV_PATH),
    };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('group: "@luna" mentions luna; "@luna.coco" mentions luna.coco, not luna', async () => {
  const a = await send('@LUNA 请看');
  assert.equal(a.code, 0, a.stderr);
  assert.deepEqual(a.messages[0].body.mentions, [{ type: 'member', member_id: LUNA }]);
  assert.equal(a.messages[0].body.content.body.text, '@LUNA 请看', 'text unchanged');
  assert.deepEqual(a.result.mentions, [{ member_id: LUNA, name: 'luna', chunk: 0 }]);
  assert.equal('unresolved_mentions' in a.result, false);

  const b = await send('@luna.coco please read');
  assert.equal(b.code, 0, b.stderr);
  assert.deepEqual(b.messages[0].body.mentions, [{ type: 'member', member_id: LUNA_COCO }]);
});

test('🔴 ambiguous name (a person and an Agent both "Lisa") → exit 1, mention_ambiguous, nothing posted', async () => {
  const { code, failure, messages } = await send('@luna @lisa 请看');
  assert.equal(code, 1);
  assert.equal(messages.length, 0);
  assert.equal(failure.code, 'mention_ambiguous');
  assert.equal(failure.status, 400);
  assert.match(failure.error, new RegExp(`${LISA_H}, human`));
  assert.match(failure.error, new RegExp(`${LISA_A}, agent`));
  assert.match(failure.error, /\[STRUCTURED\]/);
  assert.deepEqual(failure.candidates[0].members.map((m) => m.member_id), [LISA_H, LISA_A]);
});

test('no match → sent as plain text, unresolved_mentions in the result and a warning', async () => {
  const { code, result, stderr, messages } = await send('@lunna typo');
  assert.equal(code, 0, stderr);
  assert.equal(messages.length, 1);
  assert.equal('mentions' in messages[0].body, false);
  assert.deepEqual(result.unresolved_mentions, ['lunna']);
  assert.match(stderr, /@lunna/);
});

test('broadcast words, self, code spans and emails: no mention, no roster lookup when nothing else', async () => {
  const { code, stderr, messages, memberGets } = await send('@所有人 @all_agents mail a@luna.coco `@luna`');
  assert.equal(code, 0, stderr);
  assert.equal(memberGets.length, 0);
  assert.equal('mentions' in messages[0].body, false);

  const self = await send('@zylos 自己');
  assert.equal(self.code, 0, self.stderr);
  assert.equal('mentions' in self.messages[0].body, false);
  assert.equal('unresolved_mentions' in self.result, false);
});

test('DM: never looked up, "@luna" stays plain text', async () => {
  const { code, stderr, messages, memberGets, convGets, result } = await send('@luna hi', { endpoint: `${CONV}|type:dm` });
  assert.equal(code, 0, stderr);
  assert.equal(memberGets.length + convGets.length, 0);
  assert.equal('mentions' in messages[0].body, false);
  assert.equal('unresolved_mentions' in result, false);
});

test('bare endpoint: the conversation type is looked up first (GROUP → resolved, DM → not)', async () => {
  const g = await send('@luna hi', { endpoint: CONV });
  assert.equal(g.code, 0, g.stderr);
  assert.deepEqual(g.messages[0].body.mentions, [{ type: 'member', member_id: LUNA }]);
});

test('roster cannot be read → sent without mentions, flagged, not failed', async () => {
  const { code, stderr, messages, result } = await send('@luna hi', { members: { status: 500, body: { error: 'boom' } } });
  assert.equal(code, 0, stderr);
  assert.equal(messages.length, 1);
  assert.equal('mentions' in messages[0].body, false);
  assert.deepEqual(result.unresolved_mentions, ['luna']);
  assert.match(result.mentions_unavailable, /members/);
});

test('explicit [STRUCTURED] mentions win: no auto-resolution on top; [STRUCTURED] without mentions mentions nobody', async () => {
  const explicit = await send(`[STRUCTURED]${JSON.stringify({ content: '@luna.coco and @luna', mentions: [LUNA_COCO] })}`);
  assert.equal(explicit.code, 0, explicit.stderr);
  assert.deepEqual(explicit.messages[0].body.mentions, [{ type: 'member', member_id: LUNA_COCO }]);

  const none = await send(`[STRUCTURED]${JSON.stringify({ content: '@luna hi' })}`);
  assert.equal(none.code, 0, none.stderr);
  assert.equal('mentions' in none.messages[0].body, false);
  assert.equal(none.memberGets.length, 0);
});

test('long text: the mention rides on the chunk that names it, once per member', async () => {
  const message = `intro\n\n${'a'.repeat(2980)}\n\n@luna 第二段 @luna.coco\n\n${'b'.repeat(2980)}\n\n@luna again`;
  const { code, stderr, messages, result, memberGets } = await send(message);
  assert.equal(code, 0, stderr);
  assert.equal(messages.length, 3);
  assert.equal(memberGets.length, 1, 'roster read once for all chunks');
  assert.equal('mentions' in messages[0].body, false);
  assert.deepEqual(messages[1].body.mentions, [
    { type: 'member', member_id: LUNA }, { type: 'member', member_id: LUNA_COCO },
  ]);
  assert.equal('mentions' in messages[2].body, false, 'luna was already mentioned on chunk 2');
  assert.deepEqual(result.mentions.map((m) => m.chunk), [1, 1]);
});
