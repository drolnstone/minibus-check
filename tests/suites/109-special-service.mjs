/* A SPECIAL SERVICE. 27 December 2026. pages v1.248.0 · server w2.163.0.

   Asim: the crossover service on Thursday 31 December, buses at Church for
   21:55, booked ahead beside the Sunday from the date line. Same routes and
   stops, every time moved by the same amount; bookings close at 18:00 on
   the day. The Sunday is untouched. The clock is fixed in every check. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const NOW = "2026-12-27T13:00:00Z";
const SUN = "2026-12-27";
const SP = "2026-12-31";
const PIN = "1234";

export default async function (root) {
  const s = new Suite("a special service beside the Sunday");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());

  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, SUN);
    await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
      .bind("Bro Asim", "Coordinator", "North", await W.pinHashOf(env, "Bro Asim", PIN)).run();
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    return { db, env };
  }
  const get = (env, q) => W.default.fetch(new Request("https://worker.test/?bus=1&ref=dev1" + (q || "")), env, {});
  const book = (env, b) => W.default.fetch(new Request("https://worker.test/", {
    method: "POST", body: JSON.stringify({ token: "minibusapp", action: "booking",
      booking: Object.assign({ ref: "dev1", phone: "07700 900111" }, b) }) }), env, {});
  const coord = (env, body) => W.default.fetch(new Request("https://worker.test/", {
    method: "POST", body: JSON.stringify(Object.assign({ token: "minibusapp", action: "coord", who: "Bro Asim", pin: PIN }, body)) }), env, {});

  s.test("the Sunday page offers the special service and is otherwise the Sunday", async (a) => {
    await atTime(NOW, async () => {
      const { env } = await fresh();
      const out = await J(await get(env));
      a.ok(out.ok, JSON.stringify(out));
      a.ok(out.date !== SP, out.date);
      a.eq(out.sunday, out.date);
      a.eq(out.special && out.special.date, SP);
      a.eq(out.special && out.special.name, "Crossover");
      a.eq(out.stops.find((x) => x.id === "N01").time, (await W.getStopsRaw(env)).find((x) => x.id === "N01").time);
    });
  });

  s.test("its own page: every time moved so Church is 21:55; bookings close Thursday 18:00", async (a) => {
    await atTime(NOW, async () => {
      const { env } = await fresh();
      const out = await J(await get(env, "&date=" + SP));
      a.eq(out.date, SP);
      a.ok(!out.closed);
      a.eq(out.cutoff, "Thursday 18:00");
      a.eq(out.arrivals.find((x) => x.route === "North").time, "21:55");
      a.eq(out.arrivals.find((x) => x.route === "South").time, "21:55");
      const raw = await W.getStopsRaw(env);
      const min = (t) => +t.slice(0, 2) * 60 + +t.slice(3);
      for (const st of out.stops) {
        const was = raw.find((x) => x.id === st.id);
        a.eq(min(st.time) - min(was.time), 21 * 60 + 55 - 11 * 60, st.id);
      }
    });
  });

  s.test("a seat on it is its own booking, and the Sunday's list is untouched", async (a) => {
    await atTime(NOW, async () => {
      const { db, env } = await fresh();
      const r = await J(await book(env, { date: SP, stopId: "N03", seats: 2 }));
      a.ok(r.ok, JSON.stringify(r));
      const rows = db._rows("SELECT sunday, seats FROM bookings");
      a.eq(rows.length, 1); a.eq(rows[0].sunday, SP);
      const pid = await W.passengerId(env, W.normalisePhone("07700 900111"));
      const mine = await J(await get(env, "&date=" + SP + "&pid=" + pid));
      a.eq(mine.mine && mine.mine.seats, 2, JSON.stringify(mine.mine));
      const sun = await J(await get(env, "&pid=" + pid));
      a.eq(sun.mine, null);
      const ck = await J(await coord(env, { op: "bookings", sunday: SP }));
      a.ok(ck.ok, JSON.stringify(ck));
      const n03 = ck.routes.find((x) => x.route === "North").stops.find((x) => x.id === "N03");
      a.eq(n03.seats, 2, "coord");
      const load = await J(await coord(env, { op: "load" }));
      a.eq(load.special && load.special.date, SP, "load " + JSON.stringify(load).slice(0,200));
    });
  });

  s.test("after 18:00 on the day: no new seat, but a seat can still be given up", async (a) => {
    const { env } = await atTime(NOW, async () => {
      const f = await fresh();
      await J(await book(f.env, { date: SP, stopId: "N03", seats: 1 }));
      return f;
    });
    await atTime("2026-12-31T18:01:00Z", async () => {
      const no = await J(await book(env, { date: SP, stopId: "N04", seats: 1, ref: "dev2", phone: "07700 900222" }));
      a.ok(!no.ok); a.eq(no.error, "Bookings for Crossover have closed.");
      const off = await J(await book(env, { date: SP, stopId: "", seats: 0 }));
      a.ok(off.ok && off.cancelled, JSON.stringify(off));
    });
  });

  s.test("over at 06:00 the morning after: the page is the Sunday again", async (a) => {
    await atTime("2027-01-01T07:00:00Z", async () => {
      const { env } = await fresh();
      const out = await J(await get(env, "&date=" + SP));
      a.ok(out.date !== SP, out.date);
      a.eq(out.special, null);
    });
  });

  return s;
}
