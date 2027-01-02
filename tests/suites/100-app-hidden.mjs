/* OPEN THE DRIVER APP, 30 November 2026. pages v1.198.0 · server w2.119.0.

   Asim: drivers switch to WhatsApp mid-run and never come back, and live
   location stops with the page. A run still open whose driving phone has
   said nothing for two minutes wakes its driver once per run: "North: Open
   the Driver App", "Live location stopped.". Start trip shows the Church
   pop-up's red line once: "Do not close or lock until Church". */

import { join } from "node:path";
import { readFileSync } from "node:fs";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday, seedBookings } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const KEY = "2026-10-18";
const T = (hhmm) => Date.parse(KEY + "T" + hhmm + ":00+01:00");
const AT = (hhmm) => KEY + "T" + hhmm + ":00+01:00";
const EP = "https://push.example/adrian";

export default async function (root) {
  const s = new Suite("open the Driver App");
  const G = installGlobals();
  const { mod: W } = await loadWorker(root);

  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    G.reset();
    await seedSunday(db, KEY);
    await seedBookings(db, KEY, [{ route: "North", stopId: "N08", stop: "Stanley Pk" }]);
    await db.prepare("INSERT INTO push_subs (endpoint, role, driver, route, made) VALUES (?, 'driver', 'Bro Adrian', 'North', ?)")
      .bind(EP, Date.now()).run();
    return { db, env };
  }
  const start = (env) => W.handleTrip(env, { trip: "t1", route: "North", driver: "Bro Adrian",
    reg: "YS70 PWE", sunday: KEY, events: [{ event: "start", at: T("09:52") }] });
  const last = (db) => db._one("SELECT last FROM push_subs WHERE endpoint=?", EP).last;
  const seen = (db, hhmm) => db.prepare("INSERT OR REPLACE INTO run_phones (trip, phone, seen) VALUES ('t1', 'ph1', ?)")
    .bind(T(hhmm)).run();

  s.test("phone quiet two minutes: woken once, with the words", async (a) => {
    const { db, env } = await fresh();
    await atTime(AT("09:52"), () => start(env));
    await seen(db, "10:10");
    await atTime(AT("10:11"), () => W.wakeAppHidden(env));
    a.eq(last(db), "", "woken while the phone was talking");
    await atTime(AT("10:12"), () => W.wakeAppHidden(env));
    a.eq(last(db), "hidden|" + KEY + "|North|t1|" + T("10:10"));
    const said = await atTime(AT("10:12"), () => W.pushWhat(env, EP));
    a.eq(said.title, "North: Open the Driver App");
    a.eq(said.body, "Live location stopped.");
    a.eq(said.url, "./#stops");
    await db.prepare("UPDATE push_subs SET last=''").run();
    await atTime(AT("10:14"), () => W.wakeAppHidden(env));
    a.eq(last(db), "", "woken twice for one quiet spell");
  });

  s.test("each time the app goes quiet, up to three a run (audit 30 Nov 2026)", async (a) => {
    const { db, env } = await fresh();
    await atTime(AT("09:52"), () => start(env));
    for (const [heard, at] of [["10:00", "10:03"], ["10:10", "10:13"], ["10:20", "10:23"]]) {
      await seen(db, heard);
      await atTime(AT(at), () => W.wakeAppHidden(env));
      a.eq(last(db), "hidden|" + KEY + "|North|t1|" + T(heard), "spell from " + heard);
    }
    await db.prepare("UPDATE push_subs SET last=''").run();
    await seen(db, "10:30");
    await atTime(AT("10:33"), () => W.wakeAppHidden(env));
    a.eq(last(db), "", "a fourth time in one run");
  });

  s.test("three a route, not three a trip: a second trip after three wakes is not woken again (audit PR 1-343)", async (a) => {
    const { db, env } = await fresh();
    for (const at of ["09:20", "09:30", "09:40"])
      await db.prepare("INSERT INTO settings (k, v) VALUES (?, '{}')").bind("apphidden:" + KEY + ":North:t0:" + T(at)).run();
    await atTime(AT("09:52"), () => start(env));
    await seen(db, "10:10");
    await atTime(AT("10:13"), () => W.wakeAppHidden(env));
    a.eq(last(db), "", "woken a fourth time on the route");
  });

  s.test("a send that reached no phone is tried again on the next sweep (audit 30 Nov 2026)", async (a) => {
    const { db, env } = await fresh();
    await atTime(AT("09:52"), () => start(env));
    await seen(db, "10:10");
    G.reset();
    /* Both tries fail (from w2.198.0 a 500 is tried once more). */
    G.reply(new Response("", { status: 500 }));
    G.reply(new Response("", { status: 500 }));
    await atTime(AT("10:12"), () => W.wakeAppHidden(env));
    /* From w2.210.0 (audit PR 313) the line stays on the phone and the
       clock pushes it again the next minute; before, it was given back
       for the next sweep. Either way it arrives once. */
    const tag = "hidden|" + KEY + "|North|t1|" + T("10:10");
    a.eq(last(db), tag, "the line kept for the push again");
    a.ok(db._one("SELECT k FROM settings WHERE k LIKE 'pr|%'"), "on the push-again list");
    const before = G.calls.length;
    await atTime(AT("10:13"), async () => { await W.pushAgain(env); await W.wakeAppHidden(env); });
    a.eq(G.calls.length - before, 1, "pushed again, once");
    a.ok(!db._one("SELECT k FROM settings WHERE k LIKE 'pr|%'"), "off the list once it took");
    a.eq(last(db), tag);
  });

  s.test("not before two minutes from Start trip, not after half an hour, not once ended", async (a) => {
    const { db, env } = await fresh();
    await atTime(AT("09:52"), () => start(env));
    await atTime(AT("09:53"), () => W.wakeAppHidden(env));
    a.eq(last(db), "", "woken a minute after Start trip");
    await seen(db, "10:00");
    await atTime(AT("10:31"), () => W.wakeAppHidden(env));
    a.eq(last(db), "", "woken half an hour late");
    const e = await fresh();
    await atTime(AT("09:52"), () => start(e.env));
    await atTime(AT("09:58"), () => W.handleTrip(e.env, { trip: "t1", route: "North", driver: "Bro Adrian",
      reg: "YS70 PWE", sunday: KEY, events: [{ event: "end", at: T("09:58"), auto: 1 }] }));
    await atTime(AT("10:00"), () => W.wakeAppHidden(e.env));
    a.eq(last(e.db), "", "woken for an ended run");
  });

  const driver = readFileSync(join(root, "index.html"), "utf8");
  s.test("the pages: one red line at Start trip and on the Church pop-up", (a) => {
    a.ok(driver.includes('<p class="church-keep" id="keepTitle">Do not close or lock until Church</p>'));
    a.ok(driver.includes("<p class=\"church-keep\">Do not close or lock until Church</p>'+"));
    a.ok(driver.includes("  tripPaint();\n  keepOpen(true);\n}"));
    a.ok(!driver.includes("Do not close until Church</p>"));
  });

  return s;
}
