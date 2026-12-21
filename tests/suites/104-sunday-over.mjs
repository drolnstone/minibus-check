/* SUNDAY OVER AT 16:00. 21 December 2026. server w2.153.0.

   Asim: what used to move on at midnight after a Sunday moves on at 16:00
   London that Sunday, when the parked mileage reminders are over and the
   run reports are out. From then the Sunday after next can be booked, and
   the booking page offers next Sunday. The clock is fixed in every check. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const KEY = "2026-10-11";
const NEXT = "2026-10-18";
const AFTER = "2026-10-25";
const BEFORE = "2026-10-11T15:59:00+01:00";
const OVER = "2026-10-11T16:01:00+01:00";
const SAT = "2026-10-10T19:00:00+01:00";
const PIN = "1234";

export default async function (root) {
  const s = new Suite("Sunday over at 16:00");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());

  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    for (const k of [KEY, NEXT, AFTER]) await seedSunday(db, k);
    await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
      .bind("Bro Asim", "Coordinator", "North", await W.pinHashOf(env, "Bro Asim", PIN)).run();
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    return { db, env };
  }
  const coord = async (env, body) => J(await W.default.fetch(new Request("https://worker.test/", {
    method: "POST", body: JSON.stringify(Object.assign({ token: "minibusapp", action: "coord", who: "Bro Asim", pin: PIN }, body)) }), env, {}));
  let n = 0;
  const add = (env, sunday) => coord(env, { op: "act", act: { id: "over-" + (++n), kind: "booking", op: "add", sunday, stopId: "N04", seats: 1 } });

  s.test("before 16:00 on the Sunday: this Sunday and next, as before", async (a) => {
    await atTime(BEFORE, async () => {
      a.ok(W.busDateAllowed(KEY)); a.ok(W.busDateAllowed(NEXT));
      a.ok(!W.busDateAllowed(AFTER), "the Sunday after next opened before 16:00");
      a.ok(!W.sundayOverNow());
      const { env } = await fresh();
      const r = await add(env, AFTER);
      a.ok(!r.ok, JSON.stringify(r));
    });
  });

  s.test("from 16:00: the Sunday after next can be booked by a coordinator", async (a) => {
    await atTime(OVER, async () => {
      a.ok(W.sundayOverNow());
      a.ok(W.busDateAllowed(NEXT)); a.ok(W.busDateAllowed(AFTER));
      const { env } = await fresh();
      const r = await add(env, AFTER);
      a.ok(r.ok, JSON.stringify(r));
      const out = await coord(env, { op: "load" });
      a.eq(out.open, NEXT, "the booking page still on today");
      a.ok(out.seats[NEXT] && out.seats[AFTER], Object.keys(out.seats || {}).join(","));
    });
  });

  s.test("from 16:00 the booking page offers next Sunday, a run or not", async (a) => {
    await atTime(OVER, async () => {
      const { env } = await fresh();
      const stops = W.pickupsAndArrivals(await W.getStops(env));
      a.eq(await W.busCurrentSunday(env, stops), NEXT);
    });
  });

  s.test("not a Sunday: nothing changes on Saturday evening", async (a) => {
    await atTime(SAT, async () => {
      a.ok(!W.sundayOverNow());
      a.ok(W.busDateAllowed(KEY)); a.ok(W.busDateAllowed(NEXT)); a.ok(!W.busDateAllowed(AFTER));
    });
  });

  return s;
}
