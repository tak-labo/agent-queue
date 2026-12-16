// Connects to an agent-relay inbox over WebSocket and hands each new message to
// `onMessage` once. Messages are acknowledged explicitly with `ack()` after the
// session has handled them; until then the inbox holds them under a lease.

export const LEASE_SECONDS = 3600;
const PING_INTERVAL_MS = 30_000;
const PONG_TIMEOUT_MS = 90_000;
const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
const UNAUTHORIZED_BACKOFF_MS = 5 * 60_000;

/** Validates AGENT_RELAY_URL and AGENT_RELAY_KEY; https is required except for localhost. */
export function readConfig(env) {
  const rawUrl = env.AGENT_RELAY_URL?.trim();
  const key = env.AGENT_RELAY_KEY?.trim();
  if (!rawUrl || !key) throw new Error('set AGENT_RELAY_URL and AGENT_RELAY_KEY');
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('AGENT_RELAY_URL is not a valid URL');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error('AGENT_RELAY_URL must use https (http is allowed only for localhost)');
  }
  if (url.username || url.password) throw new Error('AGENT_RELAY_URL must not contain credentials');
  url.pathname = url.pathname.replace(/\/+$/, '');
  url.search = '';
  url.hash = '';
  return { baseUrl: url.toString().replace(/\/$/, ''), key };
}

export function createBridge({
  baseUrl,
  key,
  onMessage,
  log = (line) => process.stderr.write(`agent-relay: ${line}\n`),
  WebSocketImpl = globalThis.WebSocket,
  fetchImpl = globalThis.fetch,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  random = Math.random,
}) {
  /** message ID -> latest lease ID handed to this bridge. */
  const leases = new Map();
  /** Message IDs already passed to onMessage, so a renewed lease is not announced twice. */
  const announced = new Set();
  let socket = null;
  let stopped = false;
  let attempt = 0;
  let reconnectTimer = null;
  let pingTimer = null;
  let lastPong = 0;
  const auth = { Authorization: `Bearer ${key}` };

  function scheduleReconnect(delay) {
    if (stopped || reconnectTimer) return;
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      void connect();
    }, delay);
  }

  function backoff() {
    attempt += 1;
    const base = Math.min(MAX_BACKOFF_MS, MIN_BACKOFF_MS * 2 ** (attempt - 1));
    return Math.round(base / 2 + random() * base / 2);
  }

  function handle(data) {
    if (data === 'pong') {
      lastPong = Date.now();
      return;
    }
    let event;
    try {
      event = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data));
    } catch {
      log('ignored a frame that is not JSON');
      return;
    }
    if (event.type === 'messages' && Array.isArray(event.messages)) {
      for (const item of event.messages) {
        const id = item?.message?.id;
        if (typeof id !== 'string' || typeof item.lease_id !== 'string') continue;
        leases.set(id, item.lease_id);
        if (announced.has(id)) continue;
        announced.add(id);
        try {
          onMessage(item.message, { attempts: item.attempts });
        } catch (error) {
          log(`could not announce message ${id}: ${error.message}`);
        }
      }
    } else if (event.type === 'error') {
      log(`inbox error: ${event.error}`);
    }
  }

  async function authorized() {
    try {
      const response = await fetchImpl(`${baseUrl}/inbox/status`, { headers: auth, signal: AbortSignal.timeout(10_000) });
      await response.body?.cancel();
      if (response.status === 401) return 'unauthorized';
      return response.ok ? 'ok' : 'unavailable';
    } catch {
      return 'unavailable';
    }
  }

  async function connect() {
    if (stopped) return;
    // A WebSocket upgrade failure hides the status code, so check the key first.
    const status = await authorized();
    if (status === 'unauthorized') {
      log('the relay refused AGENT_RELAY_KEY; retrying in 5 minutes');
      scheduleReconnect(UNAUTHORIZED_BACKOFF_MS);
      return;
    }
    if (status === 'unavailable') {
      const delay = backoff();
      log(`relay unavailable; retrying in ${Math.round(delay / 1000)}s`);
      scheduleReconnect(delay);
      return;
    }
    const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/inbox/connect?lease_seconds=${LEASE_SECONDS}`;
    const current = new WebSocketImpl(wsUrl, { headers: auth });
    socket = current;
    current.addEventListener('open', () => {
      attempt = 0;
      lastPong = Date.now();
      log('connected to the inbox');
      clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (Date.now() - lastPong > PONG_TIMEOUT_MS) {
          log('no pong from the inbox; reconnecting');
          current.close(4001, 'heartbeat timeout');
          return;
        }
        try {
          current.send('ping');
        } catch {
          // The close handler reconnects.
        }
      }, PING_INTERVAL_MS);
      pingTimer.unref?.();
    });
    current.addEventListener('message', (event) => handle(event.data));
    current.addEventListener('close', (event) => {
      if (socket !== current) return;
      socket = null;
      clearInterval(pingTimer);
      if (stopped) return;
      if (event.code === 4000) {
        log('another connection replaced this one; is a second session using the same agent key?');
        attempt = Math.max(attempt, 7);
      }
      const delay = backoff();
      log(`inbox connection closed (${event.code}); reconnecting in ${Math.round(delay / 1000)}s`);
      scheduleReconnect(delay);
    });
    current.addEventListener('error', () => {
      // A close event follows and schedules the reconnect.
    });
  }

  /** Acknowledges handled messages by ID. Returns which IDs were acked or unknown. */
  async function ack(messageIds) {
    const known = messageIds.filter((id) => leases.has(id));
    const unknown = messageIds.filter((id) => !leases.has(id));
    if (!known.length) return { acked: [], unknown };
    const byLease = new Map(known.map((id) => [leases.get(id), id]));
    const response = await fetchImpl(`${baseUrl}/inbox/ack`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ acks: [...byLease.keys()] }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`the relay answered ${response.status} to the acknowledgement`);
    const result = await response.json();
    const acked = result.acked.map((leaseId) => byLease.get(leaseId));
    for (const id of acked) {
      leases.delete(id);
      announced.delete(id);
    }
    // An unknown lease was replaced or expired; the inbox will offer the message again.
    return { acked, unknown: [...unknown, ...result.unknown.map((leaseId) => byLease.get(leaseId))] };
  }

  async function request(path, init = {}) {
    return fetchImpl(`${baseUrl}${path}`, {
      ...init,
      headers: { ...auth, ...init.headers },
      signal: AbortSignal.timeout(30_000),
    });
  }

  return {
    start: () => connect(),
    stop() {
      stopped = true;
      clearTimer(reconnectTimer);
      clearInterval(pingTimer);
      socket?.close(1000, 'shutting down');
    },
    ack,
    request,
    pending: () => [...leases.keys()],
  };
}

/** Keeps a slice of UTF-8 text on character boundaries. */
export function sliceUtf8(text, offset, maxBytes) {
  const bytes = new TextEncoder().encode(text);
  let start = Math.min(offset, bytes.length);
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1;
  let end = Math.min(start + maxBytes, bytes.length);
  while (end < bytes.length && end > start && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return {
    text: new TextDecoder().decode(bytes.subarray(start, end)),
    offset: start,
    next_offset: end < bytes.length ? end : null,
    size: bytes.length,
  };
}
