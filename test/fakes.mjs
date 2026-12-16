import { approvalFlow } from '../src/approval-flow.ts';

const settle = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** Workers KV, without eventual consistency. */
export function fakeKv() {
  const data = new Map();
  return {
    data,
    get: async (key, type) => {
      const value = data.get(key);
      if (value === undefined) return null;
      return type === 'json' ? JSON.parse(value) : value;
    },
    put: async (key, value) => { data.set(key, value); },
    delete: async (key) => { data.delete(key); },
  };
}

/**
 * A Workflows binding that runs the real approval flow in-process. Steps retry
 * immediately up to their retry limit; waitForEvent resolves on sendEvent and
 * rejects on instance.expire().
 */
export function fakeWorkflows(env) {
  const instances = new Map();

  function handle(id) {
    const instance = instances.get(id);
    return {
      id,
      status: async () => ({ status: instance.status, output: instance.output, error: instance.error }),
      sendEvent: async (event) => {
        instance.deliver?.(event);
        await settle();
      },
    };
  }

  return {
    instances,
    async create({ id, params }) {
      if (instances.has(id)) throw new Error('instance already exists');
      const instance = { status: 'queued', output: undefined, error: undefined, deliver: null, expire: null };
      const step = {
        async do(name, configOrCallback, maybeCallback) {
          const callback = typeof configOrCallback === 'function' ? configOrCallback : maybeCallback;
          const limit = typeof configOrCallback === 'function' ? 0 : configOrCallback.retries?.limit ?? 0;
          instance.status = 'running';
          for (let attempt = 0; ; attempt += 1) {
            try {
              return await callback();
            } catch (error) {
              if (attempt >= limit) throw error;
            }
          }
        },
        waitForEvent(name, { type }) {
          instance.status = 'waiting';
          return new Promise((resolve, reject) => {
            instance.deliver = (event) => {
              if (event.type !== type) return;
              instance.deliver = null;
              resolve({ payload: event.payload, type, timestamp: new Date() });
            };
            instance.expire = () => reject(new Error('timed out'));
          });
        },
      };
      approvalFlow(structuredClone(params), step, env).then(
        (output) => { instance.status = 'complete'; instance.output = output; },
        (error) => { instance.status = 'errored'; instance.error = { name: error.name, message: error.message }; },
      );
      instances.set(id, instance);
      await settle();
      return handle(id);
    },
    async get(id) {
      if (!instances.has(id)) throw new Error('instance.not_found: no such instance');
      return handle(id);
    },
    async expire(id) {
      instances.get(id).expire();
      await settle();
    },
  };
}

/** Collects audit rows written through observe(). */
export function fakeAudit() {
  const rows = [];
  return {
    rows,
    prepare: () => ({
      bind: (...values) => ({
        run: async () => {
          const [at, event, messageId, sender, recipient, type, risk, actor, detail] = values;
          rows.push({ at, event, messageId, sender, recipient, type, risk, actor, detail });
        },
      }),
    }),
  };
}

/** An R2 bucket with put, head, ranged get and delete. */
export function fakeR2() {
  const objects = new Map();
  const view = (key, entry, bytes) => ({
    key,
    size: entry.bytes.byteLength,
    httpEtag: `"${key}"`,
    customMetadata: entry.customMetadata,
    httpMetadata: entry.httpMetadata,
    body: new Response(bytes).body,
    arrayBuffer: async () => bytes.slice().buffer,
  });
  return {
    objects,
    put: async (key, value, options = {}) => {
      const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
      objects.set(key, { bytes, customMetadata: options.customMetadata ?? {}, httpMetadata: options.httpMetadata ?? {} });
    },
    head: async (key) => {
      const entry = objects.get(key);
      return entry ? { ...view(key, entry, entry.bytes), body: undefined } : null;
    },
    get: async (key, options = {}) => {
      const entry = objects.get(key);
      if (!entry) return null;
      const { offset = 0, length = entry.bytes.byteLength } = options.range ?? {};
      return view(key, entry, entry.bytes.subarray(offset, offset + length));
    },
    delete: async (key) => { objects.delete(key); },
  };
}
