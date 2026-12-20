/* "YOU ARE DRIVING ON SUNDAY". 29 November 2026. server w2.118.0.

   Asim (agreed 27 Nov, go 29 Nov): every Wednesday from 18:00 London, each
   driver on the rota for the coming Sunday is told once: Driver App, else
   email. His route, vehicle check time and departure time, as Sunday's
   "You are driving today". The clock is fixed in every check. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const WED = "2026-12-02T18:05:00Z";
const KEY = "2026-12-06";
const PIN = "1234";

export default async function (root) {
  const s = new Suite("Wednesday duty alert");
  installGlobals();
  const { mod: W } = await loadWorker(root);

  async function fresh(over, people) {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, KEY, Object.assign({ north: "Bro Adrian", south: "Bro Asim" }, over || {}));
    for (const d of (people || [["Bro Asim", "Coordinator", 1], ["Bro Adrian", "Driver", 1], ["Bro Moses", "Driver", 1]])) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,?,?)")
        .bind(d[0], d[1], "North", d[2], await W.pinHashOf(env, d[0], PIN)).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    for (const n of ["Bro Adrian", "Bro Moses"]) {
      await db.prepare("INSERT INTO push_subs (endpoint, p256dh, auth, role, ref, pid, driver, route, made) VALUES (?,?,?,?,?,?,?,?,?)")
        .bind("https://push.test/" + n.split(" ")[1], "p", "a", "driver", "", "", n, "North", Date.now()).run();
    }
    return { db, env };
  }
  const box = async (env, who) => ((await W.cacheGet(env, W.coordBoxKey("https://push.test/" + who))) || []);
  const mails = (db) => db._rows("SELECT body FROM coord_actions WHERE kind='mail'").map((r) => JSON.parse(r.body));

  s.test("Wed 18:05: each Sunday driver told route, check and departure; no phone, an email", async (a) => {
    await atTime(WED, async () => {
      const { db, env } = await fresh();
      await W.sweeps(env);
      const b = await box(env, "Adrian");
      a.eq(b.length, 1, JSON.stringify(b));
      a.eq(b[0].title, "You are driving on Sunday");
      a.eq(b[0].body, "North. Vehicle check 09:32. Depart 09:52.");
      a.eq((await box(env, "Moses")).length, 0, "a driver not on the rota was told");
      const m = mails(db);
      a.eq(m.length, 1, JSON.stringify(m));
      a.eq(m[0].names.join(","), "Bro Asim");
      a.eq(m[0].title, "You are driving on Sunday");
      a.eq(m[0].body, "South. Vehicle check 09:51. Depart 10:21.");
    });
  });

  s.test("once: a later sweep that evening tells nobody again", async (a) => {
    const { db, env } = await atTime(WED, async () => { const f = await fresh(); await W.sweeps(f.env); return f; });
    await atTime("2026-12-02T19:30:00Z", async () => { await W.sweeps(env); });
    a.eq((await box(env, "Adrian")).length, 1);
    a.eq(mails(db).length, 1);
  });

  s.test("not before 18:00, not after 21:00, not on another day", async (a) => {
    for (const t of ["2026-12-02T17:55:00Z", "2026-12-02T21:05:00Z", "2026-12-01T18:05:00Z", "2026-12-03T18:05:00Z"]) {
      await atTime(t, async () => {
        const { db, env } = await fresh();
        await W.sweeps(env);
        a.eq((await box(env, "Adrian")).length, 0, t);
        a.eq(mails(db).length, 0, t);
      });
    }
  });

  s.test("the cover is told, not the rostered driver; a route called off tells nobody", async (a) => {
    await atTime(WED, async () => {
      const { db, env } = await fresh({ northCover: "Bro Moses", status: "South cancelled" });
      await W.sweeps(env);
      a.eq((await box(env, "Adrian")).length, 0);
      const b = await box(env, "Moses");
      a.eq(b.length, 1);
      a.eq(b[0].body, "North. Vehicle check 09:32. Depart 09:52.");
      a.eq(mails(db).length, 0, JSON.stringify(mails(db)));
    });
  });

  s.test("a driver who is not active is not told", async (a) => {
    await atTime(WED, async () => {
      const { db, env } = await fresh({}, [["Bro Asim", "Coordinator", 0], ["Bro Adrian", "Driver", 1]]);
      await W.sweeps(env);
      a.eq((await box(env, "Adrian")).length, 1);
      a.eq(mails(db).length, 0);
    });
  });

  s.test("What went out shows the words a driver's phone was shown (w2.141.0)", async (a) => {
    await atTime(WED, async () => {
      const { db, env } = await fresh();
      await db.prepare("UPDATE push_subs SET last=? WHERE driver='Bro Adrian'").bind("duty|" + KEY + "|North").run();
      await W.sentNote(env, { g: "d|" + W.sentGroup("duty|" + KEY + "|North"), title: "North: You are driving today", who: ["Bro Adrian"] });
      await W.sentWordsFor(env, "https://push.test/Adrian", { tag: "duty", title: "You are driving today", body: "North. Two trips. Depart 09:50." });
      const line = (await W.sentList(env)).find((m) => m.title === "North: You are driving today");
      a.eq(line && line.words, "North. Two trips. Depart 09:50.");
      await W.sentWordsFor(env, "https://push.test/Adrian", { tag: "end", body: "Nothing outstanding." });
      a.eq((await W.sentList(env)).find((m) => m.title === "North: You are driving today").words, "North. Two trips. Depart 09:50.");
    });
  });

  s.test("a passenger phone's words go on its line too (w2.143.0)", async (a) => {
    await atTime(WED, async () => {
      const { db, env } = await fresh();
      await db.prepare("INSERT INTO push_subs (endpoint, p256dh, auth, role, ref, pid, driver, route, made, last) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .bind("https://push.test/rider", "p", "a", "passenger", "", "pid1", "", "", Date.now(), "morn|" + KEY + "|North").run();
      await W.sentNote(env, { g: "p|" + W.sentGroup("morn|" + KEY, { route: "North" }), title: "North: Your bus today", phones: 1 });
      await W.sentWordsFor(env, "https://push.test/rider", { tag: "morn", body: "Bedford Road, 10:37." });
      a.eq((await W.sentList(env)).find((m) => m.title === "North: Your bus today").words, "Bedford Road, 10:37.");
    });
  });

  return s;
}
