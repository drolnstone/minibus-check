/* BOOKED FOR THEM. 29 November 2026. server w2.117.0.

   Asim: a coordinator books a seat for somebody, and that person's own
   Sunday Bus says so: "A seat has been booked for you", the Sunday, the
   stop, its time and the seats. Once per booking; the usual alerts follow.
   The clock is fixed in every check. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const SAT = "2026-10-10T19:00:00+01:00";
const KEY = "2026-10-11";
const PIN = "1234";
const PHONE = "07700 900748";

export default async function (root) {
  const s = new Suite("booked for them by a coordinator");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());

  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, KEY);
    await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
      .bind("Bro Asim", "Coordinator", "North", await W.pinHashOf(env, "Bro Asim", PIN)).run();
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    const pid = await W.passengerId(env, W.normalisePhone(PHONE));
    for (const [ref, p] of [["mine", pid], ["other", "pid-other"]]) {
      await db.prepare("INSERT INTO push_subs (endpoint, p256dh, auth, role, ref, pid, made, seen, fails, last) " +
                       "VALUES (?,?,?,?,?,?,?,0,0,'')")
        .bind("https://push.test/" + ref, "p", "a", "passenger", "dev-" + ref, p, Date.now()).run();
    }
    return { db, env };
  }
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", {
    method: "POST", body: JSON.stringify(Object.assign({ token: "minibusapp", action: "coord", who: "Bro Asim", pin: PIN }, body)) }), env, {});
  let n = 0;
  const act = async (env, a) => J(await post(env, { op: "act", act: Object.assign({ id: "cbook-act-" + (++n) }, a) }));
  const lastOf = (db, ref) => String((db._rows("SELECT last FROM push_subs WHERE ref=?", "dev-" + ref)[0] || {}).last || "");

  s.test("that number's phone is told, in the words of its own booking", async (a) => {
    await atTime(SAT, async () => {
      const { db, env } = await fresh();
      const made = await act(env, { kind: "booking", op: "add", sunday: KEY, stopId: "N04", seats: 2, phone: PHONE });
      a.ok(made.ok, JSON.stringify(made));
      a.eq(lastOf(db, "mine"), "cbooked|" + KEY + "|" + made.bookingId + "|2|N04");
      a.eq(lastOf(db, "other"), "", "another phone was told");
      const w = await W.pushWhat(env, "https://push.test/mine");
      /* Audit 30 Nov 2026 (Asim): the number and the Sunday in the title. */
      a.ok(/^2 seats have been booked for you for Sunday \d{1,2} [A-Z][a-z]{2}$/.test(w.title), w.title);
      a.ok(/\.$/.test(w.body), w.body);
      a.hasnt(w.body, "N04", "no stop code for passengers");
    });
  });

  s.test("once per booking: the same action again tells nobody twice", async (a) => {
    await atTime(SAT, async () => {
      const { db, env } = await fresh();
      const made = await act(env, { id: "cbook-act-same", kind: "booking", op: "add", sunday: KEY, stopId: "N04", seats: 1, phone: PHONE });
      db.prepare("UPDATE push_subs SET fails=0").run();
      const tag = lastOf(db, "mine");
      await act(env, { id: "cbook-act-same", kind: "booking", op: "add", sunday: KEY, stopId: "N04", seats: 1, phone: PHONE });
      a.eq(lastOf(db, "mine"), tag);
      a.ok(made.ok);
    });
  });

  s.test("no number, nobody told; a cancelled seat is not called booked", async (a) => {
    await atTime(SAT, async () => {
      const { db, env } = await fresh();
      const none = await act(env, { kind: "booking", op: "add", sunday: KEY, stopId: "N04", seats: 1 });
      a.ok(none.ok, JSON.stringify(none));
      a.eq(lastOf(db, "mine"), ""); a.eq(lastOf(db, "other"), "");
      const made = await act(env, { kind: "booking", op: "add", sunday: KEY, stopId: "N04", seats: 1, phone: PHONE });
      await act(env, { kind: "booking", op: "cancel", bookingId: made.bookingId });
      db.prepare("UPDATE push_subs SET last=? WHERE ref='dev-mine'").bind("cbooked|" + KEY + "|" + made.bookingId).run();
      const w = await W.pushWhat(env, "https://push.test/mine");
      a.ok(!/booked for you/.test(w.title), JSON.stringify(w));
    });
  });

  s.test("one seat says seat; the Alerts history line has seats and Sunday (audit 30 Nov 2026)", async (a) => {
    await atTime(SAT, async () => {
      const { db, env } = await fresh();
      const made = await act(env, { kind: "booking", op: "add", sunday: KEY, stopId: "N04", seats: 1, phone: PHONE });
      const w = await W.pushWhat(env, "https://push.test/mine");
      a.ok(/^1 seat has been booked for you for Sunday /.test(w.title), w.title);
      const log = (await W.cacheGet(env, "sent_log")) || [];
      const line = log.find((m) => String(m.g || "").indexOf("cbooked|") !== -1);
      a.ok(line, JSON.stringify(log));
      a.ok(/^North: 1 seat booked for Sun \d{1,2} [A-Z][a-z]{2}$/.test(line.title), line && line.title);
      a.ok(made.ok);
    });
  });

  s.test("the same booking changed again is told again", async (a) => {
    await atTime(SAT, async () => {
      const { db, env } = await fresh();
      await act(env, { kind: "booking", op: "add", sunday: KEY, stopId: "N04", seats: 1, phone: PHONE });
      const first = lastOf(db, "mine");
      await act(env, { kind: "booking", op: "add", sunday: KEY, stopId: "N04", seats: 3, phone: PHONE });
      a.ok(lastOf(db, "mine") !== first && /\|3\|N04$/.test(lastOf(db, "mine")), lastOf(db, "mine"));
    });
  });

  return s;
}
