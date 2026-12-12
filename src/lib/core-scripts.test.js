import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// node --test runs this file in its own process.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openmax-core-'));
process.env.HOME = home;
process.env.ZYLOS_DIR = path.join(home, 'zylos');
process.env.ZYLOS_DATA_DIR = path.join(process.env.ZYLOS_DIR, 'components/openmax');
const scripts = path.join(process.env.ZYLOS_DIR, '.claude/skills/comm-bridge/scripts');
const runtime = path.join(process.env.ZYLOS_DATA_DIR, 'runtime');
fs.mkdirSync(scripts, { recursive: true });
fs.mkdirSync(runtime, { recursive: true });
const { handleImOwnerNotice, refreshOwnerEndpoint } = await import('./im-owner-notice.js');
const { checkForUpdates, notifyUpgradeComplete } = await import('./auto-upgrade.js');
const { coreScript } = await import('./core-scripts.js');
const notice = path.join(scripts, 'c4-owner-notice.js');
const upgrade = path.join(scripts, 'upgrade-request.js');

test('absent scripts retain host DM delivery and sandbox rejection', async () => {
  assert.equal(coreScript('upgrade-request.js'), null);
  let sent = 0;
  const options = {
    sandboxed: false, resolveEndpoint: () => ({ channel: 'telegram', endpoint: '123' }),
    send: () => ++sent, maxAttempts: 1,
  };
  const event = { event_id: 'legacy', text: 'hello' };
  assert.equal(await handleImOwnerNotice(event, options), 'sent');
  assert.equal(await handleImOwnerNotice(event, {
    ...options, sandboxed: true, postHost: async () => ({ status: 403 }),
  }), 'forbidden');
  assert.equal(sent, 1);
});

test('Core owns notices including refresh, identity rejection and delivery failures', async () => {
  let legacy = 0;
  const count = () => { legacy++; return []; };
  const input = 'é'.repeat(32768);
  for (const sandboxed of [false, true]) {
    const options = { sandboxed, resolveEndpoint: count, postHost: count, send: count, maxAttempts: 1 };
    const send = text => handleImOwnerNotice({ event_id: 'current', text }, options);
    fs.writeFileSync(notice, `
      if (process.argv.length !== 2 || require('fs').readFileSync(0, 'utf8') !== 'é'.repeat(32768)) process.exit(1);
    `);
    assert.equal(await refreshOwnerEndpoint({ sandboxed, readRows: count }), null);
    assert.equal(await send(input), 'sent');
    assert.equal(await send(input + 'x'), 'invalid');
    assert.equal(await send('x\\0y'.replace('\\0', '\0')), 'invalid');
    for (const [code, expected] of Object.entries({
      COMPONENT_IDENTITY_REQUIRED: 'forbidden', COMPONENT_IDENTITY_INVALID: 'forbidden',
      INVALID_ARGS: 'invalid', OWNER_NOTICE_SEND_FAILED: 'failed',
    })) {
      fs.writeFileSync(notice, `console.error('${code}'); process.exitCode = 1;`);
      assert.equal(await send('hello'), expected);
    }
  }
  assert.equal(legacy, 0);
});

test('Core upgrade bypasses legacy marker DMs and records only accepted requests', async () => {
  const marker = path.join(runtime, 'upgrade-marker.json');
  fs.writeFileSync(marker, JSON.stringify({ completed: true, from: '1', to: '2' }));
  let legacy = 0;
  const count = () => { legacy++; };
  for (const sandboxed of [false, true]) {
    const runtimeDir = path.join(runtime, String(sandboxed));
    const accepted = path.join(runtimeDir, 'upgrade-notified-version');
    const check = () => checkForUpdates([], count, count, {
      sandboxed, runtimeDir, postHost: count,
      fetchFn: async () => ({ ok: true, json: async () => ({ tag_name: 'v999.0.0' }) }),
    });
    for (const output of ['bad json', '{"ok":false,"code":"AUTO_UPGRADE_DISABLED"}', '{"ok":true}']) {
      fs.writeFileSync(upgrade, `console.log('${output}'); process.exitCode = ${output === 'bad json' ? 0 : 1};`);
      await notifyUpgradeComplete([], count, count);
      await check();
      assert.equal(fs.existsSync(accepted), false);
      assert.ok(fs.existsSync(marker));
    }
    const calls = path.join(home, 'calls-' + sandboxed);
    fs.writeFileSync(upgrade, `
      if (process.argv.length !== 2) process.exit(1);
      require('fs').appendFileSync(${JSON.stringify(calls)}, 'x');
      console.log(JSON.stringify({ ok: true, name: 'openmax', phase: 'preparing', opId: 'upgrade-test' }));
    `);
    await check();
    await check();
    assert.equal(fs.readFileSync(accepted, 'utf8'), '999.0.0');
    assert.equal(fs.readFileSync(calls, 'utf8'), 'x');
  }
  assert.equal(legacy, 0);
});
