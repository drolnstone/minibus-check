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

  s.test("Church time changed after close: passenger and driver told once, with the new times", async (a) => {
    const { env } = await night();
    await atTime("2026-12-31T18:00:30Z", () => tick(env));
    const before = (await box(env, "https://push.example/p1")).length;
    const r = await atTime("2026-12-31T19:00:00Z", () => save(env, { church: "21:55" }));
    a.ok(r.ok, JSON.stringify(r));
    a.eq(r.action.words, "Crossover, Thu 31 Dec, at Church 21:55. Bookings closed.");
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
