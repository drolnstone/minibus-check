/* AUDIT PR 1 TO 304. 28 December 2026. pages v1.277.0 · server w2.199.0 · sheet v1.172.0.

   Asim: "Go". A special's time at Church changed after bookings close tells
   each booked phone "New time at <stop>" and each driver his new departure;
   refused once a run has started. The save after close says "Bookings
   closed". Two coordinators saving events at once: the second is refused, not
   lost. Driver App sign-in line silent for the event's own drivers. Event
   page "Change" reads "Edit". The clock is fixed in every check. */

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
  const s = new Suite("audit PR 1-304: new time after close, clashing saves, Edit");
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
      await db.prepare("INSERT INTO push_subs (endpoint, role, driver, made, app) VALUES (?, 'driver', ?, ?, 'driver')")
        .bind("https://push.example/d/" + who, who, Date.now()).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    return { db, env };
  }
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  const coord = (env, body, who) => post(env, Object.assign({ action: "coord", who: who || "Bro Asim", pin: PIN }, body));
  let n = 0;
  const act = (env, a, who) => coord(env, { op: "act", act: Object.assign({ id: "a304-" + (++n) }, a) }, who);
  const box = async (env, ep) => ((await W.cacheGet(env, W.coordBoxKey(ep))) || []);
  let sp0 = null;
  const save = (env, extra, who) => act(env, Object.assign({ kind: "special", op: "save", sid: sp0.id, name: sp0.name, date: sp0.date,
    church: sp0.church, closeDate: sp0.closeDate, close: sp0.close, north: "Bro Moses", south: "Bro Tunde" }, extra || {}), who);

  async function night() {
    let env, db;
    await atTime("2026-12-28T13:00:00Z", async () => {
      ({ db, env } = await fresh());
      await W.loadSpecials(env);
      sp0 = (await coord(env, { op: "load" })).specials[0];
      await save(env);
      await post(env, { action: "booking", booking: { ref: "dev1", phone: "07700 900111", date: SP, stopId: "N03", seats: 1 } });
      const pid = await W.passengerId(env, W.normalisePhone("07700 900111"));
      await db.prepare("INSERT INTO push_subs (endpoint, role, ref, pid, made) VALUES (?,'passenger','dev1',?,?)")
        .bind("https://push.example/p1", pid, Date.now()).run();
    });
    return { env, db };
  }
  const tick = (env) => W.default.scheduled({}, env, { waitUntil() {} });
  /* Pst Kehinde's phone, to see a coordinator alert land. */
  const db0push = async (env) => env.DB.prepare("INSERT INTO push_subs (endpoint, role, driver, made, app) VALUES (?, 'driver', ?, ?, 'coord')")
    .bind("https://push.example/d/Pst Kehinde", "Pst Kehinde", Date.now()).run();

  s.test("Church time changed after close: passenger and driver told once, with the new times", async (a) => {
    const { env } = await night();
    await atTime("2026-12-31T18:00:30Z", () => tick(env));
    const before = (await box(env, "https://push.example/p1")).length;
    const r = await atTime("2026-12-31T19:00:00Z", () => save(env, { church: "21:55" }));
    a.ok(r.ok, JSON.stringify(r));
    /* An edit names what changed (w2.218.0, audit of PRs 321-323); never "open now" after the close. */
    a.eq(r.action.words, "Crossover, Thu 31 Dec: at Church 21:55.");
    const p = (await box(env, "https://push.example/p1")).slice(before);
    a.eq(p.length, 1, JSON.stringify(p));
    a.ok(/^New time at /.test(p[0].title) && /^Thu 31 Dec: \d\d:\d\d\.$/.test(p[0].body), JSON.stringify(p[0]));
    const d = (await box(env, "https://push.example/d/Bro Moses")).filter((x) => /^New time/.test(x.title));
    a.eq(d.length, 1, JSON.stringify(d));
    a.ok(/^Thu 31 Dec, North\. Depart \d\d:\d\d\.$/.test(d[0].body), d[0].body);
    for (let m = 1; m <= 20; m++) await atTime(new Date(Date.parse("2026-12-31T19:00:30Z") + m * 60000).toISOString(), () => tick(env));
    a.eq((await box(env, "https://push.example/p1")).slice(before).length, 1, "not told again by the sweep");
    await atTime("2026-12-31T19:30:00Z", () => save(env, { church: "21:55" }));
    a.eq((await box(env, "https://push.example/p1")).slice(before).length, 1, "same time saved again: nothing");
  });

  s.test("Before close: the save tells nobody itself (the 18:00 line carries the time)", async (a) => {
    const { env } = await night();
    await atTime("2026-12-31T12:00:00Z", () => save(env, { church: "21:55" }));
    a.eq((await box(env, "https://push.example/p1")).filter((x) => /^New time/.test(x.title)).length, 0);
    a.eq((await box(env, "https://push.example/d/Bro Moses")).filter((x) => /^New time/.test(x.title)).length, 0);
  });

  s.test("Run started: the time at Church cannot change", async (a) => {
    const { env } = await night();
    await atTime("2026-12-31T20:17:00Z", async () => post(env, { action: "trip", key: await W.keyFor(env, "Bro Moses"),
      trip: { trip: "n-sp", route: "North", driver: "Bro Moses", reg: "YS70 PWE", sunday: SP, events: [{ at: Date.now(), event: "start" }] } }));
    const r = await atTime("2026-12-31T20:20:00Z", () => save(env, { church: "21:55" }));
    a.eq(r.ok, false); a.eq(r.error, "The North run has started.");
  });

  s.test("Two coordinators at once: the later save is refused and says who, nothing lost", async (a) => {
    const { env, db } = await night();
    const orig = env.DB.batch.bind(env.DB);
    let raced = false;
    env.DB.batch = async (st) => {
      if (!raced) {
        raced = true;
        await atTime("2026-12-31T10:00:00Z", () => act(env, { kind: "special", op: "addstop", sid: sp0.id, route: "North", after: "", stop: "Tesco", where: "", time: "" }, "Pst Kehinde"));
      }
      return orig(st);
    };
    const r = await atTime("2026-12-31T10:00:00Z", () => save(env, { church: "21:40" }));
    env.DB.batch = orig;
    a.eq(r.ok, false, JSON.stringify(r));
    a.eq(r.error, "Changed by Pst Kehinde just now. Try again.");
    const sp = (await atTime("2026-12-31T10:01:00Z", () => coord(env, { op: "load" }))).specials[0];
    a.eq(sp.church, "21:25"); a.eq(sp.stops.length, 1, "Pst Kehinde's stop kept");
    a.eq(db._rows("SELECT id FROM coord_actions WHERE kind='special' AND words LIKE '%21:40%'").length, 0, "no record of the refused one");
    const again = await atTime("2026-12-31T10:02:00Z", () => save(env, { church: "21:40" }));
    a.ok(again.ok, "tried again: saved");
  });

  /* ---- What the grid found (tests/grid/grid.mjs), each fixed. ---- */
  const tripAt = (env, who, rt, day, ev, iso) => atTime(iso, async () => post(env, { action: "trip", key: await W.keyFor(env, who),
    trip: { trip: "t-" + rt, route: rt, driver: who, reg: rt === "North" ? "YS70 PWE" : "NH56 FWP", sunday: day, events: [{ at: Date.now(), event: ev }] } }));

  s.test("Grid: a seat on a special event can be cancelled by a coordinator", async (a) => {
    const { env, db } = await night();
    const b = db._one("SELECT id FROM bookings WHERE sunday=? AND lower(status)<>'cancelled'", SP);
    const r = await atTime("2026-12-31T19:00:00Z", () => act(env, { kind: "booking", op: "cancel", bookingId: b.id }));
    a.ok(r.ok, JSON.stringify(r));
  });

  s.test("Grid: a special route cannot be called off once its run is over; a seat cannot be added", async (a) => {
    const { env } = await night();
    await tripAt(env, "Bro Moses", "North", SP, "start", "2026-12-31T20:17:00Z");
    await tripAt(env, "Bro Moses", "North", SP, "end", "2026-12-31T21:20:00Z");
    const r = await atTime("2026-12-31T21:40:00Z", () => act(env, { kind: "special", op: "status", sid: sp0.id, mode: "North" }));
    a.eq(r.error, "The North run is over.");
    const r2 = await atTime("2026-12-31T21:41:00Z", () => act(env, { kind: "booking", op: "add", sunday: SP, stopId: "N01", seats: 1, phone: "07700 900115" }));
    a.eq(r2.error, "The North run is over.");
  });

  s.test("Grid: a Sunday route cannot be called off once its run is over", async (a) => {
    const { env } = await night();
    await tripAt(env, "Bro Moses", "North", SUN, "start", "2027-01-03T09:50:00Z");
    await tripAt(env, "Bro Moses", "North", SUN, "end", "2027-01-03T10:55:00Z");
    const r = await atTime("2027-01-03T14:30:00Z", () => act(env, { kind: "rota", sunday: SUN, set: { status: "North cancelled" } }));
    a.eq(r.error, "The North run is over.");
    const r2 = await atTime("2027-01-03T14:30:00Z", () => act(env, { kind: "rota", sunday: SUN, set: { status: "South cancelled" } }));
    a.ok(r2.ok, "South never ran: still allowed");
  });

  s.test("Grid: a journey cannot be changed once it has departed", async (a) => {
    const { env } = await night();
    const JD = "2027-01-09";
    await atTime("2027-01-02T12:00:00Z", () => act(env, { kind: "special", op: "save", name: "Festival of Life", date: JD, church: "07:00",
      ends: "22:00", closeDate: "2027-01-07", close: "18:00", spKind: "journey", north: "Bro Moses", south: "Bro Tunde" }));
    await W.loadSpecials(env);
    const jy = (await atTime("2027-01-09T06:00:00Z", () => coord(env, { op: "load" }))).specials.find((x) => x.date === JD);
    const r = await atTime("2027-01-09T08:00:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "North" }));
    a.eq(r.error, "Festival of Life has departed.");
    const r2 = await atTime("2027-01-09T06:30:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "North" }));
    a.ok(r2.ok, "before it leaves: allowed");
  });

  s.test("Journey: Bus 1 called off moves its passengers to Bus 2 while it has room, each told once (Asim, 28 Dec)", async (a) => {
    const { env, db } = await night();
    const JD = "2027-01-09";
    await atTime("2027-01-02T12:00:00Z", () => act(env, { kind: "special", op: "save", name: "Festival of Life", date: JD, church: "07:00",
      ends: "22:00", closeDate: "2027-01-07", close: "18:00", spKind: "journey", north: "Bro Moses", south: "Bro Tunde" }));
    await W.loadSpecials(env);
    const jy = (await atTime("2027-01-03T12:00:00Z", () => coord(env, { op: "load" }))).specials.find((x) => x.date === JD);
    const phones = ["07700 900111", "07700 900222"];
    await atTime("2027-01-03T12:00:00Z", async () => {
      await post(env, { action: "booking", booking: { ref: "dev1", phone: phones[0], date: JD, stopId: "JC", seats: 2 } });
      await post(env, { action: "booking", booking: { ref: "dev2", phone: phones[1], date: JD, stopId: "JC", seats: 1 } });
      const pid2 = await W.passengerId(env, W.normalisePhone(phones[1]));
      await db.prepare("INSERT INTO push_subs (endpoint, role, ref, pid, made) VALUES (?,'passenger','dev2',?,?)")
        .bind("https://push.example/p2", pid2, Date.now()).run();
    });
    const sp = W.specialFor(JD);
    const { list } = await atTime("2027-01-03T12:00:00Z", () => W.journeyBuses(env, sp, "", ""));
    const b2 = list.find((b) => b.id === "JB2");
    a.ok(b2 && b2.seats > 2, JSON.stringify(list));
    /* Bus 2 with room for two only. */
    await db.prepare("INSERT INTO bookings (sunday, route, stop_id, stop, seats, device, pid, phone, status, received, synced) VALUES (?,?,?,?,?,?,?,?,'Booked',?,0)")
      .bind(JD, "South", "JB2", "Church", b2.seats - 2, "coord-fill", "", "", Date.now()).run();
    const r = await atTime("2027-01-03T12:05:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "North" }));
    a.ok(r.ok, JSON.stringify(r));
    const rows = await atTime("2027-01-03T12:05:00Z", () => W.liveBookings(env, JD));
    const pid1 = await W.passengerId(env, W.normalisePhone(phones[0]));
    const pid2 = await W.passengerId(env, W.normalisePhone(phones[1]));
    a.eq(rows.find((x) => x.pid === pid1).stopId, "JB2", "first booked moves");
    a.eq(rows.find((x) => x.pid === pid2).stopId, "JB1", "no room left: stays, told No bus");
    const p1 = (await box(env, "https://push.example/p1")).filter((x) => /Now on Bus 2/.test(x.title));
    a.eq(p1.length, 1, JSON.stringify(p1));
    a.eq(p1[0].body, "Festival of Life, Sat 9 Jan. Bus 1 is not running.");
    a.eq((await box(env, "https://push.example/p2")).filter((x) => /Now on/.test(x.title)).length, 0);
    /* Put back and called off again: nobody moved twice, nobody told twice. */
    await atTime("2027-01-03T12:10:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "on" }));
    await atTime("2027-01-03T12:15:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "North" }));
    a.eq((await box(env, "https://push.example/p1")).filter((x) => /Now on Bus 2/.test(x.title)).length, 1, "once");
  });

  s.test("Grid: Your bus today is not sent again after another alert reaches the phone", async (a) => {
    const { env, db } = await night();
    await atTime("2027-01-02T12:00:00Z", () => post(env, { action: "booking", booking: { ref: "dev1", phone: "07700 900111", date: SUN, stopId: "N03", seats: 1 } }));
    await atTime("2027-01-03T07:00:30Z", () => tick(env));
    const n0 = (await box(env, "https://push.example/p1")).length;
    const last0 = db._one("SELECT last FROM push_subs WHERE endpoint=?", "https://push.example/p1").last;
    a.ok(/^morn\|/.test(last0), last0);
    await db.prepare("UPDATE push_subs SET last='plan|x' WHERE endpoint=?").bind("https://push.example/p1").run();
    await atTime("2027-01-03T07:01:30Z", () => tick(env));
    a.eq(db._one("SELECT last FROM push_subs WHERE endpoint=?", "https://push.example/p1").last, "plan|x", "not woken again");
    a.eq((await box(env, "https://push.example/p1")).length, n0);
  });

  s.test("Grid: a cover request reaches the coordinators within ten minutes when the sheet has not told them", async (a) => {
    const { env } = await night();
    await db0push(env);
    const r = await atTime("2027-01-01T10:00:00Z", async () => J(await W.handleRotaRequest(env, { id: "rq-g1", date: SUN, driver: "Bro Moses", type: "Request cover", reason: "Away", coverBy: "Bro Tunde" })));
    a.ok(r.ok, JSON.stringify(r));
    await atTime("2027-01-01T10:05:00Z", () => tick(env));
    a.eq((await box(env, "https://push.example/d/Pst Kehinde")).filter((x) => /Rota request/.test(x.title)).length, 0, "not before ten minutes");
    await atTime("2027-01-01T10:10:30Z", () => tick(env));
    const got = (await box(env, "https://push.example/d/Pst Kehinde")).filter((x) => /Rota request/.test(x.title));
    a.eq(got.length, 1, JSON.stringify(got));
    a.eq(got[0].title, "Rota request from Bro Moses");
    a.eq(got[0].body, "Request cover for Sunday 3 January.");
    await atTime("2027-01-01T10:20:30Z", () => tick(env));
    a.eq((await box(env, "https://push.example/d/Pst Kehinde")).filter((x) => /Rota request/.test(x.title)).length, 1, "once");
  });

  s.test("Grid: a cover request the sheet has already told is not sent again", async (a) => {
    const { env } = await night();
    await db0push(env);
    await atTime("2027-01-01T10:00:00Z", async () => {
      await W.handleRotaRequest(env, { id: "rq-g2", date: SUN, driver: "Bro Moses", type: "Request cover", reason: "Away", coverBy: "Bro Tunde" });
      await W.handleCoordAlert(env, { alert: { id: "req|rq-g2", kind: "request", title: "Rota request from Bro Moses", body: "Cover for Sunday 3 January.", not: ["Bro Moses"] } });
    });
    const n0 = (await box(env, "https://push.example/d/Pst Kehinde")).length;
    await atTime("2027-01-01T10:15:30Z", () => tick(env));
    a.eq((await box(env, "https://push.example/d/Pst Kehinde")).length, n0);
  });

  s.test("Grid: after 12:00 a Trip 2 still out can be messaged", async (a) => {
    const { env } = await night();
    await atTime("2027-01-02T12:00:00Z", () => post(env, { action: "booking", booking: { ref: "dev1", phone: "07700 900111", date: SUN, stopId: "N03", seats: 1 } }));
    await tripAt(env, "Bro Moses", "North", SUN, "start", "2027-01-03T11:40:00Z");
    const r = await atTime("2027-01-03T12:20:00Z", () => act(env, { kind: "message", text: "Five minutes.", to: ["booked"], route: "North" }));
    a.ok(r.ok, JSON.stringify(r));
    a.eq(r.action.sunday, SUN);
    a.eq(r.message.phones, 1);
  });

  const fs = await import("node:fs");
  const page = fs.readFileSync(join(root, "index.html"), "utf8");
  const cpage = fs.readFileSync(join(root, "coord", "index.html"), "utf8");
  s.test("Driver App: the event's line is silent for its own drivers", (a) => {
    a.ok(/if\(\(sameName\(ev\.north,me\) && stt!=="north cancelled"\) \|\| \(sameName\(ev\.south,me\) && stt!=="south cancelled"\)\) return;/.test(page));
  });
  s.test("Coordinator App: the whole event's button reads Edit", (a) => {
    a.ok(cpage.indexOf('wide("spedit", "Edit")') !== -1);
    a.ok(cpage.indexOf('wide("spedit", "Change")') === -1);
    a.ok(cpage.indexOf('title: sp ? "Edit" : "New special service"') !== -1);
  });
  return s;
}
