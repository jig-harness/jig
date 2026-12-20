-- Apply after anchor.sql and payload.sql in the dedicated recovery database.
BEGIN;

ALTER TABLE public.recovery_entry
  ADD FOREIGN KEY (instance_id, payload_digest) REFERENCES public.recovery_payload;

CREATE FUNCTION public.recovery_write_ready() RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT NOT pg_is_in_recovery()
    AND current_setting('fsync') = 'on'
    AND btrim(current_setting('synchronous_standby_names')) <> ''
    AND current_setting('synchronous_commit') IN ('on', 'remote_apply')
    AND current_setting('statement_timeout') = '0'
$$;

CREATE FUNCTION public.recovery_store_payload(
  for_instance text, fence_token bigint, epoch bigint, claimed_digest text, body bytea
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  active public.coordinator%ROWTYPE;
  stored bytea;
BEGIN
  IF NOT public.recovery_write_ready() THEN RETURN 'unavailable'; END IF;
  IF claimed_digest IS DISTINCT FROM 'sha256:' || encode(sha256(body), 'hex') OR body IS NULL THEN
    RETURN 'payload-digest-mismatch';
  END IF;
  SELECT * INTO active FROM public.coordinator WHERE instance_id = for_instance FOR UPDATE;
  IF NOT FOUND THEN RETURN 'unknown-head'; END IF;
  IF active.coordinator_fence_token IS DISTINCT FROM fence_token OR active.recovery_epoch IS DISTINCT FROM epoch THEN
    RETURN 'stale-fence';
  END IF;
  INSERT INTO public.recovery_payload (instance_id, digest, bytes)
    VALUES (for_instance, claimed_digest, body) ON CONFLICT DO NOTHING;
  SELECT bytes INTO stored FROM public.recovery_payload WHERE instance_id = for_instance AND digest = claimed_digest;
  IF stored IS DISTINCT FROM body THEN RETURN 'payload-digest-mismatch'; END IF;
  RETURN 'ok';
END
$$;

CREATE FUNCTION public.recovery_append(
  for_instance text, partition_key text, fence_token bigint, epoch bigint,
  prior_seq bigint, prior_digest text, record_version integer, operation_id text,
  retry text, body_digest text, transition text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  active public.coordinator%ROWTYPE;
  head public.anchor_head%ROWTYPE;
  prior public.recovery_entry%ROWTYPE;
  stored bytea;
  prior_payload text;
  next_seq bigint;
  next_digest text;
BEGIN
  IF NOT public.recovery_write_ready() THEN RETURN 'unavailable'; END IF;
  IF record_version IS DISTINCT FROM 1 THEN RETURN 'unsupported-version'; END IF;
  IF prior_seq IS NULL OR prior_seq < 0 OR prior_seq >= 9007199254740991
      OR coalesce(operation_id, '') = '' OR coalesce(transition, '') = '' OR retry = '' THEN
    RETURN 'invalid-input';
  END IF;

  SELECT * INTO active FROM public.coordinator WHERE instance_id = for_instance FOR UPDATE;
  IF NOT FOUND THEN RETURN 'unknown-head'; END IF;
  IF active.coordinator_fence_token IS DISTINCT FROM fence_token OR active.recovery_epoch IS DISTINCT FROM epoch THEN
    RETURN 'stale-fence';
  END IF;
  SELECT * INTO head FROM public.anchor_head WHERE instance_id = for_instance AND p = partition_key FOR UPDATE;
  IF NOT FOUND THEN RETURN 'unknown-head'; END IF;
  IF head.seq IS DISTINCT FROM prior_seq OR head.digest IS DISTINCT FROM prior_digest THEN
    RETURN 'checkpoint-mismatch';
  END IF;
  -- Nothing is appended over a lost or changed entry, so a Hub that serves
  -- pauses at its next decision.
  IF prior_seq > 0 THEN
    SELECT * INTO prior FROM public.recovery_entry
      WHERE instance_id = for_instance AND p = partition_key AND seq = prior_seq;
    IF NOT FOUND OR prior.entry_digest IS DISTINCT FROM prior_digest THEN RETURN 'history-gap'; END IF;
    SELECT 'sha256:' || encode(sha256(convert_to(
      string_agg(octet_length(convert_to(field, 'UTF8'))::text || ':' || field, '' ORDER BY ordinal),
      'UTF8'
    )), 'hex') INTO next_digest
    FROM unnest(ARRAY[
      'jig-recovery-entry-v1', for_instance, partition_key, prior.coordinator_fence_token::text,
      prior.seq::text, prior.prev_seq::text, prior.prev_digest, prior.version::text,
      prior.op_id, coalesce('s' || prior.retry_key, 'n'), prior.payload_digest, prior.decided_transition
    ]) WITH ORDINALITY AS fields(field, ordinal);
    IF next_digest IS DISTINCT FROM prior.entry_digest THEN RETURN 'history-gap'; END IF;
    prior_payload := prior.payload_digest;
    SELECT bytes INTO stored FROM public.recovery_payload WHERE instance_id = for_instance AND digest = prior_payload;
    IF NOT FOUND THEN RETURN 'payload-missing'; END IF;
    IF prior_payload IS DISTINCT FROM 'sha256:' || encode(sha256(stored), 'hex') THEN
      RETURN 'payload-digest-mismatch';
    END IF;
  END IF;

  SELECT bytes INTO stored FROM public.recovery_payload WHERE instance_id = for_instance AND digest = body_digest;
  IF NOT FOUND THEN RETURN 'payload-missing'; END IF;
  IF body_digest IS DISTINCT FROM 'sha256:' || encode(sha256(stored), 'hex') THEN
    RETURN 'payload-digest-mismatch';
  END IF;
  IF EXISTS (SELECT 1 FROM public.recovery_entry WHERE instance_id = for_instance AND p = partition_key AND op_id = operation_id) THEN
    RETURN 'duplicate-operation';
  END IF;

  next_seq := prior_seq + 1;
  SELECT 'sha256:' || encode(sha256(convert_to(
    string_agg(octet_length(convert_to(field, 'UTF8'))::text || ':' || field, '' ORDER BY ordinal),
    'UTF8'
  )), 'hex') INTO next_digest
  FROM unnest(ARRAY[
    'jig-recovery-entry-v1', for_instance, partition_key, fence_token::text,
    next_seq::text, prior_seq::text, prior_digest, record_version::text,
    operation_id, coalesce('s' || retry, 'n'), body_digest, transition
  ]) WITH ORDINALITY AS fields(field, ordinal);
  INSERT INTO public.recovery_entry (
    instance_id, p, seq, coordinator_fence_token, prev_seq, prev_digest,
    entry_digest, version, op_id, retry_key, payload_digest, decided_transition
  ) VALUES (
    for_instance, partition_key, next_seq, fence_token, prior_seq, prior_digest,
    next_digest, record_version, operation_id, retry, body_digest, transition
  );
  UPDATE public.anchor_head SET seq = next_seq, digest = next_digest
    WHERE instance_id = for_instance AND p = partition_key;
  RETURN next_digest;
END
$$;

-- A signing boundary holds the same coordinator row until it has produced its
-- frame. A fence advance must wait for that boundary to finish.
CREATE FUNCTION public.recovery_hold_fence(
  for_instance text, fence_token bigint, epoch bigint
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  active public.coordinator%ROWTYPE;
BEGIN
  IF pg_is_in_recovery() THEN RETURN 'unavailable'; END IF;
  SELECT * INTO active FROM public.coordinator WHERE instance_id = for_instance FOR SHARE;
  IF NOT FOUND THEN RETURN 'unknown-head'; END IF;
  IF active.coordinator_fence_token IS DISTINCT FROM fence_token OR active.recovery_epoch IS DISTINCT FROM epoch THEN
    RETURN 'stale-fence';
  END IF;
  RETURN 'ok';
END
$$;

CREATE FUNCTION public.recovery_store_evidence(
  for_instance text, fence_token bigint, epoch bigint, object_key text,
  at_revision bigint, claimed_digest text, body bytea
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  active public.coordinator%ROWTYPE;
  stored public.recovery_evidence%ROWTYPE;
BEGIN
  IF NOT public.recovery_write_ready() THEN RETURN 'unavailable'; END IF;
  IF coalesce(object_key, '') = '' OR at_revision IS NULL OR at_revision NOT BETWEEN 1 AND 9007199254740991 THEN
    RETURN 'invalid-input';
  END IF;
  IF claimed_digest IS DISTINCT FROM 'sha256:' || encode(sha256(body), 'hex') OR body IS NULL THEN
    RETURN 'payload-digest-mismatch';
  END IF;
  SELECT * INTO active FROM public.coordinator WHERE instance_id = for_instance FOR UPDATE;
  IF NOT FOUND THEN RETURN 'unknown-head'; END IF;
  IF active.coordinator_fence_token IS DISTINCT FROM fence_token OR active.recovery_epoch IS DISTINCT FROM epoch THEN
    RETURN 'stale-fence';
  END IF;
  IF EXISTS (SELECT 1 FROM public.purge_marker WHERE instance_id = for_instance AND object_id = object_key
      AND through_rev >= at_revision) THEN
    RETURN 'evidence-purged';
  END IF;
  INSERT INTO public.recovery_evidence VALUES (for_instance, object_key, at_revision, claimed_digest, body)
    ON CONFLICT DO NOTHING;
  SELECT * INTO stored FROM public.recovery_evidence
    WHERE instance_id = for_instance AND object_id = object_key AND revision = at_revision;
  IF stored.digest IS DISTINCT FROM claimed_digest OR stored.bytes IS DISTINCT FROM body THEN
    RETURN 'payload-digest-mismatch';
  END IF;
  RETURN 'ok';
END
$$;

CREATE FUNCTION public.recovery_purge_evidence(
  for_instance text, fence_token bigint, epoch bigint, object_key text, through_revision bigint
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  active public.coordinator%ROWTYPE;
BEGIN
  IF NOT public.recovery_write_ready() THEN RETURN 'unavailable'; END IF;
  IF coalesce(object_key, '') = '' OR through_revision IS NULL OR through_revision NOT BETWEEN 1 AND 9007199254740991 THEN
    RETURN 'invalid-input';
  END IF;
  SELECT * INTO active FROM public.coordinator WHERE instance_id = for_instance FOR UPDATE;
  IF NOT FOUND THEN RETURN 'unknown-head'; END IF;
  IF active.coordinator_fence_token IS DISTINCT FROM fence_token OR active.recovery_epoch IS DISTINCT FROM epoch THEN
    RETURN 'stale-fence';
  END IF;
  INSERT INTO public.purge_marker VALUES (
    for_instance, object_key, through_revision, floor(extract(epoch from clock_timestamp()) * 1000)::bigint
  )
    ON CONFLICT (instance_id, object_id) DO UPDATE SET through_rev=greatest(purge_marker.through_rev, excluded.through_rev);
  DELETE FROM public.recovery_evidence
    WHERE instance_id = for_instance AND object_id = object_key AND revision <= through_revision;
  RETURN 'ok';
END
$$;

-- The writer role creates heads only through this routine. The partitions that
-- exist from provisioning belong to the database owner.
CREATE FUNCTION public.recovery_add_partition(
  for_instance text, fence_token bigint, epoch bigint, partition_key text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  active public.coordinator%ROWTYPE;
BEGIN
  IF NOT public.recovery_write_ready() THEN RETURN 'unavailable'; END IF;
  IF partition_key IS NULL OR partition_key !~ '^(host|repo|tracker):.' THEN
    RETURN 'invalid-input';
  END IF;
  SELECT * INTO active FROM public.coordinator WHERE instance_id = for_instance FOR UPDATE;
  IF NOT FOUND THEN RETURN 'unknown-head'; END IF;
  IF active.coordinator_fence_token IS DISTINCT FROM fence_token OR active.recovery_epoch IS DISTINCT FROM epoch THEN
    RETURN 'stale-fence';
  END IF;
  INSERT INTO public.anchor_head (instance_id, p, seq, digest)
    VALUES (for_instance, partition_key, 0, 'sha256:' || encode(sha256(''::bytea), 'hex'))
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN 'duplicate-operation'; END IF;
  RETURN 'ok';
END
$$;

-- The writer role records that its run serves, or the commits it stopped with.
CREATE FUNCTION public.recovery_record_run(
  for_instance text, fence_token bigint, epoch bigint, commits_at_stop bigint
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  active public.coordinator%ROWTYPE;
BEGIN
  IF NOT public.recovery_write_ready() THEN RETURN 'unavailable'; END IF;
  IF commits_at_stop NOT BETWEEN 0 AND 9007199254740991 THEN RETURN 'invalid-input'; END IF;
  SELECT * INTO active FROM public.coordinator WHERE instance_id = for_instance FOR UPDATE;
  IF NOT FOUND THEN RETURN 'unknown-head'; END IF;
  IF active.coordinator_fence_token IS DISTINCT FROM fence_token OR active.recovery_epoch IS DISTINCT FROM epoch THEN
    RETURN 'stale-fence';
  END IF;
  INSERT INTO public.recovery_run VALUES (for_instance, fence_token, commits_at_stop)
    ON CONFLICT (instance_id) DO UPDATE
    SET coordinator_fence_token = excluded.coordinator_fence_token, stopped_commits = excluded.stopped_commits;
  RETURN 'ok';
END
$$;

-- A restore names the authority generation it moves to. Null reconciles.
CREATE FUNCTION public.recovery_advance_fence(
  for_instance text, fence_token bigint, epoch bigint, restored_generation bigint
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  active public.coordinator%ROWTYPE;
  restoring boolean := restored_generation IS NOT NULL;
BEGIN
  IF NOT public.recovery_write_ready() THEN RETURN 'unavailable'; END IF;
  IF fence_token >= 9007199254740991 OR (restoring AND (
      epoch >= 9007199254740991 OR restored_generation NOT BETWEEN 2 AND 9007199254740991)) THEN
    RETURN 'invalid-input';
  END IF;
  SELECT * INTO active FROM public.coordinator WHERE instance_id = for_instance FOR UPDATE;
  IF NOT FOUND THEN RETURN 'unknown-head'; END IF;
  IF active.coordinator_fence_token IS DISTINCT FROM fence_token OR active.recovery_epoch IS DISTINCT FROM epoch THEN
    RETURN 'stale-fence';
  END IF;
  IF EXISTS (SELECT 1 FROM public.authority_advance WHERE instance_id = for_instance
      AND authority_generation >= restored_generation) THEN
    RETURN 'invalid-input';
  END IF;
  UPDATE public.coordinator
    SET coordinator_fence_token = fence_token + 1, recovery_epoch = epoch + restoring::integer
    WHERE instance_id = for_instance;
  IF restoring THEN
    INSERT INTO public.authority_advance
      VALUES (for_instance, restored_generation, fence_token + 1, epoch + 1);
  END IF;
  RETURN 'ok';
END
$$;

REVOKE ALL ON FUNCTION public.recovery_write_ready() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.recovery_store_payload(text, bigint, bigint, text, bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.recovery_append(text, text, bigint, bigint, bigint, text, integer, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.recovery_hold_fence(text, bigint, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.recovery_store_evidence(text, bigint, bigint, text, bigint, text, bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.recovery_purge_evidence(text, bigint, bigint, text, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.recovery_add_partition(text, bigint, bigint, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.recovery_record_run(text, bigint, bigint, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.recovery_advance_fence(text, bigint, bigint, bigint) FROM PUBLIC;

COMMIT;
