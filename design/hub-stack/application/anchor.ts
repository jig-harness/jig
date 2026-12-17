// Fixed fixtures only. Each psql call opens a fresh local socket.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { docker, isolatedPostgres } from "../../hub-storage/trial/isolation.ts";

const sql = (target: string, command: string) =>
  docker(
    "exec",
    target,
    "psql",
    "-XqAt",
    "-U",
    "postgres",
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    command,
  );

const schema = readFileSync(
  new URL("../../hub-storage/anchor.sql", import.meta.url),
  "utf8",
);
const init =
  "create table work(seq bigint, state text); insert into work values(0,'reserved')";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const first = hash("trial|work|1|1|0|root|1|op1|possibly-sent");
const append = (token: number, prev: number) => `
with fence as (
  select instance_id from coordinator
  where instance_id='trial' and coordinator_fence_token=${token} for update
), prior as (
  select h.* from anchor_head h join fence using(instance_id)
  where h.p='work' and seq=${prev} and digest='${prev === 0 ? "root" : first}' for update of h
), written as (
  insert into recovery_entry
  select instance_id,p,seq+1,${token},seq,digest,
    encode(sha256(convert_to(concat_ws('|',instance_id,p,seq+1,${token},seq,digest,1,
      'op${prev + 1}','possibly-sent'),'UTF8')),'hex'),
    1,'op${prev + 1}',null,'p','possibly-sent'
  from prior returning *
)
update anchor_head h set seq=w.seq,digest=w.entry_digest
from written w where h.instance_id=w.instance_id and h.p=w.p returning h.seq`;

await isolatedPostgres("trial", async (anchor) => {
  sql(
    anchor,
    `${schema}
    insert into coordinator values('trial',1,0);
    insert into anchor_head values('trial','work',0,'root')`,
  );
  await isolatedPostgres("trial", async (hub) => {
    sql(hub, init);
    sql(anchor, append(1, 0)); // Lose the answer. Destroy the hub before local apply.
  });
  await isolatedPostgres("trial", async (restored) => {
    sql(restored, init);
    assert.equal(
      sql(
        anchor,
        `update coordinator set coordinator_fence_token=coordinator_fence_token+1,
      recovery_epoch=recovery_epoch+1 where instance_id='trial' returning *`,
      ),
      "trial|2|1",
    );
    assert.equal(sql(anchor, append(1, 1)), "", "old writer with correct head");
    assert.equal(sql(anchor, append(2, 0)), "", "new writer with stale head");
    function recover() {
      const [digest, ...entry] = sql(
        anchor,
        `select h.digest,e.instance_id,e.p,e.seq,
        e.coordinator_fence_token,e.prev_seq,e.prev_digest,e.version,e.op_id,e.decided_transition
        from anchor_head h left join recovery_entry e on e.instance_id=h.instance_id
        and e.p=h.p and e.seq=h.seq and e.entry_digest=h.digest
        where h.instance_id='trial' and h.p='work'`,
      ).split("|");
      const [, , seq, , prev, , , , state] = entry;
      if (
        digest !== hash(entry.join("|")) ||
        entry.slice(0, 8).join("|") !== "trial|work|1|1|0|root|1|op1" ||
        (state !== "confirmed" && state !== "possibly-sent")
      )
        return "paused";
      return sql(
        restored,
        `update work set seq=${seq},state='${state}' where seq=${prev} returning state`,
      );
    }
    sql(anchor, "update recovery_entry set decided_transition='confirmed'");
    assert.equal(recover(), "paused");
    assert.equal(sql(restored, "select * from work"), "0|reserved");
    sql(anchor, "update recovery_entry set decided_transition='possibly-sent'");
    assert.equal(recover(), "possibly-sent");
    assert.equal(recover(), "");
    sql(anchor, "delete from recovery_entry");
    assert.equal(recover(), "paused");
  });
});
console.log(
  "Restored once across independent containers. Stale token, stale head, corrupt and missing evidence refused.",
);
