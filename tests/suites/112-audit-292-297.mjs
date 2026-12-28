/* AUDIT OF PRs 292-297. 28 December 2026. pages v1.272.0 · server w2.192.0 · sheet v1.171.0.

   Asim: "Build all". A journey is an ordinary Bus used event: no run, its
   check only when ticked, Record Bus used at Back at Church. Coordinators
   book it first come first served. Kind is locked once anybody is booked.
   Daytime events are timed for the day they happen. The clock is fixed in
   every check. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const NOW = "2027-01-04T13:00:00Z";
const SUN = "2027-01-03";
const JD = "2027-01-08";
const PIN = "1234";

export default async function (root) {
  const s = new Suite("audit of PRs 292-297: journeys and daytime events");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());

  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, SUN);
    await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
      .bind("Bro Asim", "Coordinator", "North", await W.pinHashOf(env, "Bro Asim", PIN)).run();
    for (const who of ["Bro Moses", "Bro Tunde"]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,'Driver','North',2,1,?)")
        .bind(who, await W.pinHashOf(env, who, "4321")).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    return { db, env };
  }
  const coord = (env, body) => W.default.fetch(new Request("https://worker.test/", {
    method: "POST", body: JSON.stringify(Object.assign({ token: "minibusapp", action: "coord", who: "Bro Asim", pin: PIN }, body)) }), env, {});
  let n = 0;
  const act = async (env, a) => J(await coord(env, { op: "act", act: Object.assign({ id: "aud-act-" + (++n) }, a) }));
  const bk = (env, ref, phone, seats, date) => W.default.fetch(new Request("https://worker.test/", {
    method: "POST", body: JSON.stringify({ token: "minibusapp", action: "booking",
      booking: { ref, phone, date: date || JD, stopId: "JC", seats, home: true } }) }), env, {}).then(J);
  async function journey(env, extra) {
    const r = await act(env, Object.assign({ kind: "special", op: "save", name: "Festival of Life", date: JD, church: "07:00",
      ends: "22:00", closeDate: "2027-01-07", close: "18:00", spKind: "journey", north: "Bro Moses", south: "Bro Tunde" }, extra || {}));
    await W.loadSpecials(env);
    return r;
  }
  const spOf = (key) => W.specialList().find((x) => x.key === key);
  const trailHas = (db, re) => re.test(JSON.stringify(db._rows("SELECT k, v FROM settings")));

  s.test("2: a journey has no run; the server refuses Start trip; the Driver App is told its kind", async (a) => {
    await atTime(NOW, async () => {
      const { env } = await fresh();
      await journey(env);
    });
    await atTime("2027-01-08T06:30:00Z", async () => {
      const { env } = await fresh();
      await atTime(NOW, () => journey(env));
      await W.loadSpecials(env);
      const key = await W.keyFor(env, "Bro Moses");
      const r = await J(await W.default.fetch(new Request("https://worker.test/", { method: "POST",
        body: JSON.stringify({ token: "minibusapp", action: "trip", key, trip: { trip: "j-t1", route: "North", driver: "Bro Moses",
          reg: "YS70 PWE", sunday: JD, events: [{ event: "start", at: Date.now() }] } }) }), env, {}));
      a.ok(!r.ok && r.error === "A journey has no run.", JSON.stringify(r));
      a.ok(!(await W.tripState(env, JD, "North")).started, "no run on the record");
      const d = (await W.specialsForDriversBuses(env, W.specialsForDrivers())).find((x) => x.date === JD);
      a.eq(d.kind, "journey");
      a.eq(d.northBus, "YS70 PWE"); a.eq(d.southBus, "NH56 FWP");
    });
  });

  s.test("3: Record Bus used at Back at Church to Bus 1's driver; Bus 2's only when somebody is on it", async (a) => {
    let env, db;
    await atTime(NOW, async () => { ({ env, db } = await fresh()); await journey(env); await bk(env, "d1", "07700 900201", 3); });
    await db.prepare("INSERT INTO push_subs (endpoint, role, driver, route, made) VALUES ('https://push.example/moses', 'driver', 'Bro Moses', 'North', 1)").run();
    await db.prepare("INSERT INTO push_subs (endpoint, role, driver, route, made) VALUES ('https://push.example/tunde', 'driver', 'Bro Tunde', 'South', 1)").run();
    const lastOf = (e) => db._one("SELECT last FROM push_subs WHERE endpoint=?", e).last;
    await atTime("2027-01-08T21:59:00Z", async () => { await W.loadSpecials(env); await W.wakeUsedAsk(env); });
    a.eq(lastOf("https://push.example/moses"), "", "nothing before Back at Church");
    await atTime("2027-01-08T22:00:30Z", async () => { await W.loadSpecials(env); await W.wakeUsedAsk(env); });
    a.eq(lastOf("https://push.example/moses"), "usedask|" + JD + "|YS70 PWE", "Bus 1's driver asked");
    a.eq(lastOf("https://push.example/tunde"), "", "nobody on Bus 2: not asked");
    await db.prepare("UPDATE push_subs SET last=''").run();
    await atTime("2027-01-08T22:05:00Z", async () => { await W.loadSpecials(env); await W.wakeUsedAsk(env); });
    a.eq(lastOf("https://push.example/moses"), "", "once only");
  });

  s.test("4: coordinators book a journey first come first served; Bookings lists Bus 1, Bus 2 and Bus 3", async (a) => {
    await atTime(NOW, async () => {
      const { env } = await fresh();
      await journey(env, { bus3: 12 });
      const add = await act(env, { kind: "booking", op: "add", sunday: JD, stopId: "JC", seats: 10, phone: "07700 900333" });
      a.ok(add.ok !== false, JSON.stringify(add));
      await bk(env, "d2", "07700 900202", 6);
      const big = await act(env, { kind: "booking", op: "add", sunday: JD, stopId: "JC", seats: 12, phone: "07700 900334" });
      a.ok(big.ok !== false, JSON.stringify(big));
      const hired = await act(env, { kind: "booking", op: "add", sunday: JD, stopId: "JC", seats: 12, phone: "07700 900336" });
      a.ok(hired.ok !== false, JSON.stringify(hired));
      const list = await J(await coord(env, { op: "bookings", sunday: JD }));
      a.ok(list.journey, "journey");
      a.eq(list.routes.map((r) => r.label).join(","), "Bus 1,Bus 2,Bus 3");
      const seatsOn = (lab) => list.routes.find((r) => r.label === lab).stops.reduce((m, x) => m + x.seats, 0);
      a.eq(seatsOn("Bus 1"), 16); a.eq(seatsOn("Bus 2"), 12); a.eq(seatsOn("Bus 3"), 12);
      a.eq((list.gone || []).length, 0, "Bus 3 seats are not 'gone'");
      a.eq(list.routes.find((r) => r.label === "Bus 3").bus.seats, 12);
      const b1 = list.routes.find((r) => r.label === "Bus 1").stops[0].bookings.find((x) => x.seats === 10);
      const ed = await act(env, { kind: "booking", op: "edit", bookingId: b1.id, stopId: "JC", seats: 9 });
      a.ok(ed.ok !== false, JSON.stringify(ed));
      const full = await act(env, { kind: "booking", op: "add", sunday: JD, stopId: "JC", seats: 12, phone: "07700 900335" });
      a.eq(full.error, "Bus full.");
    });
  });

  s.test("5: Kind cannot change once anybody is booked", async (a) => {
    await atTime(NOW, async () => {
      const { env } = await fresh();
      await journey(env);
      const sp = spOf(JD);
      const free = await act(env, { kind: "special", op: "save", sid: sp.id, name: sp.name, date: JD, church: "07:00",
        closeDate: "2027-01-07", close: "18:00", spKind: "journey", north: "Bro Moses", south: "Bro Tunde" });
      a.ok(free.ok !== false, "same kind saves");
      await bk(env, "d1", "07700 900201", 2);
      const r = await act(env, { kind: "special", op: "save", sid: sp.id, name: sp.name, date: JD, church: "07:00",
        closeDate: "2027-01-07", close: "18:00", spKind: "", north: "Bro Moses", south: "Bro Tunde" });
      a.eq(r.error, "People are booked. Kind cannot change.");
      await W.loadSpecials(env);
      a.eq(spOf(JD).kind, "journey");
    });
  });

  s.test("6: a morning service: needs a driver the day before only; You are driving when its day starts", async (a) => {
    let env, db;
    await atTime(NOW, async () => {
      ({ env, db } = await fresh());
      await act(env, { kind: "special", op: "save", name: "Thanksgiving", date: "2027-01-09", church: "10:00", ends: "13:00",
                       closeDate: "2027-01-08", close: "20:00" });
      await W.loadSpecials(env);
    });
    await atTime("2027-01-09T12:30:00Z", async () => { await W.loadSpecials(env); await W.wakeSpecialDuty(env); });
    a.ok(!trailHas(db, /spneed\|2027-01-09\|North\|2/), "no needs-a-driver after it has happened");
    await atTime("2027-01-08T12:30:00Z", async () => { await W.loadSpecials(env); await W.wakeSpecialDuty(env); });
    a.ok(trailHas(db, /spneed\|2027-01-09\|North\|1/), "the day before");
    const sp = spOf("2027-01-09");
    await atTime("2027-01-04T13:05:00Z", async () => {
      await act(env, { kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.key, church: "10:00", ends: "13:00",
                       closeDate: "2027-01-08", close: "20:00", north: "Bro Moses" });
    });
    await atTime("2027-01-08T20:30:00Z", async () => { await W.loadSpecials(env); await W.wakeSpecialDuty(env); });
    a.ok(!trailHas(db, /spduty\|2027-01-09\|North/), "not the evening before");
    await atTime("2027-01-09T06:10:00Z", async () => { await W.loadSpecials(env); await W.wakeSpecialDuty(env); });
    a.ok(trailHas(db, /spduty\|2027-01-09\|North/), "told when its day starts (06:00)");
  });

  s.test("6: Record Bus used an hour after Service ends when a drop-off is booked", async (a) => {
    await atTime(NOW, async () => {
      const { env } = await fresh();
      await act(env, { kind: "special", op: "save", name: "Thanksgiving", date: "2027-01-09", church: "10:00", ends: "13:00",
                       closeDate: "2027-01-08", close: "20:00" });
      await W.loadSpecials(env);
      const sp = spOf("2027-01-09");
      a.eq((await W.usedAskAt(env, sp)).toISOString(), "2027-01-09T13:00:00.000Z", "no drop-off: at its end");
      await W.default.fetch(new Request("https://worker.test/", { method: "POST", body: JSON.stringify({ token: "minibusapp",
        action: "booking", booking: { ref: "d1", phone: "07700 900201", date: "2027-01-09", stopId: "N03", seats: 1, home: true } }) }), env, {});
      a.eq((await W.usedAskAt(env, sp)).toISOString(), "2027-01-09T14:00:00.000Z", "drop-off: an hour after");
    });
  });

  s.test("7: no 'full' line while seats are left; 8: Church Bus moves on once a journey departs", async (a) => {
    let env, db;
    await atTime(NOW, async () => {
      ({ env, db } = await fresh());
      await journey(env);
      await bk(env, "d1", "07700 900201", 12);
      await bk(env, "d2", "07700 900202", 3);
      await bk(env, "d4", "07700 900204", 12);
      await bk(env, "d5", "07700 900205", 1);
      const r = await bk(env, "d3", "07700 900203", 3);
      a.eq(r.error, "Bus full.");
      a.ok(!trailHas(db, /Bus 1 and Bus 2 full/), "two seats left on Bus 2: nobody told");
    });
    await atTime("2027-01-08T06:59:00Z", async () => {
      await W.loadSpecials(env);
      a.ok(!(await W.specialBusesBack(env, spOf(JD))), "before it departs");
    });
    await atTime("2027-01-08T07:00:30Z", async () => {
      await W.loadSpecials(env);
      a.ok(await W.specialBusesBack(env, spOf(JD)), "departed");
      const page = await J(await W.default.fetch(new Request("https://worker.test/?bus=1&ref=x"), env, {}));
      a.ok(page.date !== JD, page.date);
    });
  });

  return s;
}
