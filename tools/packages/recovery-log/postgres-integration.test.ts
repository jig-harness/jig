import { expect, test } from "bun:test";
import { SQL } from "bun";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../../packages/hub/src/recovery-log/port.ts";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../../../packages/hub/src/recovery-log/postgres.ts";
import { decision, initialFence } from "./fixture.ts";

const address = process.env.JIG_RECOVERY_POSTGRES_TEST_URL;
const sqlFiles = [
  "../../../design/hub-storage/anchor.sql",
  "../../../packages/hub/src/recovery-log/payload.sql",
  "../../../packages/hub/src/recovery-log/postgres.sql",
];

test.skipIf(!address)(
  "replays acknowledged PostgreSQL writes and fences an unknown outcome",
  async () => {
    const url = new URL(address ?? "");
    if (url.hostname !== "127.0.0.1" || url.pathname !== "/jig_recovery_test")
      throw new Error(
        "The integration test requires a disposable local jig_recovery_test database",
      );
    const owner = new SQL(url, { max: 1 });
    const roleUrl = (role: string) => {
      const login = new URL(url);
      login.username = role;
      login.password = "";
      return login;
    };
    const writerUrl = roleUrl("hub_writer");
    const writer = openPostgresRecoveryLog(writerUrl);
    const operator = openPostgresRecoveryCoordinator(
      roleUrl("recovery_operator"),
    );
    const events: string[] = [];
    const shortWriter = openPostgresRecoveryLog(writerUrl, {
      timeoutMs: 1_000,
      onDiagnostic: ({ kind }) => events.push(kind),
    });
    const writerDb = new SQL(writerUrl);
    try {
      await owner`SET search_path TO public`;
      for (const file of sqlFiles)
        await owner
          .unsafe(await Bun.file(new URL(file, import.meta.url)).text())
          .simple();
      const readme = await Bun.file(
        new URL("../../../packages/hub/README.md", import.meta.url),
      ).text();
      const grants = readme.match(/```sql\n([\s\S]*?)\n```/)?.[1];
      if (!grants) throw new Error("The recovery anchor grants are missing");
      await owner
        .unsafe(
          "CREATE ROLE hub_writer LOGIN; CREATE ROLE recovery_operator LOGIN;",
        )
        .simple();
      await owner.unsafe(grants).simple();
      await owner`INSERT INTO public.coordinator VALUES ('hub', 1, 0)`;
      await owner`INSERT INTO public.anchor_head VALUES ('hub', 'work', 0, ${EMPTY_RECOVERY_CHECKPOINT.digest})`;

      const { payload, ...fixture } = decision("first");
      const input = { ...fixture, payload: new Uint8Array(payload) };
      const first = await writer.append(input);
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error(first.code);
      const tailRequest = {
        ...initialFence,
        partition: "work",
        localHead: EMPTY_RECOVERY_CHECKPOINT,
      };
      const { recoveryEpoch: _epoch, ...entry } = input;
      expect(await writer.readTail(tailRequest)).toEqual({
        ok: true,
        value: { head: first.value, entries: [{ ...entry, ...first.value }] },
      });
      await expect(
        writerDb`UPDATE public.coordinator SET recovery_epoch = 0`,
      ).rejects.toThrow();
      await expect(
        writerDb`SELECT public.recovery_advance_fence('hub', 1, 0, false)`,
      ).rejects.toThrow();

      const configured = await owner<
        { synchronous_standby_names: string }[]
      >`SHOW synchronous_standby_names`;
      const previous = configured[0]?.synchronous_standby_names ?? "";
      const [row] = await owner<
        { escaped: string }[]
      >`SELECT quote_literal(${previous}::text) AS escaped`;
      if (!row) throw new Error("Could not quote synchronous standby setting");
      try {
        await owner.unsafe(
          "ALTER SYSTEM SET synchronous_standby_names TO 'jig_missing_standby'",
        );
        await owner`SELECT pg_reload_conf()`;
        await waitFor(async () => {
          const [row] = await owner<{ ready: boolean }[]>`
          SELECT current_setting('synchronous_standby_names') = 'jig_missing_standby' AS ready
        `;
          return row?.ready === true;
        });
        const second = decision("second", first.value);
        expect(
          await shortWriter.append({
            ...second,
            payload: new Uint8Array(second.payload),
          }),
        ).toEqual({
          ok: false,
          code: "unavailable",
        });
        expect(events).toContain("deadline");
      } finally {
        await owner.unsafe(
          `ALTER SYSTEM SET synchronous_standby_names TO ${row.escaped}`,
        );
        await owner`SELECT pg_reload_conf()`;
        await waitFor(async () => {
          const [row] = await owner<{ ready: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM pg_stat_replication WHERE sync_state IN ('sync', 'quorum')) AS ready
        `;
          return row?.ready === true;
        });
      }
      const advanced = await operator.advanceFence(initialFence, "reconcile");
      expect(advanced).toEqual({
        ok: true,
        value: { ...initialFence, coordinatorFenceToken: 2 },
      });
      expect(await writer.readTail(tailRequest)).toEqual({
        ok: false,
        code: "stale-fence",
      });
      expect(
        await writer.readTail({
          ...tailRequest,
          coordinatorFenceToken: 2,
          localHead: first.value,
        }),
      ).toEqual({
        ok: true,
        value: { head: first.value, entries: [] },
      });
      let head = first.value;
      for (let seq = 2; seq <= 34; seq++) {
        const next = decision(`entry-${seq}`, head);
        const appended = await writer.append({
          ...next,
          coordinatorFenceToken: 2,
          payload: new Uint8Array(next.payload),
        });
        if (!appended.ok) throw new Error(appended.code);
        head = appended.value;
      }
      const activeTail = {
        ...tailRequest,
        coordinatorFenceToken: 2,
        localHead: first.value,
      };
      const replay = await writer.readTail(activeTail);
      if (!replay.ok) throw new Error(replay.code);
      expect(replay.value.head).toEqual(head);
      expect(replay.value.entries.map(({ seq }) => seq)).toEqual(
        Array.from({ length: 33 }, (_, index) => index + 2),
      );
      const smallReader = openPostgresRecoveryLog(writerUrl, {
        maxTailBytes: 512,
      });
      try {
        expect(await smallReader.readTail(activeTail)).toEqual({
          ok: false,
          code: "tail-limit-exceeded",
        });
        expect(
          await smallReader.readTail({ ...activeTail, localHead: head }),
        ).toEqual({
          ok: true,
          value: { head, entries: [] },
        });
      } finally {
        await smallReader.close();
      }

      await owner`UPDATE public.anchor_head SET digest = 'invalid' WHERE instance_id = 'hub'`;
      expect(await writer.readTail(activeTail)).toEqual({
        ok: false,
        code: "invalid-anchor-evidence",
      });
      await owner`UPDATE public.coordinator SET recovery_epoch = 9007199254740992 WHERE instance_id = 'hub'`;
      expect(await operator.readCoordinator("hub")).toEqual({
        ok: false,
        code: "invalid-anchor-evidence",
      });
      expect(await operator.readCoordinator("missing")).toEqual({
        ok: false,
        code: "unknown-head",
      });
    } finally {
      await Promise.all([
        writer.close(),
        operator.close(),
        shortWriter.close(),
        writerDb.close(),
        owner.close(),
      ]);
    }
  },
  30_000,
);

async function waitFor(check: () => Promise<boolean>) {
  const deadline = performance.now() + 5_000;
  do {
    if (await check()) return;
    await Bun.sleep(25);
  } while (performance.now() < deadline);
  throw new Error(
    "Timed out waiting for the synchronous replication configuration",
  );
}
