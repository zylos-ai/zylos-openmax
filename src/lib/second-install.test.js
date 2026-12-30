/**
 * Two installs on one host (#529): each names its Dashboard keys and market
 * data after its own component. The modules are loaded from a real
 * `<tmp>/.claude/skills/<name>/` copy, as an installed component is.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { componentName } from './component-name.js';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIRST_NAMES = ['openmax-metrics', 'openmax-groups', 'openmax-market'];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openmax-second-install-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function install(name) {
  const root = path.join(tmp, '.claude', 'skills', name);
  for (const dir of ['src', 'hooks']) fs.cpSync(path.join(REPO, dir), path.join(root, dir), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'package.json'), path.join(root, 'package.json'));
  if (fs.existsSync(path.join(REPO, 'node_modules'))) {
    fs.symlinkSync(fs.realpathSync(path.join(REPO, 'node_modules')), path.join(root, 'node_modules'), 'dir');
  }
  const load = (file) => import(pathToFileURL(path.join(root, file)).href);
  return {
    client: await load('src/lib/dashboard-client.js'),
    market: await load('src/market/dashboard.js'),
    marketConfig: await load('src/market/config.js'),
    openmaxConfig: await load('src/market/openmax-config.js'),
    marketKey: await load('src/market/hooks/lib/dashboard-key.js'),
    marketSetup: await load('hooks/lib/market-setup.js'),
    im: await load('src/market/starter/im.js'),
    emitter: await load('src/market/shard-emitter.js'),
  };
}
const first = await install('openmax');
const second = await install('openmax-int');

test('component name: install directory, then ZYLOS_COMPONENT, then openmax', () => {
  const skills = path.join('/h', 'zylos', '.claude', 'skills');
  const installed = (name, env = {}) => componentName({ env, skillRoot: path.join(skills, name) });
  assert.equal(installed('openmax'), 'openmax');
  assert.equal(installed('openmax-int'), 'openmax-int');
  // A value inherited from the parent process must not rename an installed copy.
  assert.equal(installed('openmax-int', { ZYLOS_COMPONENT: 'openmax' }), 'openmax-int');
  const elsewhere = (env) => componentName({ env, skillRoot: '/zylos/component' });
  assert.equal(elsewhere({ ZYLOS_COMPONENT: 'openmax-int' }), 'openmax-int');
  assert.equal(elsewhere({}), 'openmax');
  assert.equal(elsewhere({ ZYLOS_COMPONENT: '' }), 'openmax');
  assert.equal(elsewhere({ ZYLOS_COMPONENT: '../x' }), 'openmax');
});

test('the default install keeps its key names and paths; a second copy gets its own', () => {
  const env = { ZYLOS_DIR: '/h/zylos' };
  for (const [copy, name] of [[first, 'openmax'], [second, 'openmax-int']]) {
    assert.equal(copy.client.GROUPS_KEY_NAME, `${name}-groups`);
    assert.equal(copy.market.KEY_NAME, `${name}-market`);
    assert.equal(copy.marketConfig.defaultDataDir(env), path.join('/h/zylos/components', name, 'market'));
    assert.equal(copy.openmaxConfig.openmaxConfigPath('/h/zylos'), path.join('/h/zylos/components', name, 'config.json'));
    assert.equal(copy.im.openmaxDir('/h/zylos'), path.join('/h/zylos/.claude/skills', name));
    assert.equal(copy.emitter.displayDataDir('/unused', { ZYLOS_DIR: '/zylos' }),
      `\${ZYLOS_DIR:-$HOME/zylos}/components/${name}/market`);
  }
});

test('market.mode is read from the copy\'s own config', () => {
  const zylosDir = path.join(tmp, 'mode');
  for (const [name, mode] of [['openmax', 'auto'], ['openmax-int', 'off']]) {
    fs.mkdirSync(path.join(zylosDir, 'components', name), { recursive: true });
    fs.writeFileSync(path.join(zylosDir, 'components', name, 'config.json'), JSON.stringify({ market: { mode } }));
  }
  assert.equal(first.marketSetup.marketMode(zylosDir), 'auto');
  assert.equal(second.marketSetup.marketMode(zylosDir), 'off');
});

// The stored key answers 401 and every name is already taken, so renewal goes generate -> rotate.
async function renew(copy, opts = {}) {
  const cli = [];
  const persisted = [];
  const client = copy.client.createDashboardClient({
    log: () => {}, warn: () => {}, sandboxed: false, dashboardApiKey: 'zylos_ak_stale', now: () => 0,
    fetch: async (url, init) => {
      if (!url.endsWith('/api/auth/token')) return new Response('{}', { status: 200 });
      if (init.headers.Authorization !== 'Bearer zylos_ak_new') return new Response('{}', { status: 401 });
      return new Response(JSON.stringify({ token: 'zylos_st_t', ttl_seconds: 3600 }), { status: 200 });
    },
    execFile: async (file, args) => {
      cli.push(args.slice(1));
      if (args[1] === 'generate') throw Object.assign(new Error('exit 1'), { stderr: 'already exists' });
      return { stdout: 'New key: zylos_ak_new\n' };
    },
    fileExists: () => true,
    persistKey: (key) => persisted.push(key),
    ...opts,
  });
  await client.get(3470, '/api/x');
  assert.deepEqual(persisted, ['zylos_ak_new']);
  return cli;
}

test('renewing a rejected key only generates / rotates the copy\'s own names', async () => {
  for (const [copy, name] of [[first, 'openmax'], [second, 'openmax-int']]) {
    assert.deepEqual(await renew(copy), [
      ['generate', `${name}-metrics`, 'read'], ['rotate', `${name}-metrics`]]);
    const scope = 'groups.read,groups.control,groups.settings';
    assert.deepEqual(await renew(copy, { keyName: copy.client.GROUPS_KEY_NAME, keyScope: scope }), [
      ['generate', `${name}-groups`, scope], ['rotate', `${name}-groups`]]);
  }
});

test('market key setup and removal only touch the copy\'s own name', async () => {
  const zylosDir = path.join(tmp, 'market-host');
  fs.mkdirSync(path.join(zylosDir, '.zylos'), { recursive: true });
  fs.writeFileSync(path.join(zylosDir, '.zylos', 'config.json'), JSON.stringify({ session_mode: 'multi' }));
  const script = second.marketKey.apiKeyScript(zylosDir);
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, '');
  const calls = [];
  let taken = true;
  const run = (file, args) => {
    if (file === 'zylos') return { status: 0, stdout: '1.3.0', stderr: '' };
    calls.push(args.slice(1));
    if (args[1] === 'revoke') taken = false;
    if (args[1] === 'generate' && !taken) return { status: 0, stdout: 'Key: zylos_ak_marketkey1\n', stderr: '' };
    return args[1] === 'revoke' ? { status: 0, stdout: '', stderr: '' } : { status: 1, stdout: '', stderr: 'already exists' };
  };
  const dataDir = second.marketConfig.defaultDataDir({ ZYLOS_DIR: zylosDir });
  const quiet = { env: {}, zylosDir, dataDir, run, log: () => {}, error: () => {} };
  assert.equal(await second.marketKey.provisionDashboardKey({ ...quiet, sandboxed: false }), 'replaced');
  second.marketKey.revokeDashboardKey(quiet);
  assert.deepEqual(calls.map((c) => c[0]), ['generate', 'revoke', 'generate', 'revoke']);
  assert.deepEqual([...new Set(calls.map((c) => c[1]))], ['openmax-int-market']);
  assert.ok(!calls.some((c) => FIRST_NAMES.includes(c[1])));
});

test('the groups key still takes the group path under either name', async () => {
  for (const copy of [first, second]) {
    const seen = [];
    let refreshed = 0;
    const dashboardSocket = {
      available: () => true,
      refreshGrants: async () => { refreshed += 1; },
      canLaunchGroups: () => true,
      canReadSchedules: () => true,
      request: async (method, pathname, body, timeout, peerFallbackKind) => {
        seen.push(peerFallbackKind);
        return new Response('{}', { status: 200 });
      },
    };
    const make = (keyName) => copy.client.createDashboardClient({
      sandboxed: false, dashboardSocket, log: () => {}, warn: () => {}, ...(keyName ? { keyName } : {}),
    });
    await make(copy.client.GROUPS_KEY_NAME).get(3470, '/api/groups');
    assert.deepEqual([refreshed, seen], [1, ['groups']]);
    await make().get(3470, '/api/groups');
    assert.deepEqual([refreshed, seen], [1, ['groups', undefined]]);
  }
});

// comm-bridge cannot be imported (it starts the service), so its wiring is checked in the source.
test('comm-bridge names the groups key after the component', () => {
  const src = fs.readFileSync(path.join(REPO, 'src', 'comm-bridge.js'), 'utf8');
  assert.match(src, /keyName: GROUPS_KEY_NAME,/);
});
