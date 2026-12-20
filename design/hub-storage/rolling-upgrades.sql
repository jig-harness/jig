-- Rolling upgrades, viewer exchange version bindings, package inventory,
-- rollout reservations, single-use switch permissions, planned handover
-- checkpoints, and rollout audit trail. Every table belongs to the directory
-- partition so every change is appended to the independent recovery log before
-- local commit and replayed on recovery or restore.

CREATE TABLE rollout_state (
  p TEXT NOT NULL CHECK (p='directory'),
  singleton INTEGER NOT NULL CHECK (singleton=1),
  rollout_generation INTEGER NOT NULL DEFAULT 0 CHECK (rollout_generation>=0),
  highest_sequence INTEGER NOT NULL DEFAULT 0 CHECK (highest_sequence>=0),
  active_transition_id TEXT,
  current_step TEXT,
  target_step TEXT,
  state TEXT NOT NULL DEFAULT 'idle' CHECK (state IN ('idle','active','paused','halted','outage-scheduled','blocked')),
  pause_reason TEXT,
  paused_by TEXT,
  paused_at_ms INTEGER CHECK (paused_at_ms IS NULL OR paused_at_ms>0),
  outage_json TEXT,
  failed_probe_json TEXT,
  owner TEXT,
  PRIMARY KEY (p, singleton)
) STRICT;

CREATE TABLE rollout_manifest (
  p TEXT NOT NULL CHECK (p='directory'),
  manifest_digest TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence>0),
  manifest_id TEXT NOT NULL,
  signed_json TEXT NOT NULL,
  recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms>0),
  recorded_by TEXT NOT NULL,
  PRIMARY KEY (p, manifest_digest)
) STRICT;

CREATE TABLE rollout_transition (
  p TEXT NOT NULL CHECK (p='directory'),
  transition_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence>0),
  kind TEXT NOT NULL CHECK (kind IN ('rolling','paused-incompatible')),
  source_manifest_digest TEXT NOT NULL,
  target_manifest_digest TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms>0),
  signed_json TEXT NOT NULL,
  recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms>0),
  recorded_by TEXT NOT NULL,
  PRIMARY KEY (p, transition_id)
) STRICT;

CREATE TABLE rollout_revocation (
  p TEXT NOT NULL CHECK (p='directory'),
  revocation_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence>0),
  effective_at_ms INTEGER NOT NULL CHECK (effective_at_ms>0),
  signed_json TEXT NOT NULL,
  recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms>0),
  recorded_by TEXT NOT NULL,
  PRIMARY KEY (p, revocation_id)
) STRICT;

CREATE TABLE rollout_approval (
  p TEXT NOT NULL CHECK (p='directory'),
  approval_id TEXT NOT NULL,
  transition_id TEXT NOT NULL,
  preauthorized INTEGER NOT NULL CHECK (preauthorized IN (0,1)),
  scopes_json TEXT NOT NULL,
  installations_json TEXT NOT NULL,
  max_unavailable INTEGER NOT NULL CHECK (max_unavailable>=0),
  window_start_ms INTEGER CHECK (window_start_ms IS NULL OR window_start_ms>0),
  window_end_ms INTEGER CHECK (window_end_ms IS NULL OR window_end_ms>0),
  announced_pause INTEGER NOT NULL DEFAULT 0 CHECK (announced_pause IN (0,1)),
  expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms>0),
  approved_by TEXT NOT NULL,
  approved_at_ms INTEGER NOT NULL CHECK (approved_at_ms>0),
  revoked_at_ms INTEGER CHECK (revoked_at_ms IS NULL OR revoked_at_ms>0),
  PRIMARY KEY (p, approval_id)
) STRICT;

CREATE TABLE rollout_reservation (
  p TEXT NOT NULL CHECK (p='directory'),
  reservation_id TEXT NOT NULL,
  rollout_generation INTEGER NOT NULL CHECK (rollout_generation>0),
  transition_id TEXT NOT NULL,
  from_step TEXT NOT NULL,
  to_step TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  permitted_states_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','settled','cancelled','fenced')),
  created_by TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms>0),
  expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms>0),
  settled_at_ms INTEGER CHECK (settled_at_ms IS NULL OR settled_at_ms>0),
  PRIMARY KEY (p, reservation_id)
) STRICT;

CREATE TABLE rollout_host_reservation (
  p TEXT NOT NULL CHECK (p='directory'),
  reservation_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  from_step TEXT NOT NULL,
  to_step TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved','permission-issued','switched','fenced','settled','aborted')),
  permission_id TEXT,
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms>0),
  PRIMARY KEY (p, reservation_id, host_id)
) STRICT;

CREATE TABLE rollout_switch_permission (
  p TEXT NOT NULL CHECK (p='directory'),
  permission_id TEXT NOT NULL,
  reservation_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  rollout_generation INTEGER NOT NULL CHECK (rollout_generation>0),
  transition_id TEXT NOT NULL,
  from_step TEXT NOT NULL,
  to_step TEXT NOT NULL,
  permission_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('issued','consumed','fenced','expired','aborted')),
  issued_at_ms INTEGER NOT NULL CHECK (issued_at_ms>0),
  expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms>0),
  settled_at_ms INTEGER CHECK (settled_at_ms IS NULL OR settled_at_ms>0),
  PRIMARY KEY (p, permission_id)
) STRICT;

CREATE TABLE rollout_inventory (
  p TEXT NOT NULL CHECK (p='directory'),
  installation_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('hub','dispatcher','integration','front','local-harness')),
  platform TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','draining','unreachable','fenced','revoked')),
  inventory_json TEXT NOT NULL,
  active_manifest_digest TEXT,
  staged_manifest_digest TEXT,
  current_step TEXT,
  rollout_generation INTEGER NOT NULL DEFAULT 0 CHECK (rollout_generation>=0),
  outstanding_jobs INTEGER NOT NULL DEFAULT 0 CHECK (outstanding_jobs>=0),
  draining_jobs INTEGER NOT NULL DEFAULT 0 CHECK (draining_jobs>=0),
  revocation_checked_at_ms INTEGER CHECK (revocation_checked_at_ms IS NULL OR revocation_checked_at_ms>0),
  last_contact_at_ms INTEGER NOT NULL CHECK (last_contact_at_ms>0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms>0),
  PRIMARY KEY (p, installation_id)
) STRICT;

CREATE TABLE rollout_handover (
  p TEXT NOT NULL CHECK (p='directory'),
  handover_id TEXT NOT NULL,
  source_manifest_digest TEXT NOT NULL,
  target_manifest_digest TEXT NOT NULL,
  transition_id TEXT,
  from_step TEXT,
  to_step TEXT,
  backup_digest TEXT,
  pending_count INTEGER NOT NULL CHECK (pending_count>=0),
  status TEXT NOT NULL CHECK (status IN ('prepared','completed','aborted')),
  prepared_by TEXT NOT NULL,
  prepared_at_ms INTEGER NOT NULL CHECK (prepared_at_ms>0),
  completed_at_ms INTEGER CHECK (completed_at_ms IS NULL OR completed_at_ms>0),
  PRIMARY KEY (p, handover_id)
) STRICT;

CREATE TABLE rollout_audit (
  p TEXT NOT NULL CHECK (p='directory'),
  audit_id TEXT NOT NULL,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  scope TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms>0),
  result TEXT NOT NULL,
  PRIMARY KEY (p, audit_id)
) STRICT;

CREATE TABLE viewer_exchange_policy (
  p TEXT NOT NULL CHECK (p='directory'),
  exchange_version INTEGER NOT NULL CHECK (exchange_version>0),
  status TEXT NOT NULL CHECK (status IN ('admitted','withdrawn')),
  successor_version INTEGER CHECK (successor_version IS NULL OR successor_version>0),
  updated_by TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms>0),
  PRIMARY KEY (p, exchange_version)
) STRICT;

CREATE TABLE viewer_session_binding (
  p TEXT NOT NULL CHECK (p='directory'),
  binding_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('browser','cli','mcp')),
  exchange_version INTEGER NOT NULL CHECK (exchange_version>0),
  operations_json TEXT NOT NULL,
  advisory_package_digest TEXT,
  grant_revision INTEGER NOT NULL CHECK (grant_revision>0),
  negotiated_at_ms INTEGER NOT NULL CHECK (negotiated_at_ms>0),
  invalidated_at_ms INTEGER CHECK (invalidated_at_ms IS NULL OR invalidated_at_ms>0),
  invalidation_reason TEXT,
  PRIMARY KEY (p, binding_id)
) STRICT;

CREATE INDEX rollout_audit_time ON rollout_audit (p, recorded_at_ms DESC, audit_id);
CREATE INDEX viewer_session_binding_principal ON viewer_session_binding (p, principal_id, audience, invalidated_at_ms);
CREATE INDEX viewer_session_binding_version ON viewer_session_binding (p, exchange_version, invalidated_at_ms);
CREATE INDEX rollout_host_reservation_host ON rollout_host_reservation (p, host_id, status);
