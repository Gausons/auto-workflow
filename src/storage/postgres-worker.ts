import { workerData, type MessagePort } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { postgresSchemaVersion as schemaVersion, type PostgresConfig } from './postgres.js';
import type { SqlValue, SqlRow } from './connection.js';

const { config, port, signal, reconnect } = workerData as { config: PostgresConfig; port: MessagePort; signal: Int32Array; reconnect: boolean };
let client: pg.Client | undefined;
let transaction = false;
let broken = false;
// Only SQL authored by the application enters this adapter. Preserve literals while
// converting positional parameters and quoting camelCase result aliases.
export function postgresSql(sql: string) {
  let index = 0;
  return sql.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|\?|\bAS\s+([a-zA-Z_][a-zA-Z_0-9]*)/gi, (match, alias: string | undefined) => {
    if (match === '?') return `$${++index}`;
    return alias && alias.toUpperCase() !== 'MATERIALIZED' ? `AS "${alias}"` : match;
  });
}
function number(value: string) {
  const result = Number(value);
  if (!Number.isSafeInteger(result)) throw new Error('INTEGER_OUT_OF_RANGE');
  return result;
}
async function initialize() {
  client = new pg.Client({ ...config, connectionTimeoutMillis: 10000, statement_timeout: 20000,
    types: { getTypeParser: (oid, format) => oid === 20 ? number : pg.types.getTypeParser(oid, format) } });
  // Expose idle disconnects before the next synchronous request is dispatched.
  client.on('error', () => { broken = true; Atomics.store(signal, 1, 1); });
  await client.connect();
  await client.query("SET lock_timeout = '10s'");
  const extension = await client.query("SELECT 1 FROM pg_extension WHERE extname = 'vector'");
  if (!extension.rowCount) throw new Error('PGVECTOR_NOT_INSTALLED');
  if (config.initializeSchema === false) return;
  const schema = config.schema || 'public';
  if (config.schema) await client.query(`SET search_path TO "${config.schema}", public`);
  const versionSql = `SELECT MAX(version) AS version FROM "${schema}".schema_migrations`;
  if (reconnect) {
    // Migrations belong to startup. Never initialize a missing or incompatible
    // schema behind an already running application.
    const versions = await client.query(versionSql);
    if (Number(versions.rows[0].version) !== schemaVersion) throw new Error('SCHEMA_VERSION_UNSUPPORTED');
    return;
  }
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(710042, 1)');
    await client.query(`CREATE TABLE IF NOT EXISTS "${schema}".schema_migrations (version INT PRIMARY KEY)`);
    const versions = await client.query(versionSql);
    const version = Number(versions.rows[0].version || 0);
    if (version > schemaVersion) throw new Error('SCHEMA_VERSION_UNSUPPORTED');
    if (!version) {
      await client.query(readFileSync(new URL('../../migrations/postgres/001_initial.sql', import.meta.url), 'utf8').replaceAll('CREATE TABLE IF NOT EXISTS ', `CREATE TABLE IF NOT EXISTS "${schema}".`));
      await client.query(`INSERT INTO "${schema}".schema_migrations VALUES (1)`);
    }
    if (version < 2) {
      await client.query(readFileSync(new URL('../../migrations/postgres/002_remove_import_receipts.sql', import.meta.url), 'utf8'));
      await client.query(`INSERT INTO "${schema}".schema_migrations VALUES (2)`);
    }
    if (version < 3) {
      await client.query(readFileSync(new URL('../../migrations/postgres/003_remote_session_history.sql', import.meta.url), 'utf8'));
      await client.query(`INSERT INTO "${schema}".schema_migrations VALUES (3)`);
    }
    if (version < 4) {
      await client.query(readFileSync(new URL('../../migrations/postgres/004_remote_session_images.sql', import.meta.url), 'utf8'));
      await client.query(`INSERT INTO "${schema}".schema_migrations VALUES (4)`);
    }
    if (version < 5) {
      await client.query(readFileSync(new URL('../../migrations/postgres/005_task_center_changes.sql', import.meta.url), 'utf8'));
      await client.query(`INSERT INTO "${schema}".schema_migrations VALUES (5)`);
    }
    if (version < 6) {
      await client.query(readFileSync(new URL('../../migrations/postgres/006_history_uploads.sql', import.meta.url), 'utf8'));
      await client.query(`INSERT INTO "${schema}".schema_migrations VALUES (6)`);
    }
    if (version < 7) {
      await client.query(readFileSync(new URL('../../migrations/postgres/007_search_vectors.sql', import.meta.url), 'utf8'));
      await client.query(`INSERT INTO "${schema}".schema_migrations VALUES (7)`);
    }
    if (version < 8) {
      await client.query(readFileSync(new URL('../../migrations/postgres/008_device_deployment_tokens.sql', import.meta.url), 'utf8'));
      await client.query(`INSERT INTO "${schema}".schema_migrations VALUES (8)`);
    }
    if (version < 9) {
      await client.query(readFileSync(new URL('../../migrations/postgres/009_team_workspaces.sql', import.meta.url), 'utf8'));
      await client.query(`INSERT INTO "${schema}".schema_migrations VALUES (9)`);
    }
    if (version < 10) {
      await client.query(readFileSync(new URL('../../migrations/postgres/010_renewable_device_sessions.sql', import.meta.url), 'utf8'));
      await client.query(`INSERT INTO "${schema}".schema_migrations VALUES (10)`);
    }
    if (version < 11) {
      await client.query(readFileSync(new URL('../../migrations/postgres/011_workspace_device_shares.sql', import.meta.url), 'utf8'));
      await client.query(`INSERT INTO "${schema}".schema_migrations VALUES (11)`);
    }
    if (version < 12) {
      await client.query(readFileSync(new URL('../../migrations/postgres/012_remote_git_reads.sql', import.meta.url), 'utf8'));
      await client.query(`INSERT INTO "${schema}".schema_migrations VALUES (12)`);
    }
    if (version < 13) {
      await client.query(readFileSync(new URL('../../migrations/postgres/013_context_manifest_versions.sql', import.meta.url), 'utf8'));
      await client.query(`INSERT INTO "${schema}".schema_migrations VALUES (13)`);
    }
    if (version < 14) {
      await client.query(readFileSync(new URL('../../migrations/postgres/014_git_read_refs_only.sql', import.meta.url), 'utf8'));
      await client.query(`INSERT INTO "${schema}".schema_migrations VALUES (14)`);
    }
    if (version < 15) {
      await client.query(readFileSync(new URL('../../migrations/postgres/015_issue_state_revision.sql', import.meta.url), 'utf8'));
      await client.query(`INSERT INTO "${schema}".schema_migrations VALUES (15)`);
    }
    if (version < 16) {
      await client.query(readFileSync(new URL('../../migrations/postgres/016_task_center_history.sql', import.meta.url), 'utf8'));
      await client.query(`INSERT INTO "${schema}".schema_migrations VALUES (16)`);
    }
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
}
async function begin() {
  await client!.query('BEGIN');
  try { await client!.query('SELECT pg_advisory_xact_lock(710042, 2)'); }
  catch (error) { await client!.query('ROLLBACK'); throw error; }
  transaction = true;
}
async function execute(operation: string, sql: string, params: SqlValue[]) {
  if (operation === 'initialize') { await initialize(); return null; }
  if (!client || broken) throw new Error('CONNECTION_UNAVAILABLE');
  if (operation === 'close') { await client.end(); return null; }
  if (operation === 'exec') {
    if (sql === 'BEGIN') { await begin(); return null; }
    if (sql === 'COMMIT' || sql === 'ROLLBACK') { await client.query(sql); transaction = false; return null; }
    throw new Error('UNSUPPORTED_EXEC');
  }
  const autoWrite = !transaction && /^(INSERT|UPDATE|DELETE)\b/i.test(sql.trim());
  if (autoWrite) await begin();
  try {
    const result = await client.query(postgresSql(sql), params.map((value) => value instanceof Uint8Array ? Buffer.from(value) : value));
    if (autoWrite) { await client.query('COMMIT'); transaction = false; }
    return (result.rows as Record<string, unknown>[]).map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === 'boolean' ? Number(value) : value])) as SqlRow);
  } catch (error) {
    if (autoWrite) { await client.query('ROLLBACK'); transaction = false; }
    throw error;
  }
}
port.on('message', async ({ operation, sql, params }: { operation: string; sql: string; params: SqlValue[] }) => {
  try { port.postMessage({ result: await execute(operation, sql, params) }); }
  catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'DATABASE_OPERATION_FAILED';
    const fatal = broken || operation === 'initialize' || operation === 'exec' && sql === 'COMMIT' || !/^[0-9A-Z]{5}$/.test(code) || /^(08|57)/.test(code);
    if (fatal) { broken = true; void client?.end(); }
    port.postMessage({ error: `PostgreSQL 操作失败（${code}）${fatal ? '，连接已关闭，请核对操作结果' : ''}`, code, fatal });
  } finally { Atomics.store(signal, 0, 1); Atomics.notify(signal, 0); }
});
