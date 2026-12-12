-- An execution freezes one manifest. New encodings may be negotiated before
-- sealing, but must never create a second version for an existing execution.
ALTER TABLE context_transfer_manifests
  DROP CONSTRAINT context_transfer_manifests_schema_version_check,
  DROP CONSTRAINT context_transfer_manifests_pkey,
  ADD CONSTRAINT context_transfer_manifests_schema_version_check CHECK (schema_version IN (3, 4)),
  ADD CONSTRAINT context_transfer_manifests_pkey PRIMARY KEY (tenant_id, execution_id);
