/**
 * Provider rate-limit hint (HTTP 429 / TikTok 36009002).
 * Unit tests for annotateRateLimit + one CLI test proving conn.invoke wires it
 * in and sends the request exactly once (no automatic retry).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { annotateRateLimit, parseRetryAfter, TIKTOK_SHOP_RATE_LIMIT_CODE } from './rate-limit-hint.js';

const NOW = Date.parse('2026-12-04T04:00:00Z');
const TT_429 = {
  status_code: 429,
  headers: { 'content-type': 'application/json', 'retry-after': '30' },
  body: { code: 36009002, message: 'This app has exceeded a shared app-group rate limit', request_id: '20261204115353CA69EF70D827A1041370' },
};

test('TikTok 429 / 36009002: readable message, retry_after, provider code and request_id; passthrough unchanged', () => {
  const out = annotateRateLimit(TT_429, { slug: 'tiktok_shop_affiliate', now: NOW });
  assert.equal(out.status_code, 429);
  assert.deepEqual(out.body, TT_429.body, 'provider body untouched');
  assert.deepEqual(out.headers, TT_429.headers, 'headers untouched');
  const rl = out.rate_limit;
  assert.match(rl.message, /^TikTok 平台限频，请稍后再试/);
  assert.match(rl.message, /code 36009002, shared app-group rate limit/);
  assert.match(rl.message, /NOT retried because of the rate limit/);
  assert.match(rl.message, /wait at least 30 seconds/);
  assert.match(rl.message, /request_id 20261204115353CA69EF70D827A1041370/);
  assert.equal(rl.retried, false);
  assert.equal(rl.retry_after_seconds, 30);
  assert.equal(rl.provider_code, TIKTOK_SHOP_RATE_LIMIT_CODE);
  assert.equal(rl.provider_request_id, '20261204115353CA69EF70D827A1041370');
  assert.equal(TT_429.rate_limit, undefined, 'input not mutated');
});

test('TikTok 36009002 in an HTTP 200 envelope is still a rate limit', () => {
  const out = annotateRateLimit({ status_code: 200, body: { code: 36009002, message: 'x', request_id: 'r1' } }, { slug: 'other' });
  assert.match(out.rate_limit.message, /^TikTok 平台限频/);
  assert.equal(out.rate_limit.provider_request_id, 'r1');
});

test('TikTok slug, 429 without Retry-After → "try again later", no retry_after_seconds', () => {
  const out = annotateRateLimit({ status_code: 429, body: { code: 36009002, request_id: 'r2' } }, { slug: 'tiktok_shop' });
  assert.match(out.rate_limit.message, /try again later, not right away/);
  assert.equal('retry_after_seconds' in out.rate_limit, false);
});

test('TikTok slug 429 without a body code still gets the TikTok wording; non-TikTok lookalike slugs do not', () => {
  const out = annotateRateLimit({ status_code: 429, body: { message: 'Too many requests' } }, { slug: 'tiktok_shop_affiliate' });
  assert.match(out.rate_limit.message, /^TikTok 平台限频，请稍后再试 \(TikTok rate limit: HTTP 429\)/);
  assert.doesNotMatch(out.rate_limit.message, /shared app-group/);
  assert.match(annotateRateLimit({ status_code: 429, body: {} }, { slug: 'tiktok_shop' }).rate_limit.message, /^TikTok/);
  for (const slug of ['tiktok_shopx', 'tiktok_ads', 'my_tiktok_shop', undefined]) {
    assert.match(annotateRateLimit({ status_code: 429, body: {} }, { slug }).rate_limit.message, /^The provider is rate-limiting/, String(slug));
  }
});

test('Retry-After: 0 → no "wait at least 0 seconds" wording, value still reported', () => {
  const out = annotateRateLimit({ status_code: 429, headers: { 'retry-after': '0' }, body: {} }, { slug: 'x' });
  assert.equal(out.rate_limit.retry_after_seconds, 0);
  assert.doesNotMatch(out.rate_limit.message, /wait at least 0/);
  assert.match(out.rate_limit.message, /try again later, not right away/);
});

test('body as a JSON string is parsed for code / request_id', () => {
  const out = annotateRateLimit({ status_code: 429, body: JSON.stringify({ code: 36009002, request_id: 'r3' }) }, {});
  assert.equal(out.rate_limit.provider_request_id, 'r3');
  assert.match(out.rate_limit.message, /^TikTok/);
});

test('other provider 429: generic message, case-insensitive Retry-After, no TikTok wording', () => {
  const out = annotateRateLimit({ status_code: 429, headers: { 'Retry-After': '5' }, body: { error: 'slow down' } }, { slug: 'github' });
  assert.match(out.rate_limit.message, /^The provider is rate-limiting this app \(HTTP 429\)/);
  assert.doesNotMatch(out.rate_limit.message, /TikTok/);
  assert.equal(out.rate_limit.retry_after_seconds, 5);
  assert.equal('provider_request_id' in out.rate_limit, false);
});

test('non-rate-limit results are returned as the same object', () => {
  for (const r of [
    { status_code: 200, body: { code: 0, data: {} } },
    { status_code: 500, body: { code: 36009004 } },
    { status_code: 401, body: 'x' },
  ]) {
    assert.equal(annotateRateLimit(r, { slug: 'tiktok_shop_affiliate' }), r);
  }
  assert.equal(annotateRateLimit(null), null);
  assert.equal(annotateRateLimit(undefined), undefined);
  const arr = [];
  assert.equal(annotateRateLimit(arr), arr);
});

test('binary 429 body: annotated without parsing the base64 payload', () => {
  const out = annotateRateLimit({ status_code: 429, body: 'e30=', body_encoding: 'base64' }, { slug: 'x' });
  assert.equal(out.rate_limit.retried, false);
  assert.equal('provider_code' in out.rate_limit, false);
});

test('parseRetryAfter: seconds, HTTP-date, junk and out-of-range', () => {
  assert.equal(parseRetryAfter('120', NOW), 120);
  assert.equal(parseRetryAfter(' 0 ', NOW), 0);
  assert.equal(parseRetryAfter(new Date(NOW + 90_500).toUTCString(), NOW), 90);
  assert.equal(parseRetryAfter(new Date(NOW - 10_000).toUTCString(), NOW), 0);
  assert.equal(parseRetryAfter('soon', NOW), undefined);
  assert.equal(parseRetryAfter('May 5', NOW), undefined, 'lenient Date.parse forms are refused');
  assert.equal(parseRetryAfter('Friday, 04-Dec-26 04:01:00 GMT', NOW), undefined, 'obsolete RFC 850 form not accepted');
  assert.equal(parseRetryAfter('-5', NOW), undefined);
  assert.equal(parseRetryAfter('', NOW), undefined);
  assert.equal(parseRetryAfter(undefined, NOW), undefined);
  assert.equal(parseRetryAfter(String(48 * 3600), NOW), undefined);
});

// --- CLI wiring: conn.invoke adds rate_limit and sends exactly once ----------

const cliPath = fileURLToPath(new URL('../cli/conn.js', import.meta.url));
const ORG = 'org-1';
const CONN = { id: 'c-tt', applicationId: 'app-tt', slug: 'tiktok_shop_affiliate', name: 'TikTok Shop Affiliate', status: 'active', credentialMode: 'proxy', credentialSource: 'composio' };

function setupHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'conn-429-'));
  const comp = path.join(home, 'zylos/components/openmax');
  fs.mkdirSync(path.join(comp, 'runtime/connect'), { recursive: true });
  fs.writeFileSync(path.join(comp, 'config.json'), JSON.stringify({ orgs: { s: { enabled: true, org_id: ORG, self: { member_id: 'm-self' } } } }));
  fs.writeFileSync(path.join(comp, `runtime/connect/connections-index.${ORG}.json`), JSON.stringify({ connections: { [CONN.id]: CONN } }));
  return home;
}

function runConn(home, params, apiUrl) {
  return new Promise((resolve) => {
    const env = { ...process.env, HOME: home, ZYLOS_DIR: path.join(home, 'zylos'), COCO_API_URL: apiUrl, COCO_AUTH_TOKEN: 'test-token', COCO_RPC_LOG: '0' };
    delete env.OPENMAX_CONN_EFFECT_LOG;
    delete env.COCO_ORG_ID;
    execFile(process.execPath, [cliPath, 'conn.invoke', JSON.stringify(params)], { env }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr });
    });
  });
}

test('conn.invoke: mocked TikTok 429 → one execute call, rate_limit block, body passthrough', async () => {
  const home = setupHome();
  let executes = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const send = (code, data) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (/\/connect\/connections\/[^/]+\/actions\/execute/.test(req.url)) {
        executes += 1;
        return send(200, { data: { status_code: 429, headers: { 'Retry-After': '60' }, body: TT_429.body }, request_id: 'r' });
      }
      return send(404, { error: { detail: 'not found' }, request_id: 'r0' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await runConn(home, { connectionId: CONN.id, action: 'tiktok_shop_affiliate_creator/search_creators', params: { page_size: 12 } }, `http://127.0.0.1:${server.address().port}`);
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.status_code, 429);
    assert.deepEqual(out.body, TT_429.body);
    assert.match(out.rate_limit.message, /^TikTok 平台限频，请稍后再试/);
    assert.equal(out.rate_limit.retry_after_seconds, 60);
    assert.equal(out.rate_limit.provider_request_id, TT_429.body.request_id);
    assert.equal(out.rate_limit.retried, false);
    assert.equal(executes, 1, 'a 429 is never retried automatically');
  } finally {
    await new Promise((r) => server.close(r));
  }
});
