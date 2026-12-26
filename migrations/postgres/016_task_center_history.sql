-- Existing inline entries are split on the tenant's next successful write.
-- Keep JSON as text to preserve escapes unsupported by PostgreSQL jsonb.
CREATE TABLE IF NOT EXISTS task_center_history_sessions (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  metadata TEXT NOT NULL,
  excerpt TEXT,
  PRIMARY KEY (tenant_id, session_id)
);
