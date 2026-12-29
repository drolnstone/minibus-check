/* AUDIT PR 306. 29 December 2026. server w2.202.0.

   Asim: "Yes, build all". A cover request the server told while the sheet
   was silent still gets the sheet's email. A route, or a special's route,
   put back on after "Your bus today" (or tonight) has gone: each phone told
   "No bus" hears its bus again, once, and nobody else is woken. A journey
   that has left can still have its Service ends moved, nothing else. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const SP = "2026-12-31";
const SUN = "2027-01-03";
const PIN = "1234";

export default async function (root) {
  const s = new Suite("audit PR 306: request email, back on late, journey ends");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());

  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, SUN, { north: "Bro Moses", south: "Bro Tunde" });
    for (const who of ["Bro Asim", "Pst Kehinde"]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
        .bind(who, "Coordinator", "North", await W.pinHashOf(env, who, PIN)).run();
    }
    for (const who of ["Bro Moses", "Bro Tunde"]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,'Driver','North',2,1,?)")
        .bind(who, await W.pinHashOf(env, who, "4321")).run();
    }
    await db.prepare("INSERT INTO push_subs (endpoint, role, driver, made, app) VALUES (?, 'driver', ?, ?, 'coord')")
      .bind("https://push.example/d/Pst Kehinde", "Pst Kehinde", Date.now()).run();
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    return { db, env };
  }
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  const coord = (env, body, who) => post(env, Object.assign({ action: "coord", who: who || "Bro Asim", pin: PIN }, body));
  let n = 0;
  const act = (env, a, who) => coord(env, { op: "act", act: Object.assign({ id: "a306-" + (++n) }, a) }, who);
  const box = async (env, ep) => ((await W.cacheGet(env, W.coordBoxKey(ep))) || []);
  const tick = (env) => W.default.scheduled({}, env, { waitUntil() {} });
  const last = (db, ep) => db._one("SELECT last FROM push_subs WHERE endpoint=?", ep).last;
  async function phone(env, db, ref, num, day, stop) {
    await post(env, { action: "booking", booking: { ref, phone: num, date: day, stopId: stop, seats: 1 } });
    const pid = await W.passengerId(env, W.normalisePhone(num));
    await db.prepare("INSERT INTO push_subs (endpoint, role, ref, pid, made) VALUES (?,'passenger',?,?,?)")
      .bind("https://push.example/" + ref, ref, pid, Date.now()).run();
    return "https://push.example/" + ref;
  }
  /* Each minute from..to, the clock's own sweep; how many times the phone's
     last tag became tag. */
  async function minutes(env, db, ep, tag, fromIso, count) {
    let got = 0;
    for (let m = 0; m < count; m++) {
      await db.prepare("UPDATE push_subs SET last='other' WHERE endpoint=? AND last=?").bind(ep, tag).run();
      await atTime(new Date(Date.parse(fromIso) + m * 60000).toISOString(), () => tick(env));
      if (last(db, ep) === tag) got++;
    }
    return got;
  }

  s.test("A cover request told from here: the sheet's later send wakes no phone but its email goes", async (a) => {
    const { env } = await fresh();
    await atTime("2027-01-01T10:00:00Z", async () => W.handleRotaRequest(env, { id: "rq-306", date: SUN, driver: "Bro Moses", type: "Request cover", reason: "Away" }));
    await atTime("2027-01-01T10:10:30Z", () => tick(env));
    const ep = "https://push.example/d/Pst Kehinde";
    a.eq((await box(env, ep)).filter((x) => /Rota request/.test(x.title)).length, 1);
    const alert = { id: "req|rq-306", kind: "request", title: "Rota request from Bro Moses", body: "Request cover for Sunday 3 January.", not: ["Bro Moses"] };
    const r = await atTime("2027-01-01T10:20:00Z", async () => J(await W.handleCoordAlert(env, { alert })));
    a.ok(r.ok && !r.duplicate, "not a duplicate, so the sheet sends its email: " + JSON.stringify(r));
    a.eq(r.sent, 0);
    a.eq((await box(env, ep)).filter((x) => /Rota request/.test(x.title)).length, 1, "no phone woken again");
    const r2 = await atTime("2027-01-01T10:21:00Z", async () => J(await W.handleCoordAlert(env, { alert })));
    a.ok(r2.duplicate, "a retry after that is a duplicate");
    a.eq(env.DB._rows("SELECT id FROM coord_actions WHERE kind='mail'").length, 0, "no second short email queued");
  });

  s.test("Sunday route put back on after 09:30: phones told No bus hear their bus once; nobody else", async (a) => {
    const { env, db } = await fresh();
    let p1, p2;
    await atTime("2027-01-02T12:00:00Z", async () => { p1 = await phone(env, db, "dev1", "07700 900111", SUN, "N03"); });
    await atTime("2027-01-03T07:00:30Z", () => tick(env));
    a.ok(/^morn\|/.test(last(db, p1)), last(db, p1));
    await atTime("2027-01-03T08:00:00Z", () => act(env, { kind: "rota", sunday: SUN, set: { status: "North cancelled" } }));
    await atTime("2027-01-03T08:00:30Z", () => tick(env));
    a.ok(/^off\|/.test(last(db, p1)), "told No bus: " + last(db, p1));
    /* A second phone on North, booked by a coordinator after the No bus went (never told it). */
    await db.prepare("INSERT INTO push_subs (endpoint, role, ref, pid, made, last) VALUES (?,'passenger','dev2','',?,'x')")
      .bind("https://push.example/dev2", Date.now()).run();
    const r = await atTime("2027-01-03T09:35:00Z", () => act(env, { kind: "rota", sunday: SUN, set: { status: "running" } }));
    a.ok(r.ok, JSON.stringify(r));
    const got = await minutes(env, db, p1, "morn|" + SUN + "|North", "2027-01-03T09:35:30Z", 5);
    a.eq(got, 1, "once");
    a.eq(last(db, "https://push.example/dev2"), "x", "a phone never told No bus is not woken");
    /* Called off and put back again: told again, once. */
    await atTime("2027-01-03T09:41:00Z", () => act(env, { kind: "rota", sunday: SUN, set: { status: "North cancelled" } }));
    await atTime("2027-01-03T09:41:30Z", () => tick(env));
    await atTime("2027-01-03T09:42:00Z", () => act(env, { kind: "rota", sunday: SUN, set: { status: "running" } }));
    a.eq(await minutes(env, db, p1, "morn|" + SUN + "|North", "2027-01-03T09:42:30Z", 4), 1, "again, once");
  });

  s.test("Sunday put back on after its run started: nobody woken", async (a) => {
    const { env, db } = await fresh();
    let p1;
    await atTime("2027-01-02T12:00:00Z", async () => { p1 = await phone(env, db, "dev1", "07700 900111", SUN, "N03"); });
    await atTime("2027-01-03T08:00:00Z", () => act(env, { kind: "rota", sunday: SUN, set: { status: "North cancelled" } }));
    await atTime("2027-01-03T08:00:30Z", () => tick(env));
    /* Put back on, and the driver starts before the next minute's sweep. */
    await atTime("2027-01-03T09:49:10Z", () => act(env, { kind: "rota", sunday: SUN, set: { status: "running" } }));
    const t = await atTime("2027-01-03T09:49:20Z", async () => post(env, { action: "trip", key: await W.keyFor(env, "Bro Moses"),
      trip: { trip: "t-n", route: "North", driver: "Bro Moses", reg: "YS70 PWE", sunday: SUN, events: [{ at: Date.now(), event: "start" }] } }));
    a.ok(t.ok, JSON.stringify(t));
    a.eq(await minutes(env, db, p1, "morn|" + SUN + "|North", "2027-01-03T09:49:30Z", 3), 0);
  });

  async function night() {
    let env, db, sp0, p1;
    await atTime("2026-12-28T13:00:00Z", async () => {
      ({ db, env } = await fresh());
      await W.loadSpecials(env);
      sp0 = (await coord(env, { op: "load" })).specials[0];
      await act(env, { kind: "special", op: "save", sid: sp0.id, name: sp0.name, date: sp0.date, church: sp0.church,
                       closeDate: sp0.closeDate, close: sp0.close, north: "Bro Moses", south: "Bro Tunde" });
      p1 = await phone(env, db, "dev1", "07700 900111", SP, "N03");
    });
    return { env, db, sp0, p1 };
  }

  s.test("Special route put back on after its tonight line: told once; off and on before it: told by the tonight line only", async (a) => {
    const { env, db, sp0, p1 } = await night();
    const tag = "morn|" + SP + "|North";
    await atTime("2026-12-31T18:00:30Z", () => tick(env));
    a.eq(last(db, p1), tag, "tonight line");
    await atTime("2026-12-31T19:00:00Z", () => act(env, { kind: "special", op: "status", sid: sp0.id, mode: "North" }));
    await atTime("2026-12-31T19:00:30Z", () => tick(env));
    a.ok(/^off\|/.test(last(db, p1)), "told No bus: " + last(db, p1));
    await atTime("2026-12-31T19:05:00Z", () => act(env, { kind: "special", op: "status", sid: sp0.id, mode: "on" }));
    a.eq(await minutes(env, db, p1, tag, "2026-12-31T19:05:30Z", 4), 1, "back on: once");

    const b = await night();
    await atTime("2026-12-31T12:00:00Z", () => act(b.env, { kind: "special", op: "status", sid: b.sp0.id, mode: "North" }));
    await atTime("2026-12-31T12:00:30Z", () => tick(b.env));
    await atTime("2026-12-31T12:05:00Z", () => act(b.env, { kind: "special", op: "status", sid: b.sp0.id, mode: "on" }));
    a.eq(await minutes(b.env, b.db, b.p1, tag, "2026-12-31T17:59:30Z", 4), 1, "only the tonight line");
  });

  s.test("A journey that has left: Service ends can move, nothing else", async (a) => {
    const { env } = await fresh();
    const JD = "2027-01-09";
    await atTime("2027-01-02T12:00:00Z", () => act(env, { kind: "special", op: "save", name: "Festival of Life", date: JD, church: "07:00",
      ends: "22:00", closeDate: "2027-01-07", close: "18:00", spKind: "journey", north: "Bro Moses", south: "Bro Tunde" }));
    await W.loadSpecials(env);
    const jy = (await atTime("2027-01-09T06:00:00Z", () => coord(env, { op: "load" }))).specials.find((x) => x.date === JD);
    const form = (x) => Object.assign({ kind: "special", op: "save", sid: jy.id, name: jy.name, date: JD, church: "07:00", ends: "22:00",
      closeDate: "2027-01-07", close: "18:00", spKind: "journey", north: "Bro Moses", south: "Bro Tunde", bus3: 0 }, x);
    const r = await atTime("2027-01-09T15:00:00Z", () => act(env, form({ ends: "23:30" })));
    a.ok(r.ok, JSON.stringify(r));
    a.eq(r.action.words, "Festival of Life, Sat 9 Jan: service ends 23:30.");
    await W.loadSpecials(env);
    a.eq(W.specialFor(JD).ends, "23:30");
    a.eq((await atTime("2027-01-09T15:01:00Z", () => act(env, form({ ends: "23:30", church: "08:00" })))).error, "Festival of Life has departed.");
    a.eq((await atTime("2027-01-09T15:02:00Z", () => act(env, form({ ends: "23:30", north: "Bro Tunde", south: "" })))).error, "Festival of Life has departed.");
    a.eq((await atTime("2027-01-09T15:03:00Z", () => act(env, form({ ends: "23:30" })))).error, "Festival of Life has departed.", "nothing changed");
    a.eq((await atTime("2027-01-09T15:04:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "North" }))).error, "Festival of Life has departed.");
  });

  s.test("PR 307 point 1: a journey All off moves nobody and tells every phone, Bus 3's too", async (a) => {
    const { env, db } = await fresh();
    const JD = "2027-01-09";
    await atTime("2027-01-02T12:00:00Z", () => act(env, { kind: "special", op: "save", name: "Festival of Life", date: JD, church: "07:00",
      ends: "22:00", closeDate: "2027-01-07", close: "18:00", spKind: "journey", north: "Bro Moses", south: "Bro Tunde", bus3: 16 }));
    await W.loadSpecials(env);
    const jy = (await atTime("2027-01-03T12:00:00Z", () => coord(env, { op: "load" }))).specials.find((x) => x.date === JD);
    const sp = W.specialFor(JD);
    const { list } = await atTime("2027-01-03T12:00:00Z", () => W.journeyBuses(env, sp, "", ""));
    /* Bus 1 and Bus 2 with one seat each, so the third phone goes on Bus 3. */
    for (const b of list.filter((x) => x.id !== "JB3")) {
      await db.prepare("INSERT INTO bookings (sunday, route, stop_id, stop, seats, device, pid, phone, status, received, synced) VALUES (?,?,?,?,?,?,?,?,'Booked',?,0)")
        .bind(JD, b.route, b.id, "Church", b.seats - 1, "coord-fill-" + b.id, "", "", Date.now()).run();
    }
    const eps = [];
    await atTime("2027-01-03T12:00:00Z", async () => {
      for (let i = 1; i <= 3; i++) eps.push(await phone(env, db, "dev" + i, "07700 90011" + i, JD, "JC"));
    });
    const stopsOf = async () => (await atTime("2027-01-03T12:01:00Z", () => W.liveBookings(env, JD))).filter((r) => r.pid).map((r) => r.stopId).sort();
    const before = await stopsOf();
    a.ok(before.indexOf("JB3") !== -1, JSON.stringify(before));
    const r = await atTime("2027-01-03T12:05:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "all" }));
    a.ok(r.ok, JSON.stringify(r));
    for (let m = 0; m < 3; m++) await atTime(new Date(Date.parse("2027-01-03T12:05:30Z") + m * 60000).toISOString(), () => tick(env));
    a.eq(JSON.stringify(await stopsOf()), JSON.stringify(before), "nobody moved");
    for (const ep of eps) {
      a.eq((await box(env, ep)).filter((x) => /^Now on/.test(x.title)).length, 0, ep + " not told it moved");
      a.ok(/^off\|/.test(last(db, ep)), ep + " told No bus: " + last(db, ep));
    }
    const w = await atTime("2027-01-03T12:09:00Z", () => W.specialOffWords(env, db._one("SELECT * FROM push_subs WHERE endpoint=?", eps[2]), JD, "Hired"));
    a.eq(w.body, "Festival of Life is called off.");
    /* Put back on: the Bus 3 phone hears its bus again, once. */
    await atTime("2027-01-03T12:10:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "on" }));
    const b3 = eps.find((ep) => /Hired/.test(last(db, ep)));
    a.ok(b3, "a Bus 3 phone");
    a.eq(await minutes(env, db, b3, "morn|" + JD + "|Hired", "2027-01-03T12:10:30Z", 3), 0, "before its day: the morning line will tell it");
  });

  s.test("PR 307 point 2: a driver hears Not running today again after the route was put back on and he was told he drives", async (a) => {
    const { env, db } = await fresh();
    const ep = "https://push.example/d/Bro Moses";
    await db.prepare("INSERT INTO push_subs (endpoint, role, driver, made, app) VALUES (?, 'driver', ?, ?, 'driver')").bind(ep, "Bro Moses", Date.now()).run();
    const seenTags = [];
    const step = async (iso) => { await atTime(iso, () => tick(env)); seenTags.push(last(db, ep)); };
    await atTime("2027-01-03T07:30:00Z", () => act(env, { kind: "rota", sunday: SUN, set: { status: "North cancelled" } }));
    await step("2027-01-03T07:30:30Z");
    a.ok(/^off\|/.test(seenTags[0]), seenTags[0]);
    await atTime("2027-01-03T07:40:00Z", () => act(env, { kind: "rota", sunday: SUN, set: { status: "running" } }));
    for (let m = 0; m < 5; m++) await step(new Date(Date.parse("2027-01-03T07:40:30Z") + m * 60000).toISOString());
    a.ok(!/^off\|/.test(seenTags[seenTags.length - 1]), "a running line: " + seenTags.join(","));
    await atTime("2027-01-03T07:50:00Z", () => act(env, { kind: "rota", sunday: SUN, set: { status: "North cancelled" } }));
    await step("2027-01-03T07:50:30Z");
    a.ok(/^off\|/.test(seenTags[seenTags.length - 1]), "told again: " + seenTags.join(","));
    await db.prepare("UPDATE push_subs SET last='park|x' WHERE endpoint=?").bind(ep).run();
    await step("2027-01-03T07:51:30Z");
    a.eq(seenTags[seenTags.length - 1], "park|x", "not again after another alert");
  });

  return s;
}
