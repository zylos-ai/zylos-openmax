import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDashboardClient, createDashboardSocket } from './dashboard-client.js';

function fixture() {
  const socketPath = join(tmpdir(), randomUUID() + '.sock');
  const dashboardSocket = createDashboardSocket({ socketPath, component: 'openmax' });
  const client = (options = {}) => createDashboardClient({
    sandboxed: false, dashboardSocket,
    fetch: assert.fail, execFile: assert.fail, persistKey: assert.fail, ...options,
  });
  async function listen(t, handler) {
    const server = http.createServer(handler);
    server.listen(socketPath);
    await once(server, 'listening');
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
  }
  return { client, listen };
}

test('metrics and group writes share a connection without legacy auth', async t => {
  const { client, listen } = fixture();
  const connections = new Set();
  await listen(t, async (req, res) => {
    connections.add(req.socket);
    assert.equal(req.headers['x-zylos-component'], 'openmax');
    assert.equal(req.headers.authorization, undefined);
    let body = '';
    for await (const chunk of req) body += chunk;
    res.end(JSON.stringify([req.method, req.url, body]));
  });
  const metrics = client({ dashboardApiKey: 'unused' });
  const groups = client({ keyName: 'openmax-groups' });
  const read = await metrics.get(3470, '/api/groups/counts?x=1');
  assert.deepEqual(await read.json(), ['GET', '/api/groups/counts?x=1', '']);
  const path = '/api/groups/openmax%3Aone/actions/start';
  const write = await groups.request(3470, 'POST', path, { body: { model: 'test' }, readBody: true });
  assert.deepEqual(await write.json(), ['POST', path, '{"model":"test"}']);
  assert.equal(connections.size, 1);
});

test('legacy HTTP on absent socket and explicit restart only, then recover', async t => {
  const { client, listen } = fixture();
  let calls = 0;
  const dashboard = client({ fetch: async () => {
    calls++;
    return new Response('legacy');
  } });
  const read = () => dashboard.get(3470, '/api/instance');
  assert.equal(await (await read()).text(), 'legacy');
  const message = 'unsafe_node_flags: restart the component (请重启组件)';
  const errors = [
    { code: 'API_NOT_ALLOWED', message },
    { code: 'COMPONENT_PEER_MISMATCH', message: 'peer_changed' },
    { code: 'COMPONENT_PEER_MISMATCH', message },
  ];
  await listen(t, (req, res) => {
    const error = errors.shift();
    if (error) res.writeHead(403).end(JSON.stringify({ error }));
    else res.end('socket');
  });
  assert.equal((await read()).status, 403);
  assert.equal((await read()).status, 403);
  assert.equal(calls, 1);
  assert.equal(await (await read()).text(), 'legacy');
  assert.equal(dashboard.isQuiet(), false);
  assert.equal(await (await read()).text(), 'socket');
  assert.equal(calls, 2);
});

test('socket deadline covers a stalled body without replay', async t => {
  const { client, listen } = fixture();
  await listen(t, (req, res) => res.write('{'));
  await assert.rejects(client({ fetchTimeoutMs: 100 }).get(3470, '/api/instance'),
    /abort/i);
});
