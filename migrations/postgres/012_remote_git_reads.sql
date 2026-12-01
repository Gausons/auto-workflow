CREATE TABLE IF NOT EXISTS remote_git_reads (
  tenant_id VARCHAR(63) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  cwd TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed', 'unknown')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  result TEXT,
  message_json TEXT,
  read_scope TEXT,
  read_sequence BIGINT,
  PRIMARY KEY (tenant_id, request_id)
);
CREATE INDEX IF NOT EXISTS remote_git_reads_device ON remote_git_reads (tenant_id, device_id, created_at)
  WHERE status IN ('pending', 'running');
CREATE INDEX IF NOT EXISTS remote_git_reads_scope ON remote_git_reads
  (tenant_id, device_id, project_id, requested_by, read_scope, read_sequence DESC) WHERE read_scope IS NOT NULL;
CREATE INDEX IF NOT EXISTS remote_git_reads_expiry ON remote_git_reads (tenant_id, updated_at);
