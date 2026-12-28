/* INDEPENDENT AUDIT PR 1-302. 28 December 2026. pages v1.276.0 · server w2.197.0 · sheet v1.172.0.

   Asim: "Do all findings". A special's drop-off is still reminded after a
   Nobody there; a Nobody there on the other route's run (a moved stop) is
   seen; the Driver App's board carries the routes called off; the sheet
   watches a special's "Your bus tonight" as it watches 07:00; a seat a
   coordinator adds after close is told to the driver. The clock is fixed in
   every check. */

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
  const s = new Suite("audit PR 1-302: drop-off after Nobody there, moved stop, called off, night watch, seat added");
  const G = installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());

  async function fresh(sun) {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, sun || SUN, { north: "Bro Moses", south: "Bro Tunde" });
    await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
      .bind("Bro Asim", "Coordinator", "North", await W.pinHashOf(env, "Bro Asim", PIN)).run();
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
  const coord = (env, body) => post(env, Object.assign({ action: "coord", who: "Bro Asim", pin: PIN }, body));
  let n = 0;
  const act = (env, a) => coord(env, { op: "act", act: Object.assign({ id: "a302-" + (++n) }, a) });
  const book = (env, ref, phone, b) => post(env, { action: "booking", booking: Object.assign({ ref, phone }, b) });
  async function passenger(env, db, ref, phone, ep) {
    const pid = await W.passengerId(env, W.normalisePhone(phone));
    await db.prepare("INSERT INTO push_subs (endpoint, role, ref, pid, made) VALUES (?,'passenger',?,?,?)").bind(ep, ref, pid, Date.now()).run();
  }
  const lastOf = (db, ep) => db._one("SELECT last FROM push_subs WHERE endpoint=?", ep).last;
  const tripPost = async (env, who, route, tid, day, ev) => post(env, { action: "trip", key: await W.keyFor(env, who),
    trip: { trip: tid, route, driver: who, reg: route === "North" ? "YS70 PWE" : "NH56 FWP", sunday: day,
            events: [Object.assign({ at: Date.now() }, ev)] } });
  async function named(env) {
    await W.loadSpecials(env);
    const sp = (await coord(env, { op: "load" })).specials[0];
    await act(env, { kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.date, church: sp.church,
                     closeDate: sp.closeDate, close: sp.close, north: "Bro Moses", south: "Bro Tunde" });
  }
  const box = async (env, who) => ((await W.cacheGet(env, W.coordBoxKey("https://push.example/d/" + who))) || []);

  const fs = await import("node:fs");
  const page = fs.readFileSync(join(root, "index.html"), "utf8");
  const gs = fs.readFileSync(join(root, "Code.gs"), "utf8");

  s.test("Crossover: a drop-off marked Nobody there is still reminded of the bus home", async (a) => {
    let env, db;
    await atTime("2026-12-28T13:00:00Z", async () => {
      ({ db, env } = await fresh());
      await named(env);
      a.ok((await book(env, "dev1", "07700 900111", { date: SP, stopId: "N03", seats: 1, home: true })).ok);
      a.ok((await book(env, "dev2", "07700 900112", { date: SP, stopId: "N05", seats: 1 })).ok);
      await passenger(env, db, "dev1", "07700 900111", "https://push.example/p1");
      await passenger(env, db, "dev2", "07700 900112", "https://push.example/p2");
    });
    await atTime("2026-12-31T20:17:00Z", () => tripPost(env, "Bro Moses", "North", "x-n", SP, { event: "start" }));
    await atTime("2026-12-31T20:50:00Z", () => tripPost(env, "Bro Moses", "North", "x-n", SP, { event: "empty", stopId: "N03" }));
    await db.prepare("UPDATE push_subs SET last=''").run();
    await atTime("2027-01-01T00:00:30Z", () => W.wakeAfterService(env));
    a.eq(lastOf(db, "https://push.example/p1"), "after|" + SP + "|North", "drop-off told");
    a.eq(lastOf(db, "https://push.example/p2"), "", "no drop-off: not told");
  });

  s.test("Sunday: a stop moved to the other route and marked Nobody there on that run is not reminded", async (a) => {
    let env, db;
    await atTime("2026-12-29T10:00:00Z", async () => {
      ({ db, env } = await fresh());
      await W.loadSpecials(env);
      a.ok((await book(env, "dev1", "07700 900111", { date: SUN, stopId: "S02", seats: 1 })).ok);
      a.ok((await book(env, "dev2", "07700 900112", { date: SUN, stopId: "S03", seats: 1 })).ok);
      await passenger(env, db, "dev1", "07700 900111", "https://push.example/p1");
      await passenger(env, db, "dev2", "07700 900112", "https://push.example/p2");
    });
    const mv = await atTime("2027-01-02T10:00:00Z", () => act(env, { kind: "stopmove", op: "move", stopId: "S02", after: "N03", time: "10:27" }));
    a.ok(mv.ok, JSON.stringify(mv));
    await atTime("2027-01-03T09:50:00Z", async () => {
      a.ok((await tripPost(env, "Bro Moses", "North", "m-n", SUN, { event: "start" })).ok);
      a.ok((await tripPost(env, "Bro Tunde", "South", "m-s", SUN, { event: "start" })).ok);
    });
    const e = await atTime("2027-01-03T10:28:00Z", () => tripPost(env, "Bro Moses", "North", "m-n", SUN, { event: "empty", stopId: "S02" }));
    a.ok(e.ok, JSON.stringify(e));
    await db.prepare("UPDATE push_subs SET last=''").run();
    await atTime("2027-01-03T13:00:30Z", () => W.wakeAfterService(env));
    a.eq(lastOf(db, "https://push.example/p1"), "", "Nobody there on the North run: not told");
    a.eq(lastOf(db, "https://push.example/p2"), "after|" + SUN + "|South", "the other South stop: told");
  });

  s.test("Driver App board: the routes called off on the run day, for every driver", async (a) => {
    let env;
    await atTime("2026-12-29T10:00:00Z", async () => {
      ({ env } = await fresh());
      await W.loadSpecials(env);
      await env.DB.prepare("UPDATE rota SET status='South cancelled' WHERE sunday=?").bind(SUN).run();
    });
    const b = await atTime("2027-01-03T09:00:00Z", () => W.boardPayload(env, "North", "", "Bro Asim"));
    a.eq((b.off || []).join(","), "South"); a.eq(b.offDay, SUN);
    a.ok(/tripOffDay===runDayKey\(\) && tripOffRoutes\.indexOf\(route\)!==-1\) return true;/.test(page), "app reads it");
    a.ok(/if\(Array\.isArray\(out\.off\)\)\{ tripOffRoutes = out\.off;/.test(page), "app keeps it");
  });

  s.test("Sheet watch: a special's message at close, due and sent, reported to the sheet", async (a) => {
    let env;
    await atTime("2026-12-28T13:00:00Z", async () => { ({ env } = await fresh()); await named(env); });
    const before = await atTime("2026-12-31T18:05:00Z", () => W.morningSeen(env));
    a.ok(before.night, "tonight reported"); a.eq(before.night.key, SP); a.eq(before.night.sent, false);
    a.eq(new Date(before.night.due).toISOString(), "2026-12-31T18:00:00.000Z"); a.eq(before.night.word, "tonight");
    await atTime("2026-12-31T18:00:30Z", () => W.wakeSpecialPassengers(env));
    const after = await atTime("2026-12-31T18:05:00Z", () => W.morningSeen(env));
    a.eq(after.night.sent, true);
    const other = await atTime("2026-12-30T18:05:00Z", () => W.morningSeen(env));
    a.ok(!other.night, "not on another day");
    a.ok(/function nightWatch\(\)/.test(gs) && /try \{ nightWatch\(\); \} catch \(err\) \{\}/.test(gs), "sheet watches it");
    a.ok(/id: "night\|" \+ n\.key/.test(gs) && /props\.setProperty\("nightAlarm", n\.key\)/.test(gs), "once");
  });

  s.test("A seat added by a coordinator after close: the driver told, once; not before close", async (a) => {
    let env;
    await atTime("2026-12-28T13:00:00Z", async () => { ({ env } = await fresh()); await named(env); });
    await atTime("2026-12-31T17:00:00Z", () => act(env, { kind: "booking", op: "add", sunday: SP, stopId: "N03", seats: 1, phone: "07700 900111" }));
    a.ok(!(await box(env, "Bro Moses")).some((x) => /added/.test(x.title)), "open: not told");
    const r = await atTime("2026-12-31T19:00:00Z", () => act(env, { kind: "booking", op: "add", sunday: SP, stopId: "N01", seats: 2, phone: "07700 900112" }));
    a.ok(r.ok, JSON.stringify(r));
    const m = (await box(env, "Bro Moses")).filter((x) => /added/.test(x.title));
    a.eq(m.length, 1, JSON.stringify(m));
    a.ok(/: 2 seats added$/.test(m[0].title), m[0].title);
    a.eq(m[0].body, "North. 3 booked.");
    a.has(m[0].url, "#stops");
    a.ok(!(await box(env, "Bro Tunde")).some((x) => /added/.test(x.title)), "other route: not told");
  });

  s.test("Sunday: a seat added after 07:00 told to the rota driver; between 06:00 and 07:00 left to his 07:00 line", async (a) => {
    let env;
    await atTime("2026-12-29T10:00:00Z", async () => { ({ env } = await fresh()); await W.loadSpecials(env); });
    await atTime("2027-01-03T06:30:00Z", () => act(env, { kind: "booking", op: "add", sunday: SUN, stopId: "S02", seats: 1, phone: "07700 900111" }));
    a.eq((await box(env, "Bro Tunde")).length, 0, "before 07:00");
    await atTime("2027-01-03T08:00:00Z", () => act(env, { kind: "booking", op: "add", sunday: SUN, stopId: "S03", seats: 1, phone: "07700 900112" }));
    const m = await box(env, "Bro Tunde");
    a.eq(m.length, 1, JSON.stringify(m));
    a.eq(m[0].body, "South. 2 booked.");
  });

  return s;
}
