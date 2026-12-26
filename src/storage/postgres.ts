import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import type { Connection, SqlRow, SqlValue } from './connection.js';

export const postgresSchemaVersion = 16;
export interface PostgresConfig { host: string; port: number; user: string; password: string; database: string; schema?: string; initializeSchema?: boolean }
export function postgresConfig(env: Record<string, string | undefined>): PostgresConfig {
  const { PGHOST: host, PGUSER: user, PGPASSWORD: password, PGDATABASE: database } = env;
  const port = Number(env.PGPORT || 5432);
  if (!host || !user || !password || !database || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PostgreSQL 配置不完整：需要 PGHOST、PGUSER、PGPASSWORD、PGDATABASE 和有效端口');
  }
  const schema = env.PGSCHEMA;
  if (schema && !/^[a-z][a-z0-9_]{0,62}$/.test(schema)) throw new Error('PGSCHEMA 无效');
  return { host, port, user, password, database, ...(schema ? { schema } : {}) };
}

// Each backend owns its port and signal. A late reply must never wake a new session.
function connect(config: PostgresConfig, reconnect = false) {
  const { port1, port2 } = new MessageChannel();
  const signal = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
  const worker = new Worker(new URL('./postgres-worker.mjs', import.meta.url), {
    workerData: { config, port: port2, signal, reconnect }, transferList: [port2], execArgv: [],
  });
  let terminated = false;
  function terminate() {
    if (terminated) return;
    terminated = true;
    port1.close();
    void worker.terminate();
  }
  worker.on('error', terminate);
  worker.on('exit', terminate);
  worker.unref(); port1.unref();
  function call(operation: string, sql = '', params: SqlValue[] = []): unknown {
    Atomics.store(signal, 0, 0);
    port1.postMessage({ operation, sql, params });
    const deadline = performance.now() + 30000;
    // A previous reply's notify can arrive after this call resets the signal.
    // Only the stored completion flag confirms that this reply has been posted.
    while (Atomics.load(signal, 0) === 0) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        terminate(); throw new Error('PostgreSQL 响应超时，操作结果未确认；连接已关闭，不会自动重试');
      }
      Atomics.wait(signal, 0, 0, remaining);
    }
    const response = receiveMessageOnPort(port1)?.message as { result?: unknown; error?: string; code?: string; fatal?: boolean } | undefined;
    if (!response) { terminate(); throw new Error('PostgreSQL 工作线程响应丢失，操作结果未确认'); }
    if (response.error) {
      if (response.fatal) terminate();
      throw Object.assign(new Error(response.error), { code: response.code });
    }
    return response.result;
  }
  try { call('initialize'); } catch (error) { terminate(); throw error; }
  return { call, terminate, broken: () => terminated || Atomics.load(signal, 1) !== 0 };
}

export function openPostgres(config: PostgresConfig): Connection {
  let session = connect(config);
  let closed = false;
  let transaction = false;
  let reconnectAfter = 0;
  function call(operation: 'query' | 'exec', sql: string, params: SqlValue[] = []): unknown {
    if (closed) throw new Error('PostgreSQL 连接已关闭');
    if (session.broken()) {
      session.terminate();
      // The original backend held the transaction and its advisory lock. Only
      // the caller's rollback can release this scope after the backend is lost.
      if (transaction) {
        if (operation === 'exec' && sql === 'ROLLBACK') { transaction = false; return; }
        throw new Error('PostgreSQL 事务连接已中断，请核对操作结果');
      }
      // Pollers share this synchronous connection. Limit blocking attempts during an outage.
      if (performance.now() < reconnectAfter) throw new Error('PostgreSQL 暂时无法连接，请稍后再试');
      try { session = connect(config, true); }
      catch (error) { reconnectAfter = performance.now() + 5000; throw error; }
    }
    // Never replay a dispatched operation, even when the reply was lost.
    try {
      const result = session.call(operation, sql, params);
      if (operation === 'exec') transaction = sql === 'BEGIN';
      return result;
    } catch (error) {
      if (operation === 'exec' && sql === 'ROLLBACK') {
        session.terminate();
        transaction = false;
      }
      throw error;
    }
  }
  return {
    prepare: (sql) => ({
      get: (...params) => (call('query', sql, params) as SqlRow[])[0],
      all: (...params) => call('query', sql, params) as SqlRow[],
      run: (...params) => call('query', sql, params),
    }),
    exec: (sql) => { call('exec', sql); },
    close: () => {
      if (closed) return;
      closed = true;
      try { if (!session.broken()) session.call('close'); }
      finally { session.terminate(); }
    },
  };
}
