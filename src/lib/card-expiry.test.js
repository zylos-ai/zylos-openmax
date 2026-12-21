/**
 * Card expiry: `expiresIn` on the send, the server's `expiresAt` on the local
 * record, and the notice that moves it.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildChoiceRequest, buildDisplayRequest, buildFormRequest, InteractionRequestError } from './interaction-request.js';
import { CARD_PREFIX, parseCardMessage, sendCardMessage } from './card-message.js';
import {
  formGroupStatus, isCardExpired, isExpired, recordPendingQuestion, findPendingQuestion, updatePendingExpiry,
} from './pending-question.js';
import {
  answeredCardOf, cardExpiryChangeFacts, CARD_EXPIRY_CHANGED_SCHEMA, formatReceiptForModel, receiptFacts,
} from './interaction-receipt.js';
import { formatInboundForC4 } from './message.js';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

test('expiresIn goes out as expires_in_minutes on choice and form cards; a bad duration is refused', () => {
  const choice = { title: 't', text: 'x', options: ['a', 'b'] };
  const form = { title: 't', fields: [{ key: 'q', label: 'q?', options: ['a', 'b'] }] };
  assert.equal(buildChoiceRequest({ ...choice, expiresIn: '90m' }).expires_in_minutes, 90);
  assert.equal(buildChoiceRequest({ ...choice, expiresIn: '2h' }).expires_in_minutes, 120);
  assert.equal(buildFormRequest({ ...form, expiresIn: '1d' }).expires_in_minutes, 1440);
  assert.equal('expires_in_minutes' in buildChoiceRequest(choice), false);
  for (const bad of ['1.5h', '0m', '2w', 90, 'tomorrow']) {
    assert.throws(() => buildChoiceRequest({ ...choice, expiresIn: bad }), (e) => e instanceof InteractionRequestError && e.field === 'expiresIn', String(bad));
  }
  // The range is checked before anything is sent, and the message states it.
  for (const bad of ['9m', '31d', '43201m', '1000d']) {
    assert.throws(() => buildChoiceRequest({ ...choice, expiresIn: bad }), (e) => e.field === 'expiresIn' && /10 minutes and 30 days/.test(e.message), bad);
  }
  assert.throws(() => buildChoiceRequest({ ...choice, expiresIn: 'tomorrow' }), (e) => /10 minutes and 30 days/.test(e.message));
  assert.equal(buildChoiceRequest({ ...choice, expiresIn: '10m' }).expires_in_minutes, 10);
  assert.equal(buildChoiceRequest({ ...choice, expiresIn: '30d' }).expires_in_minutes, 43200);
  // A display card has nothing to answer, so nothing to expire.
  assert.throws(() => buildDisplayRequest({ title: 't', text: 'x', expiresIn: '2h' }), (e) => e.field === 'expiresIn');
});

test('[CARD]: the declared expiry is sent and the server\'s expires_at is recorded', async () => {
  const msg = `${CARD_PREFIX}${JSON.stringify({ kind: 'deploy', askedOf: 'm-1', title: 'ship?', text: 'x', options: ['yes', 'no'], expiresIn: '2h' })}`;
  const bodies = [];
  const recorded = [];
  await sendCardMessage('dm-1', parseCardMessage(msg), {
    post: async (_url, body) => { bodies.push(body); return { data: { message_id: 'c1', action_ids: ['o1', 'o2'], expires_at: '2026-12-20T10:00:00Z' } }; },
    recordQuestion: (r) => recorded.push(r),
    conversationType: async () => 'dm',
  });
  assert.equal(bodies[0].expires_in_minutes, 120);
  assert.equal(recorded[0].expiresAt, '2026-12-20T10:00:00.000Z');
});

test('a card past its expiresAt is expired; a receipt read after it is not refused within the 30-day window', () => {
  const now = Date.parse('2026-12-20T12:00:00Z');
  const rec = { askedAt: new Date(now - 3 * HOUR).toISOString(), expiresAt: new Date(now - HOUR).toISOString() };
  assert.equal(isCardExpired(rec, now), true);
  // The server refused anything after the expiry, so a receipt here was in time.
  assert.equal(isExpired(rec, now), false);
  assert.equal(isCardExpired({ ...rec, expiresAt: new Date(now + HOUR).toISOString() }, now), false);
  // No expiresAt (a record from before expiries): the window from askedAt.
  assert.equal(isCardExpired({ askedAt: new Date(now - 31 * DAY).toISOString() }, now), true);
  assert.equal(isCardExpired({ askedAt: new Date(now - DAY).toISOString() }, now), false);
  // An expiry moved past 30 days keeps a late receipt acceptable until then.
  assert.equal(isExpired({ askedAt: new Date(now - 31 * DAY).toISOString(), expiresAt: new Date(now + HOUR).toISOString() }, now), false);
});

test('updatePendingExpiry moves the record\'s expiresAt; a split group reads it', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'card-expiry-')), 'pending.json');
  const now = Date.now();
  const card = (index, expiresAt) => ({
    kind: 'k', interactionType: 'form', askedOf: ['m-1'], conversationId: 'g-1', cardMessageId: `f${index}`,
    askedAt: new Date(now - HOUR).toISOString(), expiresAt, group: { id: 'grp', index, total: 2 },
    fields: { q: ['o1', 'o2'] }, questions: { q: { label: 'q?', required: true, optionKeys: ['', ''], optionLabels: ['a', 'b'] } },
  });
  recordPendingQuestion(card(1, new Date(now + HOUR).toISOString()), { file });
  recordPendingQuestion(card(2, new Date(now - 60_000).toISOString()), { file });
  assert.deepEqual(formGroupStatus('g-1', 'grp', now, { file }).expired, [2]);

  assert.equal(updatePendingExpiry('f2', '2026-12-31T00:00:00+08:00', { file }), true);
  assert.equal(findPendingQuestion('f2', { file }).expiresAt, '2026-12-30T16:00:00.000Z');
  assert.equal(updatePendingExpiry('not-on-file', '2026-12-31T00:00:00Z', { file }), false);
  assert.equal(updatePendingExpiry('f1', 'soon', { file }), false);
});

function expiryNotice(body = {}) {
  return {
    id: '1789889353000',
    type: 'INTERACTION_RECEIPT',
    sender_type: 'SYSTEM',
    conversation_id: 'sys-dm-1',
    content: {
      content_type: 'interaction_receipt',
      body: {
        schema: CARD_EXPIRY_CHANGED_SCHEMA,
        text: 'Ann changed the expiry of "ship?" from 12/20 10:00 to 12/22 18:00.',
        origin: { conversation_id: 'origin-1', message_id: 'c1' },
        title: 'ship?',
        previous_expires_at: '2026-12-20T10:00:00Z',
        expires_at: '2026-12-22T10:00:00Z',
        changed_by: { member_id: 'm-ann', kind: 'human' },
        changed_at: '2026-12-19T08:00:00Z',
        ...body,
      },
    },
  };
}

test('an expiry-change notice: facts, a rendering, a header element, and no answered card', () => {
  const msg = expiryNotice();
  const facts = cardExpiryChangeFacts(msg);
  assert.deepEqual(facts, {
    cardConversationId: 'origin-1', cardMessageId: 'c1', expiresAt: '2026-12-22T10:00:00Z',
    previousExpiresAt: '2026-12-20T10:00:00Z', changedByMemberId: 'm-ann', changedByKind: 'human', changedAt: '2026-12-19T08:00:00Z',
  });
  assert.match(formatReceiptForModel(msg), /^\[card expiry changed\] Ann changed/);
  assert.equal(receiptFacts(msg), null);
  // It names a card but answers nothing: the lost-receipt watcher must not count it.
  assert.equal(answeredCardOf(msg), undefined);
  assert.equal(answeredCardOf({ ...expiryNotice(), content: { content_type: 'interaction_receipt', body: { origin: { conversation_id: 'o', message_id: 'c9' }, action_id: 'opt_0', selected_action_ids: ['opt_0'] } } }), 'c9');

  const header = formatInboundForC4({ type: 'dm', id: 'sys-dm-1' }, { displayName: 'system' }, { content: 'x', messageId: 'm1' }, [], { cardExpiryChange: facts });
  assert.match(header, /<card-expiry-changed expires-at="2026-12-22T10:00:00Z" previous-expires-at="2026-12-20T10:00:00Z" card-conversation-id="origin-1" card-message-id="c1" changed-by-member-id="m-ann" changed-by-kind="human" changed-at="2026-12-19T08:00:00Z"\/>/);

  // Not trusted from a non-system sender, and not without a usable new time.
  assert.equal(cardExpiryChangeFacts({ ...msg, sender_type: 'HUMAN' }), null);
  assert.equal(cardExpiryChangeFacts(expiryNotice({ expires_at: 'later' })), null);
});
