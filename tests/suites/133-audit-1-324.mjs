/* AUDIT OF PR 1 TO 324. 31 December 2026. server w2.219.0. Asim: "All".

   The Driver App lists every coming event, and from v1.290.0 its card
   opens Stops on any date. An event whose bookings open later had no
   stops of its own on ?board: the Sunday's stop times came back under the
   event. Now its own times, with nobody booked. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const PIN = "1234";

export default async function (root) {
  const s = new Suite("audit PR 1-324: an event's Stops before its bookings open");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  const coord = (env, body) => post(env, Object.assign({ action: "coord", who: "Bro Asim", pin: PIN }, body));
  let n = 0;
  const act = (env, a) => coord(env, { op: "act", act: Object.assign({ id: "q133-act-" + (++n) }, a) });
  const board = async (env, date) => J(await W.default.fetch(new Request("https://worker.test/?board=1&route=North&date=" + date), env, {}));

  async function fresh(extra) {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, "2027-01-10", { north: "Bro Moses", south: "Bro Adebola" });
    for (const [who, role] of [["Bro Asim", "Coordinator"], ["Bro Moses", "Driver"], ["Pst Kehinde", "Minister in Charge"]]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,'North',1,1,?)")
        .bind(who, role, await W.pinHashOf(env, who, PIN)).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator", "minister in charge"], sameHandBothWays: true }).run();
    await W.loadSpecials(env);
    const r = await act(env, Object.assign({ kind: "special", op: "save", name: "Tarry night", date: "2027-01-09", church: "21:00",
      closeDate: "2027-01-09", close: "18:00", ends: "01:00", north: "Bro Moses", south: "Pst Kehinde",
      openDate: "2027-01-07", openTime: "12:00" }, extra || {}));
    if (!r.ok) throw new Error("not saved: " + JSON.stringify(r).slice(0, 300));
    return env;
  }
  const arrive = (b) => ((b.stops || []).find((x) => x.route === "North" && x.arrival) || {}).time;

  s.test("an event whose bookings open later shows its own stop times", async (a) => {
    await atTime("2027-01-04T12:00:00Z", async () => {
      const env = await fresh();
      const b = await board(env, "2027-01-09");
      a.eq(b.date, "2027-01-09");
      a.eq(arrive(b), "21:00", "arrives at Church at the event's time");
      a.eq(Object.keys(b.counts || {}).length, 0, "nobody booked");
      const sun = await board(env, "");
      a.eq(sun.date, "2027-01-10", "the Sunday as before");
      a.ok(arrive(sun) !== "21:00", "the Sunday keeps its own times");
    });
  });

  s.test("once its bookings open, the same answer", async (a) => {
    await atTime("2027-01-04T12:00:00Z", async () => { globalThis.__q133 = await fresh(); });
    await atTime("2027-01-07T13:00:00Z", async () => {
      const b = await board(globalThis.__q133, "2027-01-09");
      a.eq(b.date, "2027-01-09");
      a.eq(arrive(b), "21:00");
    });
  });

  s.test("a past or unknown date still shows the run day", async (a) => {
    await atTime("2027-01-04T12:00:00Z", async () => {
      const env = await fresh();
      a.eq((await board(env, "2027-01-08")).date, "2027-01-10");
      a.eq((await board(env, "2026-12-31")).date, "2027-01-10");
    });
  });

  return s;
}
