const VALIDITY_MS = 24 * 60 * 60 * 1000;
const RENEW_MS = 12 * 60 * 60 * 1000;
const MAX_RETRY_MS = 5 * 60 * 1000;

export function createRunCapability({ api, onExpiry, onUnsupported, now, warn }) {
  const connections = new Map();

  function close(orgId) {
    const connection = connections.get(orgId);
    if (connection) clearTimeout(connection.timer);
    connections.delete(orgId);
  }

  async function probe(orgId, connection) {
    const generation = ++connection.generation;
    let delay = RENEW_MS;
    const started = now();
    let expires;
    try {
      await api.declare(orgId);
      expires = started + VALIDITY_MS;
    } catch (error) {
      if (error.status === 404) expires = 0;
      else {
        delay = connection.retry;
        warn(`[run-events] capability declaration failed: ${error.status ?? error.code ?? 'network error'}`);
      }
    }
    if (connections.get(orgId) !== connection || generation !== connection.generation) return;
    if (expires !== undefined) onExpiry(orgId, expires);
    if (expires === 0) onUnsupported(orgId);
    connection.retry = expires !== undefined ? 1000 : Math.min(delay * 2, MAX_RETRY_MS);
    connection.timer = setTimeout(() => void probe(orgId, connection), delay);
    connection.timer.unref();
    return Boolean(expires);
  }

  function refresh(orgId) {
    const connection = connections.get(orgId);
    if (!connection) return;
    clearTimeout(connection.timer);
    return probe(orgId, connection);
  }

  return {
    close,
    refresh,
    redeclare(orgId) {
      onExpiry(orgId, 0);
      return refresh(orgId);
    },
    open(orgId) {
      close(orgId);
      connections.set(orgId, { generation: 0, retry: 1000 });
      refresh(orgId);
    },
    stop() {
      for (const orgId of connections.keys()) close(orgId);
    },
  };
}
