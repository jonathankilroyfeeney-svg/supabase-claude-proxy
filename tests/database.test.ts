import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { PGlite } from "@electric-sql/pglite";
import { ALICE, as, BOB, createDatabase, resetDatabase } from "./helpers/database.ts";

type Reservation = {
  reservation_id: string | null;
  denied_reason: string | null;
  retry_after_seconds: number | null;
};

const PERMISSION_DENIED = { code: "42501" };

let db: PGlite;
before(async () => {
  db = await createDatabase();
});
beforeEach(() => resetDatabase(db));
after(async () => {
  await db.close();
});

function reserve(
  user: string,
  tokens: number,
  limits: { perMinute?: number; perDay?: number } = {},
): Promise<Reservation> {
  return as(db, "service_role", null, async () => {
    const { rows } = await db.query<Reservation>(
      "select * from public.reserve_ai_request($1, $2, $3, $4)",
      [user, tokens, limits.perMinute ?? 1000, limits.perDay ?? 1_000_000],
    );
    assert.equal(rows.length, 1);
    return rows[0]!;
  });
}

function settle(reservationId: string | null, user: string, tokens: number): Promise<boolean> {
  return as(db, "service_role", null, async () => {
    const { rows } = await db.query<{ settled: boolean }>(
      "select public.settle_ai_request($1, $2, $3) as settled",
      [reservationId, user, tokens],
    );
    return rows[0]!.settled;
  });
}

/** Adds an old request directly, with its time given as a SQL expression. */
async function addRequest(user: string, createdAt: string, reserved: number, used: number | null) {
  await db.query(
    `insert into public.ai_requests (user_id, created_at, reserved_tokens, used_tokens)
     values ($1, ${createdAt}, $2, $3)`,
    [user, reserved, used],
  );
}

const START_OF_UTC_DAY = "(date_trunc('day', now() at time zone 'utc') at time zone 'utc')";

// --- Requests per minute ---

test("allows requests up to the per-minute limit, then refuses the next one", async () => {
  assert.ok((await reserve(ALICE, 10, { perMinute: 2 })).reservation_id);
  assert.ok((await reserve(ALICE, 10, { perMinute: 2 })).reservation_id);

  const third = await reserve(ALICE, 10, { perMinute: 2 });
  assert.equal(third.reservation_id, null);
  assert.equal(third.denied_reason, "rate_limit");
});

test("a refused request does not use up any allowance", async () => {
  await reserve(ALICE, 10, { perMinute: 1 });
  await reserve(ALICE, 10, { perMinute: 1 });
  const { rows } = await db.query<{ n: number }>(
    "select count(*)::int as n from public.ai_requests",
  );
  assert.equal(rows[0]!.n, 1);
});

test("requests more than a minute old no longer count towards the rate", async () => {
  await addRequest(ALICE, "now() - interval '61 seconds'", 10, 10);
  assert.ok((await reserve(ALICE, 10, { perMinute: 1 })).reservation_id);
});

test("says how long until the rate limit frees a slot", async () => {
  await addRequest(ALICE, "now() - interval '40 seconds'", 10, 10);
  const { retry_after_seconds } = await reserve(ALICE, 10, { perMinute: 1 });
  assert.ok(
    retry_after_seconds! >= 15 && retry_after_seconds! <= 20,
    `expected roughly 20 seconds, got ${retry_after_seconds}`,
  );
});

test("the wait is based on the request that frees a slot, not the oldest one", async () => {
  // With a limit of 1, the 50-second-old request leaving the window frees
  // nothing: the 10-second-old request still fills the only slot.
  await addRequest(ALICE, "now() - interval '50 seconds'", 10, 10);
  await addRequest(ALICE, "now() - interval '10 seconds'", 10, 10);
  const { retry_after_seconds } = await reserve(ALICE, 10, { perMinute: 1 });
  assert.ok(
    retry_after_seconds! >= 45 && retry_after_seconds! <= 50,
    `expected roughly 50 seconds, got ${retry_after_seconds}`,
  );
});

test("one user's requests do not count towards another user's rate", async () => {
  await reserve(ALICE, 10, { perMinute: 1 });
  assert.ok((await reserve(BOB, 10, { perMinute: 1 })).reservation_id);
});

// --- Tokens per day ---

test("allows exactly the daily cap, then refuses one more token", async () => {
  assert.ok((await reserve(ALICE, 100, { perDay: 100 })).reservation_id);

  const next = await reserve(ALICE, 1, { perDay: 100 });
  assert.equal(next.reservation_id, null);
  assert.equal(next.denied_reason, "daily_cap");
});

test("one user's tokens do not count towards another user's cap", async () => {
  await reserve(ALICE, 100, { perDay: 100 });
  assert.ok((await reserve(BOB, 100, { perDay: 100 })).reservation_id);
});

test("settling gives back tokens that were reserved but not used", async () => {
  const first = await reserve(ALICE, 100, { perDay: 100 });
  assert.equal(await settle(first.reservation_id, ALICE, 30), true);

  assert.ok((await reserve(ALICE, 70, { perDay: 100 })).reservation_id);
  assert.equal((await reserve(ALICE, 1, { perDay: 100 })).denied_reason, "daily_cap");
});

test("settling above the estimate counts the real, higher number", async () => {
  const first = await reserve(ALICE, 10, { perDay: 100 });
  await settle(first.reservation_id, ALICE, 95);
  assert.equal((await reserve(ALICE, 6, { perDay: 100 })).denied_reason, "daily_cap");
});

test("a reservation that is never settled keeps counting at its estimate", async () => {
  await addRequest(ALICE, START_OF_UTC_DAY, 100, null);
  assert.equal((await reserve(ALICE, 1, { perDay: 100 })).denied_reason, "daily_cap");
});

test("the cap resets at midnight UTC, whatever the database time zone", async () => {
  for (const zone of ["UTC", "Pacific/Auckland", "Pacific/Honolulu"]) {
    await db.exec(`delete from public.ai_requests; set time zone '${zone}'`);
    await addRequest(ALICE, `${START_OF_UTC_DAY} - interval '1 second'`, 100, 100);
    assert.ok((await reserve(ALICE, 40, { perDay: 100 })).reservation_id, `${zone}: yesterday`);

    await addRequest(ALICE, START_OF_UTC_DAY, 60, 60);
    assert.equal(
      (await reserve(ALICE, 1, { perDay: 100 })).denied_reason,
      "daily_cap",
      `${zone}: today`,
    );
  }
});

test("a daily refusal says how long until midnight UTC", async () => {
  await reserve(ALICE, 100, { perDay: 100 });
  const { retry_after_seconds } = await reserve(ALICE, 1, { perDay: 100 });
  const now = new Date();
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  const expected = (midnight - now.getTime()) / 1000;
  assert.ok(
    Math.abs(retry_after_seconds! - expected) < 10,
    `expected about ${expected}, got ${retry_after_seconds}`,
  );
});

// --- Settling safely ---

test("a reservation can only be settled once", async () => {
  const { reservation_id } = await reserve(ALICE, 100);
  assert.equal(await settle(reservation_id, ALICE, 80), true);
  assert.equal(await settle(reservation_id, ALICE, 0), false);

  const { rows } = await db.query<{ used_tokens: number }>(
    "select used_tokens from public.ai_requests",
  );
  assert.equal(rows[0]!.used_tokens, 80);
});

test("a reservation cannot be settled on behalf of another user", async () => {
  const { reservation_id } = await reserve(ALICE, 100);
  assert.equal(await settle(reservation_id, BOB, 0), false);
  assert.equal(await settle(reservation_id, ALICE, 50), true);
});

// --- Bad input must never mean "no limit" ---

test("rejects missing, zero or negative amounts and limits", async () => {
  const bad: Array<[number | null, number | null, number | null]> = [
    [0, 10, 100], [-5, 10, 100], [null, 10, 100],
    [10, 0, 100], [10, -1, 100], [10, null, 100],
    [10, 10, 0], [10, 10, -1], [10, 10, null],
  ];
  for (const [tokens, perMinute, perDay] of bad) {
    await assert.rejects(
      as(db, "service_role", null, () =>
        db.query("select * from public.reserve_ai_request($1, $2, $3, $4)", [
          ALICE, tokens, perMinute, perDay,
        ])),
      { code: "22023" },
      `expected a refusal for ${JSON.stringify([tokens, perMinute, perDay])}`,
    );
  }
});

test("refuses to settle with a negative or missing token count", async () => {
  const { reservation_id } = await reserve(ALICE, 100);
  for (const tokens of [-1, null]) {
    await assert.rejects(
      as(db, "service_role", null, () =>
        db.query("select public.settle_ai_request($1, $2, $3)", [reservation_id, ALICE, tokens])),
      { code: "22023" },
    );
  }
});

test("refuses a user who does not exist, such as one whose account was deleted", async () => {
  await assert.rejects(reserve("00000000-0000-4000-8000-0000000000ff", 10), { code: "23503" });
});

test("deleting a user deletes their usage records", async () => {
  await reserve(ALICE, 10);
  await db.query("delete from auth.users where id = $1", [ALICE]);
  const { rows } = await db.query<{ n: number }>(
    "select count(*)::int as n from public.ai_requests",
  );
  assert.equal(rows[0]!.n, 0);
});

// --- Who can see and change usage ---

test("works in projects that don't grant access to new tables automatically", async () => {
  const strict = await createDatabase({ defaultGrants: false });
  try {
    const { rows } = await as(strict, "service_role", null, () =>
      strict.query<Reservation>("select * from public.reserve_ai_request($1, 10, 5, 100)", [ALICE]));
    const settled = await as(strict, "service_role", null, () =>
      strict.query("select public.settle_ai_request($1, $2, 7) as settled", [
        rows[0]!.reservation_id, ALICE,
      ]));
    assert.deepEqual(settled.rows, [{ settled: true }]);

    const own = await as(strict, "authenticated", ALICE, () =>
      strict.query("select used_tokens from public.ai_requests"));
    assert.deepEqual(own.rows, [{ used_tokens: 7 }]);
  } finally {
    await strict.close();
  }
});

test("signed-in users see their own usage and nobody else's", async () => {
  await reserve(ALICE, 11);
  await reserve(BOB, 22);
  const { rows } = await as(db, "authenticated", ALICE, () =>
    db.query<{ user_id: string; reserved_tokens: number }>(
      "select user_id, reserved_tokens from public.ai_requests",
    ));
  assert.deepEqual(rows, [{ user_id: ALICE, reserved_tokens: 11 }]);
});

test("signed-out visitors cannot read usage", async () => {
  await reserve(ALICE, 11);
  await assert.rejects(
    as(db, "anon", null, () => db.query("select * from public.ai_requests")),
    PERMISSION_DENIED,
  );
});

test("users cannot add, change, delete or clear usage records, even their own", async () => {
  await reserve(ALICE, 11);
  const attempts = [
    `insert into public.ai_requests (user_id, reserved_tokens) values ('${ALICE}', 1)`,
    "update public.ai_requests set used_tokens = 0",
    "delete from public.ai_requests",
    "truncate public.ai_requests",
  ];
  for (const role of ["anon", "authenticated"] as const) {
    for (const sql of attempts) {
      await assert.rejects(
        as(db, role, ALICE, () => db.query(sql)),
        PERMISSION_DENIED,
        `${role} ran: ${sql}`,
      );
    }
  }
});

test("users cannot call the limit functions and choose their own limits", async () => {
  const { reservation_id } = await reserve(ALICE, 11);
  for (const role of ["anon", "authenticated"] as const) {
    await assert.rejects(
      as(db, role, ALICE, () =>
        db.query("select * from public.reserve_ai_request($1, 1, 999999, 999999)", [ALICE])),
      { ...PERMISSION_DENIED, message: /function reserve_ai_request/ },
      `${role} could reserve`,
    );
    await assert.rejects(
      as(db, role, ALICE, () =>
        db.query("select public.settle_ai_request($1, $2, 0)", [reservation_id, ALICE])),
      { ...PERMISSION_DENIED, message: /function settle_ai_request/ },
      `${role} could settle`,
    );
  }
});
