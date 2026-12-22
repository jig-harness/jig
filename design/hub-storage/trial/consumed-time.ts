import assert from "node:assert/strict";
import { docker } from "./isolation.ts";

export async function checkConsumedTime(
  query: (sql: string) => Promise<string>,
  container?: string,
): Promise<void> {
  await query(`
    INSERT INTO work_order (p, work_id, target, evidence_rev, evaluation, remaining, eligibility)
      VALUES ('work', 'trial-order', 'trial-target', 0, 0, 1, 'eligible');
    INSERT INTO attempt (p, work_id, attempt_no, host_id, boot, generation, lease_id, expires_ms, granted_ms)
      VALUES ('work', 'trial-order', 1, 'trial-host', 'trial-boot', 1, 'trial-lease', 100, 0);
    INSERT INTO effect (p, reservation, work_id, attempt_no, effect_kind, target_body, digest, expires_ms, status, evidence)
      VALUES ('work', 'trial-effect', 'trial-order', 1, 'forge.write', '{}', 'digest', 100, 'reserved', '{}');
    UPDATE effect SET consumed_ms = 10, invocation = '00000000000000000000000000000000', status = 'possibly-sent'
      WHERE p = 'work' AND reservation = 'trial-effect';
  `);
  const update =
    "UPDATE effect SET consumed_ms = 11 WHERE p = 'work' AND reservation = 'trial-effect'";
  const immutable = /effect consumed time is immutable/;
  if (container === undefined) {
    await assert.rejects(query(update), immutable);
  } else {
    assert.throws(
      () =>
        docker(
          "exec",
          container,
          "psql",
          "-Xq",
          "-v",
          "ON_ERROR_STOP=1",
          "-U",
          "postgres",
          "-c",
          update,
        ),
      immutable,
    );
  }
  assert.equal(
    await query(
      "SELECT consumed_ms FROM effect WHERE p = 'work' AND reservation = 'trial-effect'",
    ),
    "10",
  );
  console.log(
    "effect consumption timestamp can be set once and stays immutable",
  );
}

/** PostgreSQL runs the shared authority DDL with a native form of its SQLite trigger. */
export function postgresAuthority(authority: string): string {
  const sqliteTrigger =
    /^CREATE TRIGGER effect_consumed_ms_stable\n[\s\S]*?^END;$/m;
  assert.match(
    authority,
    sqliteTrigger,
    "expected the SQLite consumed-time trigger",
  );
  return authority.replace(
    sqliteTrigger,
    () => `
CREATE FUNCTION reject_effect_consumed_ms_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'effect consumed time is immutable';
END;
$$;
CREATE TRIGGER effect_consumed_ms_stable
BEFORE UPDATE OF consumed_ms ON effect
FOR EACH ROW
WHEN (OLD.consumed_ms IS NOT NULL AND NEW.consumed_ms IS DISTINCT FROM OLD.consumed_ms)
EXECUTE FUNCTION reject_effect_consumed_ms_change();`,
  );
}
