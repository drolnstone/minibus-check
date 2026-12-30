/* THE DRIVER APP FAULTS FIXED IN v1.74.9 AND v1.74.10, AS TESTS ON THE REAL PAGE.

   Each test drives the page the way a Sunday would and asserts what the
   driver should get. Run against v1.74.8 they must fail; against v1.74.9
   they must pass; and against v1.74.9 with any one fix taken back out, the
   test for that fix must fail again.

     node tests/browser/driver-app.mjs [T1,T2,...]          */
import { phone, done, SAMPLE, realRows, KEY } from "./lib.mjs";

const ONLY = (process.argv[2] || "").split(",").filter(Boolean);
const want = (id) => !ONLY.length || ONLY.includes(id);
const results = [];
function check(id, name, ok, detail) {
  results.push({ id, name, ok: !!ok });
  console.log((ok ? "  ✓ " : "  ✗ ") + id + "  " + name + (ok ? "" : "   [" + detail + "]"));
}
const T = (hm) => Date.parse("2026-09-27T" + hm + ":00+01:00");
const okCheck = (reg = "NH56 FWP", who = SAMPLE) => ({ [reg]: { state: "ok", at: T("09:40"), driver: who, id: "c1" } });
const CHURCH = { lat: 53.424169, lng: -2.936799, acc: 10, speed: 0 };
const AWAY = { lat: 53.463563, lng: -2.959062, acc: 10, speed: 0 };
const MOVING = { lat: 53.44, lng: -2.95, acc: 8, speed: 11 };
const STILL = { lat: 53.44, lng: -2.95, acc: 8, speed: 0 };

async function startRun(me, clock = "10:04") {
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.toStops(); await me.close();
  await me.jump(1);
  await me.click("Start trip · NH56 FWP", "#s-stops"); await me.wait(1300); await me.close();
}
async function tap(me, kind, id) {
  return me.pg.evaluate(([k, i]) => {
    const b = [...document.querySelectorAll('[data-triptap="' + i + '"][data-tripkind="' + k + '"]')].find(x => x.offsetParent);
    if (b && !b.disabled) { b.click(); return true; }
    /* From v1.163.0 a live run has no row buttons: the pop-up marks a stop. */
    const pick = () => { const box = document.getElementById("pickModal");
      const p = box && box.classList.contains("is-on") && box.querySelector('[data-pick="' + k + '"]');
      return p && !p.disabled ? p : null; };
    if (!pick()) { const r = document.querySelector('[data-pickopen="' + i + '"]'); if (r) r.click(); }
    const p = pick();
    if (p) { p.click(); return true; } return false;
  }, [kind, id]);
}
async function moveFor(me, secs) { for (let i = 0; i < secs * 2; i++) { await me.emit(MOVING); await me.wait(500); } }
async function stopFor(me, secs) { for (let i = 0; i < secs * 2; i++) { await me.emit(STILL); await me.wait(500); } }
const buttons = (me) => me.pg.$$eval("#s-stops button, #footbar button", bs => bs.filter(x => x.offsetParent).map(x => x.textContent.trim()));

/* T1 — the moving lock survives leaving Stops and coming back */
if (want("T1")) {
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world: { checks: okCheck() } });
  await startRun(me);
  await me.clickId("stopsBack");
  await me.click("Stops and bookings", "#s-hub"); await me.wait(1500); await me.close();
  const live = await me.liveWatches();
  await moveFor(me, 6);
  const banner = await me.text("#tripMoving");
  const disabled = await me.pg.$$eval("[data-triptap]", bs => bs.filter(b => b.offsetParent).every(b => b.disabled));
  /* No moving line on the live line from v1.164.0 (Asim): it has no stop buttons. */
  check("T1", "moving lock and speed watch come back with Stops and bookings", live === 1 && banner === "" && disabled,
        "watches " + live + ", banner '" + banner + "', all stop buttons disabled " + disabled);
  await me.ctx.close();
}

/* No bar at the bottom: from v1.106.0 that is what a live run of his own looks like. */
const footGone = (me) => me.pg.$eval("#footbar", b => getComputedStyle(b).display === "none").catch(() => false);

/* T2 — v1.163.0 (Asim, 15 Nov 2026). No reopen button: the fence ends the
   run only once every booked stop is marked, and then after 1 minute inside. */
if (want("T2")) {
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world: { checks: okCheck() } });
  await startRun(me);
  await me.jump(20); await me.emit(AWAY); await me.wait(500);
  await me.jump(30); await me.emit(CHURCH); await me.wait(500);
  await me.jump(4); await me.emit(CHURCH); await me.wait(1500);
  const held = !/Trip finished/.test(await me.text("#stopsBody"));
  await me.ctx.close();
  const you = await phone({ clock: "2026-09-27T10:03:00+01:00", world: { checks: okCheck(), counts: { North: {}, South: {} } } });
  await startRun(you);
  await you.jump(20); await you.emit(AWAY); await you.wait(500);
  await you.jump(30); await you.emit(CHURCH); await you.wait(500);
  const early = !/Trip finished/.test(await you.text("#stopsBody"));
  await you.jump(1); await you.emit(CHURCH); await you.wait(1500);
  const text = await you.text("#stopsBody");
  const ended = /Trip finished/.test(text) && /Ended automatically, back at Church\./.test(text);
  const noReopen = !(await buttons(you)).some(b => /reopen/i.test(b));
  check("T2", "the fence waits for every booked stop, then ends the run after 1 minute inside, with no reopen button",
        held && early && ended && noReopen, "held with stops unmarked " + held + ", not at once " + early + ", ended " + ended + ", no reopen " + noReopen);
  await you.ctx.close();
}

/* T2b — opened fresh after the automatic end: still finished, no reopen. */
if (want("T2b")) {
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world: { checks: okCheck(), counts: { North: {}, South: {} } } });
  await startRun(me);
  await me.jump(20); await me.emit(AWAY); await me.wait(500);
  await me.jump(30); await me.emit(CHURCH); await me.wait(500);
  await me.jump(4); await me.emit(CHURCH); await me.wait(1500);
  const ended = /Trip finished/.test(await me.text("#stopsBody"));
  await me.jump(3);
  await me.load(); await me.close(["howDone"]);
  await me.toStops(); await me.close();
  const still = /Trip finished/.test(await me.text("#stopsBody"));
  const noReopen = !(await buttons(me)).some(b => /reopen/i.test(b));
  check("T2b", "opened fresh after the automatic end, the run is still finished and there is no reopen button",
        ended && still && noReopen, "ended " + ended + ", still finished " + still + ", no reopen " + noReopen);
  await me.ctx.close();
}

/* T2c — a driver covering at short notice still sees his own finished run
   after the app is opened fresh. */
if (want("T2c")) {
  const rows = realRows(rs => { rs.find(r => r.date === KEY).primary = "Bro Adrian"; return rs; });
  const me = await phone({ clock: "2026-09-27T09:52:00+01:00", world: { rows, checks: okCheck(), counts: { North: {}, South: {} } } });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.toStops(); await me.close();
  await me.click("I am covering this run", "#s-stops"); await me.wait(300);
  await me.click("Confirm: you are covering North", "#s-stops"); await me.wait(700);
  await me.click("Start trip · NH56 FWP", "#s-stops"); await me.wait(1500); await me.close();
  const started = /Running/.test(await me.text("#stopsBody"));
  await me.jump(20); await me.emit(AWAY); await me.wait(500);
  await me.jump(30); await me.emit(CHURCH); await me.wait(500);
  await me.jump(4); await me.emit(CHURCH); await me.wait(1500);
  const ended = /Trip finished/.test(await me.text("#stopsBody"));
  await me.jump(3);
  await me.load(); await me.close(["howDone"]);
  await me.toStops(); await me.close();
  const strip = await me.text("#stopsBody");
  const own = /Trip finished/.test(strip) && !/Adrian has finished/.test(strip) && /Ended automatically/.test(strip);
  check("T2c", "a driver covering at short notice sees his own finished run when the app is opened fresh",
        started && ended && own, "started " + started + ", ended " + ended + ", shown as his own " + own);
  await me.ctx.close();
}

/* T3 — a driver who is not on the rota can cover, start and run */
if (want("T3")) {
  const rows = realRows(rs => { rs.find(r => r.date === KEY).primary = "Bro Adrian"; return rs; });
  const me = await phone({ clock: "2026-09-27T09:52:00+01:00", world: { rows, checks: okCheck() } });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.toStops(); await me.close();
  const offered = (await buttons(me)).includes("I am covering this run");
  let armed = false, claimed = false, started = false, startBy = "";
  if (offered) {
    await me.click("I am covering this run", "#s-stops"); await me.wait(300);
    armed = (await buttons(me)).includes("Confirm: you are covering North");
    await me.click("Confirm: you are covering North", "#s-stops"); await me.wait(150);
    claimed = /Covering North/.test(await me.toast());
    await me.wait(600);
    await me.click("Start trip · NH56 FWP", "#s-stops"); await me.wait(1500); await me.close();
    started = /Running/.test(await me.text("#stopsBody"));
    const st = me.posted.find(p => p.action === "trip" && (p.trip.events || []).some(e => e.event === "start"));
    startBy = st ? st.trip.driver : "";
  }
  check("T3", "«I am covering this run» appears, confirms, and the cover driver starts the run in his own name",
        offered && armed && claimed && started && startBy === SAMPLE,
        "offered " + offered + ", armed " + armed + ", claimed " + claimed + ", started " + started + ", start by '" + startBy + "'");
  await me.ctx.close();
}

/* T3b — a driver on the rota for North is not invited to cover South */
if (want("T3b")) {
  const me = await phone({ clock: "2026-09-27T09:52:00+01:00", world: { checks: okCheck() } });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.toStops(); await me.close();
  await me.pg.evaluate(() => { const b = document.querySelector('[data-stoproute="South"]'); if (b) b.click(); });
  await me.wait(1300);
  const bs = await buttons(me);
  check("T3b", "the rostered North driver is not offered cover on the South tab", !bs.includes("I am covering this run"), JSON.stringify(bs));
  await me.ctx.close();
}

/* T4 — the line at the foot of the list is where it can be read, on three
   phone sizes. From v1.101.0 it holds no buttons: Picked up and Nobody here
   are asked in the pickup pop-up (T27), and a next stop with no estimate keeps
   them on its own row, where a thumb can reach them. */
if (want("T4")) {
  let all = true; const notes = [];
  for (const vp of [{ width: 390, height: 844 }, { width: 360, height: 740 }, { width: 414, height: 896 }]) {
    const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world: { checks: okCheck() } });
    await me.pg.setViewportSize(vp);
    await startRun(me);
    for (const y of [0, 300]) {
      await me.pg.evaluate(v => window.scrollTo(0, v), y); await me.wait(300);
      const r = await me.pg.evaluate(() => {
        const bar = document.querySelector(".trip-actions");
        const line = bar.querySelector(".trip-waiting");
        const fb = document.getElementById("footbar");
        const ft = getComputedStyle(fb).display === "none" ? window.innerHeight : fb.getBoundingClientRect().top;
        const l = line.getBoundingClientRect();
        const hit = document.elementFromPoint(l.left + l.width / 2, l.top + l.height / 2);
        return { bar: bar.querySelectorAll("button").length, hit: !!hit && line.contains(hit),
                 lineBottom: l.bottom, ft };
      });
      const ok = r.bar === 0 && r.hit && r.lineBottom <= r.ft + 0.5;
      if (!ok) { all = false; notes.push(vp.width + "x" + vp.height + "@" + y + " " + JSON.stringify(r)); }
    }
    /* No estimate on the board: from v1.163.0 still no row buttons; the
       next stop heads the list and a tap on it brings up the pop-up. */
    const row = await me.pg.evaluate(() => ({
      btns: document.querySelectorAll("#stopsBody [data-triptap]").length,
      first: (document.querySelector("#stopsBody .stop-row") || {}).outerHTML || "" }));
    if (!(row.btns === 0 && /data-pickopen="N01"/.test(row.first))) { all = false; notes.push(vp.width + " row " + JSON.stringify(row).slice(0, 200)); }
    await me.ctx.close();
  }
  check("T4", "the line under the list sits clear of the bottom bar with no buttons in it, and a stop with no estimate has none either: it heads the list and opens the pop-up", all, notes.join("; "));
}

/* T5 — the bus sheet's heading */
if (want("T5")) {
  const me = await phone({ clock: "2026-09-27T09:10:00+01:00" });
  await me.load(); await me.close(["howDone"]);
  const t = await me.pg.$eval("#busModal .eyebrow", e => e.textContent);
  check("T5", "the «Not the bus you were given» sheet is headed Today’s bus", t === "Today’s bus", JSON.stringify(t));
  await me.ctx.close();
}

/* T6 — the coordinator can authorise from his own screen, not driving, before 09:30 */
const STOPPED = { "NH56 FWP": { state: "stopped", at: T("09:05"), driver: SAMPLE, id: "c9" } };
if (want("T6")) {
  const checks = STOPPED;
  const me = await phone({ clock: "2026-09-27T09:12:00+01:00", world: { checks, closed: false } });
  await me.load(); await me.close(["howDone"]);
  await me.signIn("Bro Arthur"); await me.toStops(); await me.close();
  const txt = await me.text("#stopsBody");
  const bs = await buttons(me);
  let sheet = false;
  if (bs.includes("Authorise NH56 FWP to run")) {
    await me.click("Authorise NH56 FWP to run", "#s-stops"); await me.wait(400);
    sheet = (await me.sheetsUp()).includes("authModal");
  }
  check("T6", "a coordinator not driving that route sees the stopped bus and «Authorise NH56 FWP to run», before 09:30",
        /NH56 FWP was stopped by today’s check/.test(txt) && sheet, "text has stop line " + /stopped by/.test(txt) + ", buttons " + JSON.stringify(bs) + ", sheet " + sheet);
  await me.ctx.close();
}

/* T6b — and a driver never does. Its own block, so that it can be run on its
   own: inside T6's, asking for T6b alone ran nothing and passed. */
if (want("T6b")) {
  const me2 = await phone({ clock: "2026-09-27T09:12:00+01:00", world: { checks: STOPPED, closed: false } });
  await me2.load(); await me2.close(["howDone"]);
  await me2.signIn(); await me2.toStops(); await me2.close();
  const txt2 = await me2.text("#stopsBody");
  const bs2 = await buttons(me2);
  check("T6b", "a driver is never shown an Authorise button",
        !bs2.some(b => /^Authorise/.test(b)) && /Bookings close/.test(txt2), JSON.stringify(bs2) + " / " + JSON.stringify(txt2.slice(0, 160)));
  await me2.ctx.close();
}

/* T7 — moving stays moving through a repaint, and Undo is refused while moving */
if (want("T7")) {
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world: { checks: okCheck() } });
  await startRun(me);
  await me.jump(11); await me.wait(300);
  await tap(me, "pickup", "N01"); await me.wait(3500);
  await moveFor(me, 6);
  /* a full repaint, the way a driver makes one: tap his own route's tab */
  await me.pg.evaluate(() => { const b = document.querySelector('[data-stoproute="North"]'); if (b) b.click(); });
  await me.wait(1200);
  await me.emit(MOVING); await me.wait(400);
  const banner = await me.text("#tripMoving");
  const undoBtn = await me.pg.$eval('[data-tripundo="N01"]', b => ({ disabled: b.disabled })).catch(() => null);
  const before = me.posted.filter(p => p.action === "trip" && (p.trip.events || []).some(e => e.event === "undo")).length;
  await me.pg.evaluate(() => { const b = document.querySelector('[data-tripundo="N01"]'); if (b) { b.disabled = false; b.click(); } });
  await me.wait(1500);
  const after = me.posted.filter(p => p.action === "trip" && (p.trip.events || []).some(e => e.event === "undo")).length;
  const stillMarked = /picked up 10:1/i.test(await me.text("#stopsBody"));
  check("T7", "after a repaint while moving the grey stays, with no moving line, and Undo is refused",
        banner === "" && undoBtn && undoBtn.disabled && after === before && stillMarked,
        "banner '" + banner + "', undo disabled " + (undoBtn && undoBtn.disabled) + ", undo sent " + (after - before) + ", still marked " + stillMarked);
  await me.ctx.close();
}

/* T8 — no End trip once the run is live (v1.106.0). On 11 October North was
   ended four minutes after Start, still in the churchyard. */
if (want("T8")) {
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world: { checks: okCheck(), counts: { North: { N01: 2 }, South: {} } } });
  await startRun(me);
  const gone1 = await footGone(me);
  await me.jump(11); await tap(me, "pickup", "N01"); await me.wait(3500);
  await me.jump(46); await me.wait(6500);            /* 11:01, past the time at church */
  const gone2 = await footGone(me);
  const all = (await buttons(me)).join(" | ") + " | " + (await me.foot());
  const none = !/End trip/i.test(all) && !/End trip/i.test(await me.text("#stopsBody"));
  /* Back at church: the app ends it, and the bar comes back. */
  await me.emit(AWAY); await me.wait(500);
  await me.jump(1); await me.emit(CHURCH); await me.wait(500);
  await me.jump(4); await me.emit(CHURCH); await me.wait(1500);
  const ended = /Trip finished/.test(await me.text("#stopsBody"));
  /* No Done on Stops at all from v1.164.0 (Asim): Back is the way out. */
  const back = (await footGone(me)) && !!(await me.pg.$("#stopsBack"));
  check("T8", "from Start trip there is no bar and no End trip, past the time at church too; once the run ends Back is the way out, no Done",
        gone1 && gone2 && none && ended && back,
        "gone at start " + gone1 + ", gone at 11:01 " + gone2 + ", no End trip anywhere " + none + ", ended " + ended + ", bar back " + back);
  await me.ctx.close();
}

/* T9 — no way into a check round the PIN */
if (want("T9")) {
  const me = await phone({ clock: "2026-09-27T10:00:00+01:00", world: { checks: {} } });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.toStops(); await me.close();
  await me.click("Start trip · NH56 FWP", "#s-stops"); await me.wait(1500); await me.close();
  await me.clickId("tripDoCheck"); await me.wait(150);
  const where1 = await me.where(), toast1 = await me.toast();
  check("T9", "«Do the check» asks for the PIN before the bus list", where1 === "s-driver" && /Key your PIN first/.test(toast1),
        "went to " + where1 + ", toast '" + toast1 + "'");
  await me.ctx.close();

  const me2 = await phone({ clock: "2026-09-27T08:50:00+01:00" });
  await me2.load(); await me2.close(["howDone"]);
  await me2.signIn("Bro Arthur");
  await me2.fullCheck({ bus: "NH56 FWP", sign: "Bro Arthur" });
  const hasAnother = (await me2.foot()).includes("Check another bus");
  if (hasAnother) { await me2.click("Check another bus", "#footbar"); await me2.wait(150); }
  const where2 = await me2.where(), toast2 = await me2.toast();
  check("T9b", "«Check another bus» asks for the PIN before the bus list", hasAnother && where2 === "s-driver" && /Key your PIN first/.test(toast2),
        "button " + hasAnother + ", went to " + where2 + ", toast '" + toast2 + "'");
  await me2.ctx.close();
}

/* T10 — the 27 September rulings on the driver's stop list: the estimate
   stands alone and in bold, with no timetabled time under it, and a
   timetabled time is plain. */
if (want("T10")) {
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00",
    world: { checks: okCheck(), etas: { North: { N02: T("10:27") } }, offset: { North: 5 } } });
  await startRun(me);
  await me.wait(5600);
  const rows = await me.pg.$$eval("#s-stops .stop-row", rs => rs.filter(r => r.offsetParent).map(r => {
    const t = r.querySelector(".stop-time");
    return { name: (r.querySelector(".stop-name") || {}).textContent || "",
             time: t ? t.textContent.trim() : "", weight: t ? Number(getComputedStyle(t).fontWeight) : 0,
             plan: !!r.querySelector(".stop-time-plan"), planned: !!(t && t.classList.contains("is-planned")) };
  }));
  const grace = rows.find(r => /^Grace Road/.test(r.name)) || {};
  const lither = rows.find(r => /Fountains Road/.test(r.name)) || {};
  /* After the 06:00 close a booked stop's time is the day's plan, bold
     (v1.218.0); before it, or unbooked, a timetabled time is not bold. */
  check("T10", "the estimate stands alone in bold and a timetabled time is plain, or bold as the day's plan",
        grace.time === "10:27" && grace.weight >= 700 && !grace.plan && lither.time &&
        (lither.planned ? lither.weight >= 700 : lither.weight < 600),
        "Grace Rd " + JSON.stringify(grace) + ", Fountains Rd " + JSON.stringify(lither));
  const strip = await me.text("#s-stops .trip-note");
  check("T11", "the run is '5 minutes behind schedule'", /5 minutes behind schedule/.test(strip),
        "strip '" + strip + "'");
  await me.pg.screenshot({ path: (process.env.SHOTS || "/tmp") + "/T10-driver-stop-list.png" });
  await me.ctx.close();
}

/* T10b — from v1.97.2 (Asim, 4 October 2026): the church arrival takes the
   estimate too, so a late run does not show 11:00 under a later pickup. */
if (want("T10b")) {
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00",
    world: { checks: okCheck(), etas: { North: { N02: T("10:27"), N09: T("11:06") } }, offset: { North: 5 } } });
  await startRun(me);
  await me.wait(5600);
  const church = await me.pg.$$eval("#s-stops .stop-row.stop-arrival", rs => rs.filter(r => r.offsetParent).map(r => {
    const t = r.querySelector(".stop-time");
    return { time: t ? t.textContent.trim() : "", weight: t ? Number(getComputedStyle(t).fontWeight) : 0 };
  })[0] || {});
  check("T10b", "the church arrival shows its estimate in bold",
        church.time === "11:06" && church.weight >= 700, "church " + JSON.stringify(church));
  await me.ctx.close();
}

/* T12 — a rota request goes to the live server first, and the Sunday shows
   it on this phone at once rather than after the sheet has filed it. */
if (want("T12")) {
  const me = await phone({ clock: "2026-09-26T19:00:00+01:00" });
  const sent = [];
  me.pg.on("request", (r) => {
    if (r.method() !== "POST") return;
    try { const b = JSON.parse(r.postData() || "{}"); if (b.action === "rotaRequest") sent.push(new URL(r.url()).host); }
    catch (e) {}
  });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.close();
  const key = "2026-10-04";
  await me.pg.evaluate((k) => rotaOpenRequest(k), key);
  await me.wait(400);
  await me.setInput("rotaReqReason", "Away that weekend");
  await me.clickId("rotaSubmitRequest");
  await me.wait(1500);
  const shown = await me.pg.evaluate((k) => {
    const r = rotaRowFor(k);
    return !!(r && (r.requests || []).some(x => x.driver === "Bro Sample" && x.status === "Pending"));
  }, key);
  check("T12", "a rota request goes to the live server first, and the Sunday shows it at once",
        sent.length === 1 && /workers\.dev/.test(sent[0]) && shown,
        "sent to " + JSON.stringify(sent) + ", shown " + shown);
  await me.ctx.close();
}

/* T13 — the way into the coordinator's app is on the hub for a coordinator's
   name, and for nobody else's. The name goes with him in local storage, and
   the PIN is never put there. From v1.78.0 a checked PIN goes once, in the
   tab's session storage: that is T15. */
if (want("T13")) {
  const hub = async (m) => {
    if ((await m.where()) !== "s-hub") { await m.pg.evaluate(() => { try { goHome(); } catch (e) {} }); await m.wait(400); }
    return m.pg.$eval("#toCoord", (b) => !!b.offsetParent).catch(() => false);
  };
  const me = await phone({ clock: "2026-09-26T19:00:00+01:00" });
  await me.load(); await me.close(["howDone"]);
  await me.signIn("Bro Arthur"); await me.close();
  const coordSees = await hub(me);
  let went = "";
  if (coordSees) {
    await Promise.all([
      me.pg.waitForURL(/\/coord\//, { timeout: 6000 }).then(() => { went = me.pg.url(); }).catch(() => {}),
      me.pg.click("#toCoord")
    ]);
  }
  const carried = await me.pg.evaluate(() => {
    const o = {}; try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); o[k] = localStorage.getItem(k); } } catch (e) {}
    return o;
  }).catch(() => ({}));
  await me.ctx.close();

  const me2 = await phone({ clock: "2026-09-26T19:00:00+01:00" });
  await me2.load(); await me2.close(["howDone"]);
  await me2.signIn(); await me2.close();
  const driverSees = await hub(me2);
  await me2.ctx.close();

  const pinCarried = Object.keys(carried).some((k) => /coord/i.test(k) && /1234/.test(String(carried[k])));
  check("T13", "the hub has «Coordinator» for a coordinator's name and takes him to the coordinator's page with his name; a driver has no such button",
        coordSees && /\/coord\/(#.*)?$/.test(went) && carried["coord.name.v1"] === "Bro Arthur" && !pinCarried && !driverSees,
        "coordinator sees " + coordSees + ", went '" + went + "', name '" + carried["coord.name.v1"] + "', pin carried " + pinCarried +
        ", driver sees " + driverSees);
}

/* T14 — on a coordinator's hub, Coordinator has a line of its own, as wide
   as Vehicle check, and Driving rota and Stops and bookings stay a pair. */
const toHub = async (m) => {
  if ((await m.where()) !== "s-hub") { await m.pg.evaluate(() => { try { goHome(); } catch (e) {} }); await m.wait(400); }
};
if (want("T14")) {
  const me = await phone({ clock: "2026-09-26T19:00:00+01:00" });
  await me.load(); await me.close(["howDone"]);
  await me.signIn("Bro Arthur"); await me.close();
  await toHub(me);
  const box = await me.pg.evaluate(() => {
    const r = (id) => { const e = document.getElementById(id); if (!e || !e.offsetParent) return null;
      const b = e.getBoundingClientRect(); return { y: Math.round(b.top), w: Math.round(b.width) }; };
    return { coord: r("toCoord"), rota: r("toRota"), stops: r("toStops"), check: r("toCheck") };
  });
  await me.shot("T14-hub-coordinator");
  const ok = box.coord && box.rota && box.stops && box.check &&
             Math.abs(box.coord.w - box.check.w) <= 2 && box.rota.y === box.stops.y &&
             box.coord.y < box.rota.y && box.check.y > box.rota.y && box.rota.w < box.coord.w;
  check("T14", "a coordinator's hub has «Coordinator» alone on its line, as wide as «Vehicle check», with the rota and the stops together between them",
        ok, JSON.stringify(box));
  await me.ctx.close();
}

/* T14b — on his own driving day, after bookings close, Vehicle check is the
   highlighted button until today's check is done; then Stops and bookings. */
if (want("T14b")) {
  const me = await phone({ clock: "2026-09-27T08:30:00+01:00" });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.close();
  await toHub(me);
  const look = (state) => me.pg.evaluate((state) => {
    store.set(DUTY_KEY, JSON.stringify({ driver: st.driver, route: "North", sunday: rotaKey(new Date()), check: "09:29", depart: "09:59", state }));
    tripClosed = true; rotaStops = [{ id: "N01", stop: "Test" }];
    paintLinks();
    const m = (id) => document.getElementById(id).classList.contains("btn-main");
    return { check: m("toCheck"), stops: m("toStops") };
  }, state);
  const due = await look("due"), done = await look("done");
  check("T14b", "on his driving day after the close, «Vehicle check» is highlighted until the check is done, then «Stops and bookings»",
        due.check && !due.stops && done.stops && !done.check, JSON.stringify({ due, done }));
  await me.ctx.close();
}

/* T15 — the PIN checked on the driver app goes with him once; a name kept
   from earlier in the day without its PIN sends no PIN. What the tab holds
   is read the moment the coordinator's page starts, before it takes it. */
if (want("T15")) {
  const me = await phone({ clock: "2026-09-26T19:00:00+01:00" });
  await me.pg.addInitScript(() => {
    if (location.pathname.indexOf("/coord/") !== -1) {
      try { localStorage.setItem("t15.hand", sessionStorage.getItem("coord.hand.v1") || "none"); } catch (e) {}
    }
  });
  const toCoord = async () => {
    await toHub(me);
    const seen = await me.pg.$eval("#toCoord", (b) => !!b.offsetParent).catch(() => false);
    if (seen) await Promise.all([me.pg.waitForURL(/\/coord\//, { timeout: 6000 }).catch(() => {}), me.pg.click("#toCoord")]);
    await me.wait(600);
    return me.pg.evaluate(() => localStorage.getItem("t15.hand")).catch(() => null);
  };
  await me.load(); await me.close(["howDone"]);
  await me.signIn("Bro Arthur"); await me.close();
  const first = await toCoord();
  const pageNow = await me.pg.evaluate(() => Date.now());       /* the phone's clock, which is the test's */
  /* Back on the driver app: the name is kept for the day, the PIN is not. */
  await me.load(); await me.close(["howDone", "alertAskNot", "pinModalNot"]);
  const second = await toCoord();
  let h = null; try { h = JSON.parse(first); } catch (e) {}
  const fresh = h && h.name === "Bro Arthur" && h.pin === "1234" && Math.abs(pageNow - Number(h.at)) < 5 * 60000;
  check("T15", "with the PIN checked on the driver app, «Coordinator» hands it to the coordinator's page once; with only the name kept from earlier, no PIN goes",
        fresh && second === "none", "first " + first + ", second " + second);
  await me.ctx.close();
}

const queueOf = (me) => me.pg.evaluate(() => { try { return JSON.parse(localStorage.getItem("fleet.trip.queue.v1") || "[]"); } catch (e) { return []; } });

/* T17 — a tap made while the one before it is still being sent reaches the
   record. Until v1.79.1 a send that succeeded wrote back the queue as it had
   been when the send went out, so a tap made during a slow send was erased:
   on screen, never on the record. */
if (want("T17")) {
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world: { checks: okCheck() } });
  await startRun(me);
  await me.jump(44); await me.wait(1500);             /* 10:48, every stop plausible */
  me.world.tripDelayMs = 3000;
  /* A minute between them from v1.128.0: the next stop waits until the bus
     has left the last (this phone reports no speed). */
  for (const id of ["N01", "N02", "N04"]) { await tap(me, "pickup", id); await me.jump(1); }
  await me.wait(12000);
  const served = Object.keys((me.world.trips.North || {}).served || {}).sort();
  const left = (await queueOf(me)).length;
  check("T17", "taps made while an earlier one is still sending all reach the record",
        served.join() === "N01,N02,N04" && left === 0, "on the record " + served.join() + ", still queued " + left);
  await me.ctx.close();
}

/* T19 — from v1.89.0 the three apps follow one pattern. The first screen
   opens on the logo with no bar over it, as the passenger page and the
   coordinator's sign-in do. Signed in, the bar names the app (DRIVER, as the
   home screen icon) over the driver, as the coordinator's app does; the plate
   and the three lights come with a bus. */
if (want("T19")) {
  const me = await phone({ clock: "2026-09-26T19:00:00+01:00" });
  const bar = () => me.pg.evaluate(() => {
    const seen = (el) => !!(el && el.offsetParent !== null && el.getBoundingClientRect().width > 0);
    const dash = document.getElementById("dash");
    return { bar: !!(dash && dash.getBoundingClientRect().height > 0 && getComputedStyle(dash).display !== "none"),
             brand: seen(document.querySelector("#s-driver .brand")),
             title: document.getElementById("dashTitle").textContent, sub: document.getElementById("dashSub").textContent,
             plate: seen(document.getElementById("plate")) ? document.getElementById("plate").textContent : "",
             lamps: seen(document.getElementById("lampA")),
             hubLine: seen(document.getElementById("hubWho")) ? document.getElementById("hubWho").textContent : "",
             icon: (document.querySelector('meta[name="apple-mobile-web-app-title"]') || {}).content || "" };
  });
  await me.load(); await me.close(["howDone"]);
  const first = await bar();
  await me.shot("T19a-first-landing");
  await me.signIn(); await me.close();
  await toHub(me);
  const hub = await bar();
  await me.shot("T19b-hub");
  await me.click("Vehicle check", "#s-hub");
  const choosing = await bar();
  await me.pickBus("NH56 FWP");
  const chosen = await bar();
  check("T19", "the first screen opens on the logo with no bar; signed in, DRIVER over the driver; the plate and lights come with a bus",
        !first.bar && first.brand && first.icon === "Driver App" &&
        hub.bar && hub.title === "Driver" && hub.sub === SAMPLE && !hub.plate && !hub.lamps && hub.hubLine === "" &&
        choosing.title === "Vehicle check" && choosing.sub === SAMPLE && !choosing.plate && !choosing.lamps &&
        /* v1.287.0: Back on the bar here, so the plate waits for the next step. */ !chosen.plate && chosen.title === "Vehicle check" && /Transit/.test(chosen.sub),
        JSON.stringify({ first, hub, choosing, chosen }));
  await me.ctx.close();
}

/* T20 — a bus tapped on "Which one today?" shows at once that it is the one:
   filled and ringed in blue, ticked, and the others stepped back. Tapping the
   other moves all of it. */
if (want("T20")) {
  const me = await phone({ clock: "2026-09-26T19:00:00+01:00" });
  const cards = () => me.pg.evaluate(() => [...document.querySelectorAll("#vehList .veh")].map((b) => {
    const cs = getComputedStyle(b), tick = b.querySelector(".veh-tick");
    return { reg: (b.querySelector(".veh-plate") || {}).textContent, on: b.classList.contains("is-on"),
             pressed: b.getAttribute("aria-pressed"), bg: cs.backgroundColor, left: parseFloat(cs.borderLeftWidth),
             opacity: parseFloat(cs.opacity), tick: !!(tick && getComputedStyle(tick).display !== "none") };
  }));
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.close();
  await toHub(me);
  await me.click("Vehicle check", "#s-hub");
  const before = await cards();
  await me.pickBus("NH56 FWP");
  await me.wait(400);                       /* past the fade of the others */
  const one = await cards();
  await me.shot("T20-bus-chosen");
  await me.pickBus("YS70 PWE");
  await me.wait(400);
  const two = await cards();
  const pick = (list, reg) => list.find((c) => c.reg === reg) || {};
  const a1 = pick(one, "NH56 FWP"), b1 = pick(one, "YS70 PWE"), a2 = pick(two, "NH56 FWP"), b2 = pick(two, "YS70 PWE");
  check("T20", "the bus tapped is filled, ringed and ticked at once, the others step back, and a second tap moves it",
        before.length === 2 && before.every((c) => !c.on && !c.tick && c.opacity === 1) &&
        a1.on && a1.pressed === "true" && a1.tick && a1.bg !== b1.bg && a1.left >= 6 && b1.opacity < 0.8 && !b1.tick &&
        b2.on && b2.tick && !a2.on && !a2.tick && a2.opacity < 0.8 && two.filter((c) => c.on).length === 1,
        JSON.stringify({ before, one, two }));
  await me.ctx.close();
}

/* T21 — from v1.90.0 no screen says its own name twice: the bar names the
   Driving rota, Stops and bookings and Waiting to send, and the page under
   it does not say it again. */
if (want("T21")) {
  const me = await phone({ clock: "2026-09-26T19:00:00+01:00" });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.close();
  const look = (id) => me.pg.evaluate((x) => {
    const title = (document.getElementById("dashTitle").textContent || "").trim().toLowerCase();
    const hs = [...document.querySelectorAll("#" + x + " h1")].map((h) => h.textContent.trim().toLowerCase());
    return { on: document.getElementById(x).classList.contains("is-on"), title, h1: hs };
  }, id);
  await toHub(me);
  await me.click("Driving rota", "#s-hub"); await me.wait(600);
  const rota = await look("s-rota");
  await me.shot("T21-rota");
  await toHub(me);
  await me.click("Stops and bookings", "#s-hub"); await me.wait(1200);
  const stops = await look("s-stops");
  await me.shot("T21-stops");
  const pending = await me.pg.$$eval("#s-pending h1", (x) => x.length);
  check("T21", "the rota, stops and waiting screens carry their name in the bar only",
        rota.on && rota.title === "driving rota" && !rota.h1.length &&
        stops.on && stops.title === "stops and bookings" && !stops.h1.length && pending === 0 && !me.errs.length,
        JSON.stringify({ rota, stops, pending, errors: me.errs }));
  await me.ctx.close();
}

/* T22 — v1.96.0, from the Ushers app. Just given the default PIN, he is
   asked once on the way to the hub whether to keep it, and Yes goes on. */
if (want("T22")) {
  const me = await phone({ clock: "2026-09-26T19:00:00+01:00",
                           world: { pin: () => ({ ok: true, valid: true, askPinChange: true }) } });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.close();
  const at = await me.where();
  const asks = await me.text("#pinAskCard");
  await me.shot("T22-ask");
  await me.clickId("pinKeep"); await me.wait(900);
  const after = await me.where();
  const kept = me.posted.filter((p) => p.action === "pinkeep").length;
  await me.pg.evaluate(() => { show("hub"); }); await me.wait(300);
  check("T22", "asked «Do you wish to keep your default PIN?» once, and Yes goes to the hub",
        at === "s-pin" && /keep your default PIN/.test(asks) && after === "s-hub" && kept === 1 &&
        (await me.where()) === "s-hub" && !me.errs.length,
        JSON.stringify({ at, asks, after, kept, again: await me.where(), errors: me.errs }));
  await me.ctx.close();
}

/* T23 — Change PIN from the hub: the new PIN twice, sent with the current
   one, and a mismatch is caught on the phone. Never asked about a default
   he was not given. */
if (want("T23")) {
  const me = await phone({ clock: "2026-09-26T19:00:00+01:00" });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.close();
  await toHub(me);
  const hubFirst = await me.where();
  await me.clickId("toPinChange"); await me.wait(400);
  const at = await me.where();
  const fill = (o, n, g) => me.pg.evaluate(([a, b, c]) => {
    for (const [id, v] of [["pinOld", a], ["pinNew", b], ["pinAgain", c]]) {
      const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event("input"));
    }
  }, [o, n, g]);
  /* From v1.96.2 the last box sends by itself: no tap on Change PIN. */
  await fill("1234", "2580", "2581"); await me.wait(300);
  const mismatch = await me.text("#pinSaySet");
  const sentEarly = me.posted.filter((p) => p.action === "pinchange").length;
  await fill("1234", "2580", "2580"); await me.wait(700);
  const said = await me.text("#pinSaySet");
  const sent = me.posted.filter((p) => p.action === "pinchange");
  await me.wait(900);
  const back = await me.where();
  const nowPin = await me.pg.evaluate(() => st.pin);
  check("T23", "Change PIN sends the current PIN and the new one, once they match",
        hubFirst === "s-hub" && at === "s-pin" && /do not match/.test(mismatch) && sentEarly === 0 &&
        sent.length === 1 && sent[0].pin.pin === "1234" && sent[0].pin.newPin === "2580" &&
        /PIN changed/.test(said) && back === "s-hub" && nowPin === "2580" && !me.errs.length,
        JSON.stringify({ hubFirst, at, mismatch, sentEarly, sent: sent.map((p) => p.pin), said, back, nowPin, errors: me.errs }));
  await me.ctx.close();
}

/* T24 — v1.96.1 and v1.96.2. Keyed straight through, each PIN box hands on
   to the next once its four digits are in, and the last one sends it. A
   mismatch is said in bold red, the two new boxes are emptied with the
   cursor back in the first, and keying them again sends it. An ordinary
   line is not red. */
if (want("T24")) {
  const me = await phone({ clock: "2026-09-26T19:00:00+01:00" });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.close();
  await toHub(me);
  await me.clickId("toPinChange"); await me.wait(400);
  const focused = () => me.pg.evaluate(() => document.activeElement && document.activeElement.id);
  const sends = () => me.posted.filter((p) => p.action === "pinchange").length;
  await me.pg.focus("#pinOld");
  await me.pg.keyboard.type("1234"); const a1 = await focused();
  await me.pg.keyboard.type("2580"); const a2 = await focused();
  await me.pg.keyboard.type("2581"); await me.wait(300);
  const a3 = await focused();
  const sentEarly = sends();
  const vals = await me.pg.evaluate(() => ["pinOld","pinNew","pinAgain"].map((id) => document.getElementById(id).value));
  const look = () => me.pg.evaluate(() => {
    const e = document.getElementById("pinSaySet"), cs = getComputedStyle(e);
    const red = getComputedStyle(document.documentElement).getPropertyValue("--stop").trim();
    const probe = document.createElement("i"); probe.style.color = red; document.body.appendChild(probe);
    const want = getComputedStyle(probe).color; probe.remove();
    return { t: e.textContent, w: Number(cs.fontWeight), red: cs.color === want };
  });
  const wrong = await look();
  await me.shot("T24-red");
  await me.pg.keyboard.type("2580"); const a4 = await focused();
  await me.pg.keyboard.type("2580"); await me.wait(700);
  const sent = me.posted.filter((p) => p.action === "pinchange");
  const said = await look();
  check("T24", "the PIN boxes move on as each is filled, the last one sends, and a refusal is bold red",
        a1 === "pinNew" && a2 === "pinAgain" && a3 === "pinNew" && sentEarly === 0 &&
        vals.join() === "1234,," &&
        /do not match/.test(wrong.t) && wrong.w >= 700 && wrong.red &&
        a4 === "pinAgain" && sent.length === 1 && sent[0].pin.pin === "1234" && sent[0].pin.newPin === "2580" &&
        /PIN changed/.test(said.t) && said.w < 700 && !said.red && !me.errs.length,
        JSON.stringify({ a1, a2, a3, a4, sentEarly, vals, wrong, sent: sent.map((p) => p.pin), said, errors: me.errs }));
  await me.ctx.close();
}

/* T25 — v1.96.3. Auto, Light, Dark and the navy of the driver app's own
   icon, and nothing else. The coordinator's indigo, kept under the same key
   on a coordinator's phone, reads as Auto here and is left where it is. */
if (want("T25")) {
  const me = await phone({ clock: "2026-09-26T19:00:00+01:00" });
  await me.pg.addInitScript(() => { try { localStorage.setItem("fleet.theme.v1", "indigo"); } catch (e) {} });
  await me.load(); await me.close(["howDone"]);
  const look = () => me.pg.evaluate(() => ({
    chips: Array.prototype.map.call(document.querySelectorAll("#themes [data-theme-set]"), (b) => b.getAttribute("data-theme-set")).join(),
    on: Array.prototype.map.call(document.querySelectorAll("#themes .on"), (b) => b.getAttribute("data-theme-set")).join(),
    theme: document.documentElement.getAttribute("data-theme"),
    kept: localStorage.getItem("fleet.theme.v1"),
    bar: document.querySelector('meta[name="theme-color"]').getAttribute("content") }));
  const before = await look();
  await me.pg.click('#themes [data-theme-set="navy"]'); await me.wait(150);
  const after = await look();
  await me.shot("T25-navy");
  check("T25", "the driver app offers Auto, Light, Dark and Navy, and the coordinator's indigo reads as Auto",
        before.chips === "auto,light,dark,navy" && before.on === "auto" && before.theme === "light" &&
        before.kept === "indigo" && after.theme === "navy" && after.on === "navy" &&
        after.bar.toUpperCase() === "#1E3260" && !me.errs.length,
        JSON.stringify({ before, after, errors: me.errs }));
  await me.ctx.close();
}

/* T26 — v1.99.0 (Asim). A driver who is not driving today taps a stop and
   follows the bus to it, the way a passenger without a booking can, on North
   or South. The rostered driver's own route offers nothing of the kind. */
if (want("T26")) {
  const ans = { N06: { ok: true, live: true, watching: true, route: "North", stop: "Bedford Road by Stuart Hotel",
    stopId: "N06", scheduled: "10:38", started: true, ended: false, startedAtWords: "10:05",
    lastStop: "Grace Road bus stop, Walton Vale", lastAtWords: "10:18", mine: "eta",
    offset: 3, etaWords: "10:34", minutes: 12, imminent: false } };
  const run = { trip: "t1", route: "North", reg: "NH56 FWP", driver: "Bro Adrian", started: T("10:05"), ended: 0,
    served: { N01: { event: "pickup", at: T("10:12") }, N02: { event: "pickup", at: T("10:18") } },
    lastStop: "Grace Road bus stop, Walton Vale", lastAt: T("10:18"), offset: 3 };
  const world = { trips: { North: run, South: null }, coordinator: { name: "Bro Calvin", phone: "07399671575" },
    watch: (id) => ans[id] || { ok: true, live: true, watching: true, stopId: id, started: false } };
  const me = await phone({ clock: "2026-09-27T10:22:00+01:00", world });
  await me.load(); await me.close(["howDone"]);
  await me.signIn("Bro Cedric"); await me.toStops(); await me.close(); await me.wait(800);
  const panel = () => me.pg.evaluate(() => { const e = document.querySelector("#dwPanel .dw"); return e ? e.textContent : ""; });
  const tapRow = (id) => me.pg.evaluate(i => { const r = document.querySelector('[data-dwstop="' + i + '"]'); if (r) { r.click(); return true; } return false; }, id);
  /* No "Tap a stop to watch the bus" line from v1.128.0 (facts only). */
  const hint = !/Tap a stop/.test(await me.text("#stopsBody"));
  const tapped = await tapRow("N06"); await me.wait(800);
  const first = await panel();
  await me.shot("T26-following");
  ans.N06 = Object.assign({}, ans.N06, { minutes: 1, imminent: true });
  await me.wait(6000);
  const near = await panel();
  ans.N06 = Object.assign({}, ans.N06, { mine: "served", servedEvent: "pickup", servedAt: "10:35" });
  await me.load(); await me.close(["howDone"]); await me.toStops(); await me.close(); await me.wait(1200);
  const kept = await panel();
  /* v1.113.0: the passenger page's heads and facts, no Call button, and the
     same card on the hub. */
  const call = await me.pg.evaluate(() => { const a = document.querySelector("#dwPanel .dw .callbtn"); return a ? a.textContent : ""; });
  await me.clickId("stopsBack"); await me.wait(1500);
  const hub = await me.pg.evaluate(() => (document.getElementById("hubWatch") || {}).textContent || "");
  await me.shot("T26-hub");
  await me.toStops(); await me.close(); await me.wait(800);
  await me.pg.click("#dwOff"); await me.wait(300);
  const gone = !(await panel());
  /* South: follow a South stop, and the screen opens on South next time. */
  await me.pg.click('[data-stoproute="South"]'); await me.wait(600);
  await tapRow("S03"); await me.wait(600);
  await me.clickId("stopsBack"); await me.toStops(); await me.close(); await me.wait(800);
  const south = await me.pg.evaluate(() => (document.querySelector(".stop-tab.is-active") || {}).textContent || "");
  const southPanel = await panel();
  await me.ctx.close();
  /* The rostered North driver on his own route: nothing to follow. */
  const dr = await phone({ clock: "2026-09-27T10:22:00+01:00", world });
  await dr.load(); await dr.close(["howDone"]);
  await dr.signIn("Bro Sample"); await dr.toStops(); await dr.close(); await dr.wait(800);
  const own = await dr.pg.evaluate(() => document.querySelectorAll('[data-dwstop]').length);
  check("T26", "a driver not driving taps a stop and follows the bus to it, on North or South",
        hint && tapped && /Watching Bedford Road/.test(first) && /About 10:34 at Bedford Road/.test(first) && /Stop watching/.test(first) && /12 min/.test(first) && /About 10:34/.test(first) &&
        /Be at your stop/.test(near) && /Picked up at 10:35/.test(kept) && /The bus has been to Bedford Road by Stuart Hotel\.$/.test(kept.replace(/Stop watching$/, "")) && call === "" &&
        /Watching Bedford Road/.test(hub) && /Picked up at 10:35/.test(hub) && gone &&
        /^South/.test(south) && /Watching/.test(southPanel) && own === 0 && !me.errs.length && !dr.errs.length,
        JSON.stringify({ hint, tapped, first, near, kept, call, hub, gone, south, southPanel, own, errs: me.errs.concat(dr.errs) }));
  await dr.ctx.close();
}

/* T27 — v1.101.0 (Asim). Once the next booked stop reads "Be at your stop"
   on the passenger page, the pickup pop-up comes up over everything on the
   driver's phone: the stop, how many are booked, Call passenger for each
   booking with a number, Picked up and Nobody here. It stays through polls
   and while the bus moves (its buttons waiting, with the red refusal), Call
   passenger does not take it down, and Picked up or Nobody here does. */
if (want("T27")) {
  const etas = { North: {}, South: {} };
  const asked = [];
  const world = { checks: okCheck(), etas, trips: { North: null, South: null },
    people: (post) => { asked.push(post.who || {}); return { ok: true, route: "North", people: {
      N01: [{ phone: "07700 900123", seats: 1 }, { phone: "", seats: 1 }],
      N02: [{ phone: "07700 900456", seats: 2 }, { phone: "07700 900789", seats: 1 }] } }; } };
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world });
  await startRun(me);
  const pop = () => me.pg.evaluate(() => {
    const m = document.getElementById("pickModal");
    const r = m.getBoundingClientRect(), b = document.getElementById("pickBody").getBoundingClientRect();
    return { up: m.classList.contains("is-on"), text: m.textContent.replace(/\s+/g, " ").trim(),
      calls: [...m.querySelectorAll("[data-pickcall]")].map(x => x.getAttribute("data-pickcall")),
      dead: [...m.querySelectorAll("[data-pick]")].map(x => x.disabled),
      moving: !!(document.getElementById("pickMoving") || {}).classList?.contains("is-on"),
      centred: Math.abs((b.top + b.bottom) / 2 - (r.top + r.bottom) / 2) < 40 };
  });
  const again = async () => { await me.clickId("stopsBack"); await me.toStops(); await me.close(); await me.wait(1500); };
  /* Ten minutes out: no pop-up, and the stop itself opens it early. */
  etas.North.N01 = T("10:14");
  await again();
  const early = await pop();
  const rowOpens = await me.pg.evaluate(() => !!document.querySelector('[data-pickopen="N01"]'));
  const rowBtns = await me.pg.evaluate(() => !!document.querySelector('[data-triptap="N01"]'));
  /* A minute away, and inside the stop's fence (v1.215.0: the fence, not
     the estimate, puts it up). */
  await me.jump(9); await again();
  for (let i = 0; i < 12; i++) { await me.emit({ lat: 53.4497, lng: -2.9365, acc: 8, speed: 11 }); await me.wait(500); }
  const due = await pop();
  await me.shot("T27-popup");
  await me.wait(11000);
  const stays = await pop();
  await moveFor(me, 6);
  const moving = await pop();
  await stopFor(me, 4);
  const still = await pop();
  await me.pg.click("[data-pick='pickup']"); await me.wait(1200);
  const after = await pop();
  const sent = (world.trips.North || { served: {} }).served.N01 || {};
  /* The next stop, by tapping its row, and Nobody here: once the bus has
     left Scarisbrick Drive (v1.128.0). Before that the row does not open it. */
  etas.North.N02 = T("10:25");
  await again();
  await me.pg.click('[data-pickopen="N02"]'); await me.wait(1200);
  const tooSoon = await pop();
  await moveFor(me, 6); await stopFor(me, 4);
  await again();
  await me.pg.click('[data-pickopen="N02"]'); await me.wait(1200);
  const two = await pop();
  await me.pg.click("[data-pick='empty']"); await me.wait(1200);
  const twoAfter = await pop();
  const sent2 = (world.trips.North || { served: {} }).served.N02 || {};
  const who = asked[0] || {};
  check("T27", "«Be at your stop» puts the pickup pop-up over the screen with Call passenger; Picked up or Nobody here takes it down",
        !early.up && rowOpens && !rowBtns &&
        due.up && due.centred && /Scarisbrick Drive/.test(due.text) && /10:15/.test(due.text) &&
        /2 people booked/.test(due.text) && /Picked up/.test(due.text) && /Nobody here/.test(due.text) &&
        JSON.stringify(due.calls) === JSON.stringify(["tel:07700900123"]) &&
        stays.up && moving.up && moving.moving && moving.dead.every(Boolean) &&
        still.up && !still.moving && still.dead.every(x => !x) &&
        !after.up && sent.event === "pickup" &&
        !tooSoon.up && two.up && two.calls.length === 2 && /2 people/.test(two.text) && !twoAfter.up && sent2.event === "empty" &&
        who.driver === SAMPLE && who.route === "North" && who.pin === "1234" && !me.errs.length,
        JSON.stringify({ early, rowOpens, rowBtns, due, stays: stays.up, moving, still, after: after.up, sent, tooSoon: tooSoon.up, two, twoAfter: twoAfter.up, sent2, who, errs: me.errs }));
  await me.ctx.close();
}

/* T37 — v1.127.0 (Asim, 17 Oct 2026). Once the last booked stop is
   answered, a pop-up gives the time at Church, then "Due at Church" once it
   has passed. From v1.129.0 (Asim, 25 Oct 2026) it reads "Do not close until
   Church", a tap on it does nothing, Cancel puts it away so Undo is in reach,
   and it comes back 60 s later.
   It closes when the run ends back inside the fence, and the end carries the
   moment the bus came back, not three minutes later. */
if (want("T37")) {
  const etas = { North: {}, South: {} };
  const world = { checks: okCheck(), etas, counts: { North: { N01: 2 }, South: {} } };
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world });
  await startRun(me);
  const pop = () => me.pg.evaluate(() => {
    const m = document.getElementById("churchModal");
    const h = document.getElementById("churchTitle");
    return { up: m.classList.contains("is-on"), text: h ? h.textContent.trim() : "",
             buttons: m.querySelectorAll("button").length,
             keep: (m.querySelector(".church-keep") || {}).textContent || "",
             red: (() => { const k = m.querySelector(".church-keep"); if (!k) return false;
               const c = (getComputedStyle(k).color.match(/\d+/g) || []).map(Number);
               return c[0] > 140 && c[1] < 80 && c[2] < 80; })() };
  });
  const again = async () => { await me.clickId("stopsBack"); await me.toStops(); await me.close(); await me.wait(1500); };
  const before = await pop();
  await me.jump(11); const tapped = await tap(me, "pickup", "N01"); await me.wait(3500);
  etas.North.N09 = T("10:58");
  await again();
  const up = await pop();
  await me.shot("T37-church");
  await me.jump(45); await me.wait(11000);
  const due = await pop();
  await me.pg.evaluate(() => document.getElementById("churchTitle").click()); await me.wait(400);
  const stays = await pop();
  await me.pg.evaluate(() => document.querySelector("[data-churchcancel]").click()); await me.wait(400);
  const away = await pop();
  const undo = await me.pg.evaluate(() => !!document.querySelector('[data-tripundo="N01"]'));
  await me.jump(1); await me.wait(11000);
  const returned = await pop();
  await me.jump(1); await me.emit(AWAY); await me.wait(500);
  await me.jump(1); await me.emit(CHURCH); await me.wait(500);
  const back = await me.pg.evaluate(() => Date.now());
  await me.jump(4); await me.emit(CHURCH); await me.wait(1500);
  const end = me.posted.map(p => p.trip && (p.trip.events || []).find(e => e.event === "end")).find(Boolean) || {};
  const gone = await pop();
  check("T37", "after the last pickup the church pop-up says Do not close or lock until Church in red and gives the time, then Due at Church; a tap leaves it up; Cancel puts it away for Undo and it is back a minute later; the end is the time back inside",
        !before.up && up.up && up.text === "Church about 10:58" && up.buttons === 1 &&
        up.keep === "Do not close or lock until Church" && up.red &&
        due.up && due.text === "Due at Church 10:58" && stays.up && !away.up && undo && returned.up &&
        !gone.up && Math.abs(Number(end.at) - back) < 60000 && !me.errs.length,
        JSON.stringify({ tapped, before, up, due, stays: stays.up, away: away.up, undo, returned: returned.up, gone: gone.up, endAt: end.at, back, errs: me.errs }));
  await me.ctx.close();
}

/* T38 — v1.127.1. The app reloaded while the phone was locked, after a
   pickup: back inside the fence it still ends the run itself, stamped with
   the first reading inside. It used to forget the bus had been out. */
if (want("T38")) {
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world: { checks: okCheck(), counts: { North: { N01: 2 }, South: {} } } });
  await startRun(me);
  await me.jump(11); await me.emit(AWAY); await me.wait(500);
  const tapped = await tap(me, "pickup", "N01"); await me.wait(3500);
  await me.jump(40);
  await me.load(); await me.close(["howDone"]);
  await me.toStops(); await me.close();
  await me.emit(CHURCH); await me.wait(500);
  const back = await me.pg.evaluate(() => Date.now());
  await me.jump(4); await me.emit(CHURCH); await me.wait(1500);
  const dbg = await me.pg.evaluate(() => ({ ended: trip.ended, auto: tripAutoEndedAt }));
  check("T38", "reloaded after a pickup, back inside the fence the run still ends itself, stamped on the first reading inside",
        tapped && dbg.ended && Math.abs(dbg.ended - back) < 60000 && !me.errs.length,
        JSON.stringify({ tapped, back, dbg, errs: me.errs }));
  await me.ctx.close();
}

/* T29 — v1.101.1 (Asim). The next booked stop comes into view by itself
   when the list opens and each time it moves on; the driver never scrolls to
   find it. A poll that changes nothing leaves the list where he put it. */
if (want("T29")) {
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world: { checks: okCheck() } });
  await me.pg.setViewportSize({ width: 360, height: 640 });
  await startRun(me);
  const seen = () => me.pg.evaluate(() => {
    const r = document.querySelector("#stopsBody .stop-row.trip-next");
    if (!r) return { id: "", inView: false };
    const fb = document.getElementById("footbar");
    /* No bar on a live run from v1.106.0: the screen's own bottom then. */
    const b = r.getBoundingClientRect(),
          ft = getComputedStyle(fb).display === "none" ? window.innerHeight : fb.getBoundingClientRect().top;
    return { name: r.textContent.slice(0, 40), inView: b.top >= 0 && b.bottom <= ft + 0.5 };
  });
  const atOpen = await seen();
  await me.pg.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await me.wait(300);
  const away = await seen();
  await me.jump(11); await tap(me, "pickup", "N01"); await me.wait(1500);
  const afterTap = await seen();
  /* He scrolls away; a repaint with no change leaves him there. */
  await me.pg.evaluate(() => window.scrollTo(0, 0)); await me.wait(300);
  await me.pg.evaluate(() => { try { tripPaint(); } catch (e) {} }); await me.wait(800);
  const y = await me.pg.evaluate(() => window.scrollY);
  check("T29", "the next booked stop is brought into view when the list opens and when it moves on, and a repaint leaves the scroll alone",
        /* From v1.163.0 the line holds booked stops only, short enough that
           scrolling to the foot may leave the top stop in view. */
        atOpen.inView && afterTap.inView && /Grace Road/.test(afterTap.name) && y === 0 && !me.errs.length,
        JSON.stringify({ atOpen, away, afterTap, y, errs: me.errs }));
  await me.ctx.close();
}

/* T30 — v1.102.0 (Asim: the estimate is not exact enough to rely on). A
   bus ahead of its estimate gets the pickup pop-up when it pulls up at the
   stop: stopped, within 150 m of the stop's pin. Driving past near it, or a
   vague fix, does not bring it up. */
if (want("T30")) {
  const etas = { North: { N01: T("10:14") }, South: {} };
  const world = { checks: okCheck(), etas, trips: { North: null, South: null },
    people: () => ({ ok: true, route: "North", people: { N01: [{ phone: "07700 900123", seats: 1 }] } }) };
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world });
  await startRun(me);
  await me.clickId("stopsBack"); await me.toStops(); await me.close(); await me.wait(1500);
  const up = () => me.pg.evaluate(() => document.getElementById("pickModal").classList.contains("is-on"));
  const AT = { lat: 53.4497, lng: -2.9365 };
  const far = await up();
  /* Long enough to count as moving (4 s), so the bus has left church
     (v1.128.0: the pop-up waits until it has). */
  for (let i = 0; i < 12; i++) { await me.emit(Object.assign({ acc: 400, speed: 11 }, AT)); await me.wait(500); }
  const vague = await up();
  for (let i = 0; i < 8; i++) { await me.emit(Object.assign({ acc: 8, speed: 11 }, AT)); await me.wait(500); }
  const passing = await up();
  for (let i = 0; i < 8; i++) { await me.emit(Object.assign({ acc: 8, speed: 0 }, AT)); await me.wait(500); }
  const pulled = await up();
  const text = await me.pg.evaluate(() => document.getElementById("pickModal").textContent);
  check("T30", "a bus ahead of its estimate gets the pickup pop-up inside the stop's fence",
        /* From v1.215.0 the Church fence's rule: inside it on a sure fix,
           moving or not, as the Church countdown; never on a vague fix. */
        !far && !vague && passing && /Scarisbrick Drive/.test(text) && !me.errs.length,
        JSON.stringify({ far, passing, vague, pulled, errs: me.errs }));
  await me.ctx.close();
}

/* T31 — v1.103.0 (Asim). Undo asks first. Keep it changes nothing; only
   the Undo in the question takes the stop back. */
if (want("T31")) {
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world: { checks: okCheck() } });
  await startRun(me);
  await me.jump(11); await me.wait(300);
  await tap(me, "pickup", "N01"); await me.wait(2000);
  const undos = () => me.posted.filter(p => p.action === "trip" && (p.trip.events || []).some(e => e.event === "undo")).length;
  const up = () => me.pg.evaluate(() => document.getElementById("undoModal").classList.contains("is-on"));
  const marked = async () => /picked up 10:1/i.test(await me.text("#stopsBody"));
  await me.pg.click('[data-tripundo="N01"]'); await me.wait(800);
  const asked = await up();
  const words = (await me.text("#undoBody")).replace(/\s+/g, " ");
  const sentOnAsk = undos();
  await me.pg.click("#undoKeep"); await me.wait(800);
  const keptUp = await up(), keptMarked = await marked(), sentOnKeep = undos();
  await me.pg.click('[data-tripundo="N01"]'); await me.wait(800);
  await me.pg.click("#undoYes"); await me.wait(2500);
  const doneUp = await up(), doneMarked = await marked(), sentOnUndo = undos();
  check("T31", "Undo asks «Undo Picked up at …?»; Keep it changes nothing, Undo takes the stop back",
        asked && /Undo Picked up at Scarisbrick Drive[^?]*\?/.test(words) && sentOnAsk === 0 &&
        !keptUp && keptMarked && sentOnKeep === 0 && !doneUp && !doneMarked && sentOnUndo === 1 && !me.errs.length,
        JSON.stringify({ asked, words, sentOnAsk, keptUp, keptMarked, sentOnKeep, doneUp, doneMarked, sentOnUndo, errs: me.errs }));
  await me.ctx.close();
}

/* T32 — v1.163.0 (Asim, 15 Nov 2026). The live line: from Start trip only
   booked stops, the next one first, then Church, then the stops marked, with
   no Picked up or Nobody here on any row. Picked up is final: Undo only. A
   seat booked at a stop still ahead brings that stop into the line. */
if (want("T32")) {
  const world = { checks: okCheck() };
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world });
  const ids = () => me.pg.$$eval("#stopsBody .stop-row", rs => rs.filter(r => r.offsetParent).map(r => {
    const u = r.querySelector("[data-tripundo]"), p = r.getAttribute("data-pickopen");
    return ((r.querySelector(".stop-name") || {}).textContent || "").split(/[ ,]/)[0] + (p ? "*" : "") + (u ? "+undo" : ""); }));
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.toStops(); await me.close();
  const before = (await ids()).length;
  await me.jump(1);
  await me.click("Start trip · NH56 FWP", "#s-stops"); await me.wait(1300); await me.close();
  const start = (await ids()).join(",");
  await me.jump(11); await me.wait(300);
  const tapped = await tap(me, "pickup", "N01"); await me.wait(2500);
  const after = (await ids()).join(",");
  const rowBtns = await me.pg.$$eval("#stopsBody [data-triptap]", bs => bs.length);
  me.world.counts.North.N05 = 1;
  await me.wait(31000);
  const added = (await ids()).join(",");
  check("T32", "from Start trip only booked stops, next on top, marked at the foot with Undo and no Nobody here; a new seat ahead joins the line",
        before === 10 && start === "Scarisbrick*,Grace,Fountains,Bedford,Pym,Church" &&
        tapped && after === "Grace*,Fountains,Bedford,Pym,Church,Scarisbrick+undo" && rowBtns === 0 &&
        added === "Grace*,Fountains,Westminster,Bedford,Pym,Church,Scarisbrick+undo" && !me.errs.length,
        JSON.stringify({ before, start, tapped, after, rowBtns, added, errs: me.errs }));
  await me.shot("T32-live-line");
  await me.ctx.close();
}

/* T57 — v1.163.0 (Asim, 15 Nov 2026: Wilburn Street came up while he was
   still at Bedford Road). The pop-up waits until the bus is nearer the next
   stop than the one just marked, even with the estimate a minute away. */
if (want("T57")) {
  const world = { checks: okCheck(), counts: { North: { N06: 2, N08: 1 }, South: {} },
                  etas: { North: { N08: T("10:15") }, South: {} } };
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world });
  await startRun(me);
  await me.jump(11); await me.wait(300);
  await tap(me, "pickup", "N06"); await me.wait(400);    /* "Too early for", then again */
  const tapped = await tap(me, "pickup", "N06"); await me.wait(2500);
  const on = () => me.pg.evaluate(() => document.getElementById("pickModal").classList.contains("is-on") &&
    /Wilburn/.test(document.getElementById("pickModal").textContent));
  const dbg = () => me.pg.evaluate(() => ({ id: pickStopId, why: pickWhy, fix: pickFix, served: Object.keys(trip.served||{}), next: pickNext && pickNext.id, t: document.getElementById("pickModal").textContent.slice(0,80) }));
  for (let k = 0; k < 12; k++) { await me.emit({ lat: 53.446071, lng: -2.970485, acc: 8, speed: 11 }); await me.wait(500); }
  const atBedford = await on(); const d1 = await dbg();
  for (let k = 0; k < 10; k++) { await me.emit({ lat: 53.4418, lng: -2.9705, acc: 8, speed: 11 }); await me.wait(500); }
  const nearer = await on();
  check("T57", "the next stop's pop-up waits until the bus is nearer it than the stop just marked",
        tapped && !atBedford && nearer && !me.errs.length, JSON.stringify({ tapped, atBedford, nearer, d1, errs: me.errs }));
  await me.ctx.close();
}

/* T33 — v1.104.0 (Asim). A Defect needs a photo, an Advisory may have one.
   The photo is taken through the phone's picker, shrunk on the phone, and
   sent to the live server after the check, with the check's id and the
   item's name. */
if (want("T33")) {
  const me = await phone({ clock: "2026-09-27T09:40:00+01:00" });
  await me.load(); await me.close(["howDone"]); await me.signIn();
  await me.click("Vehicle check", "#s-hub"); await me.pickBus("NH56 FWP"); await me.onward(); await me.close(["busAskStay"]);
  await me.setInput("miles", "48262"); await me.fuel(12); await me.onward();
  await me.answerStage({ "Keys and remote": { a: "Defect", note: "Remote is defected" } });
  const keysNoPic = await me.pg.evaluate(() => {
    const c = [...document.querySelectorAll("#itemList .item")].find(x => /Keys and remote/.test(x.textContent));
    return !c.querySelector(".addpic");
  });
  await me.onward();
  await me.answerStage({ "Engine oil": { a: "Defect", note: "Engine oil needs top up" },
                         "Coolant": { a: "Advisory", note: "A little low" } });
  const asked = await me.text("#count");
  const held = await me.pg.evaluate(() => { const bs = [...document.querySelectorAll("#footbar button")].filter(b => b.offsetParent); const g = bs[bs.length - 1]; return g.disabled || g.classList.contains("is-off"); });
  const coolantOffered = await me.pg.evaluate(() => {
    const c = [...document.querySelectorAll("#itemList .item")].find(x => /Coolant/.test(x.textContent));
    return !!c.querySelector(".addpic") && c.querySelector(".addpic").offsetParent !== null;
  });
  const input = await me.pg.evaluateHandle(() => [...document.querySelectorAll("#itemList .item")].find(x => /Engine oil/.test(x.textContent)).querySelector("input[type=file]"));
  await input.asElement().setInputFiles(new URL("../../icon-512.png", import.meta.url).pathname);
  await me.wait(1500);
  const thumbs = await me.pg.evaluate(() => [...document.querySelectorAll("#itemList .item")].find(x => /Engine oil/.test(x.textContent)).querySelectorAll(".pic img").length);
  const after = await me.text("#count");
  await me.onward();
  await me.walkaround({});
  await me.pg.evaluate(() => { const b = [...document.querySelectorAll("#jobChips button")].find(x => (x.textContent || "").trim() === "Nothing needed"); if (b) b.click(); });
  await me.setInput("sign", "Sample");
  await me.onward(); await me.wait(2500);
  const chk = me.posted.find(p => p.action === "check");
  const pics = me.posted.filter(p => p.action === "photo").map(p => p.photo);
  const oil = chk && (chk.check.defects || []).find(d => d.name === "Engine oil");
  const ok = keysNoPic && /Add a photo of Engine oil/.test(asked) && held && coolantOffered && thumbs === 1 &&
    after === "Stage complete" && oil && oil.photos === 1 && pics.length === 1 &&
    pics[0].checkId === chk.check.id && pics[0].item === "Engine oil" && pics[0].n === 1 &&
    /^data:image\/jpeg;base64,/.test(pics[0].data) && pics[0].data.length < 1300000 &&
    /^data:image\/jpeg;base64,/.test(pics[0].thumb) && pics[0].thumb.length < 60000 && !me.errs.length;
  check("T33", "a Defect waits for a photo, an Advisory offers one, and the photo follows the check to the live server",
        ok, JSON.stringify({ keysNoPic, asked, held, coolantOffered, thumbs, after, oil, pics: pics.map(p => [p.item, p.n, p.data.length, p.thumb.length]), errs: me.errs }));
  await me.ctx.close();
}

/* T34 — v1.104.1 (Asim). The badge on a bus card names what is overdue
   ("Service overdue"), not just "Renewal overdue"; with nothing overdue it
   names what is due soon. */
if (want("T34")) {
  const me = await phone({ clock: "2026-10-07T09:40:00+01:00", world: { dates: {
    "NH56 FWP": { mot: "2027-04-28", service: "2026-09-30", insurance: "2027-07-08", permit: "2027-01-31" },
    "YS70 PWE": { mot: "2026-10-20", service: "2026-10-25", insurance: "2027-06-26", permit: "2027-01-31" } } } });
  await me.load(); await me.close(["howDone"]); await me.signIn();
  await me.click("Vehicle check", "#s-hub"); await me.wait(800);
  const chips = await me.pg.evaluate(() => Object.fromEntries([...document.querySelectorAll("#vehList .veh")].map(b =>
    [b.querySelector(".veh-plate").textContent, (b.querySelector(".chip.over, .chip.soon") || {}).textContent || ""])));
  const box = await me.pg.evaluate(() => {
    const d = document.createElement("div");
    d.innerHTML = dueHTML(VEHICLES.find(v => v.reg === "NH56 FWP"));
    return d.textContent;
  });
  check("T34", "the badge on a bus card names the overdue or due-soon item, and a service is overdue, not expired",
        chips["NH56 FWP"] === "Service overdue" && chips["YS70 PWE"] === "MOT and Service due soon" &&
        /^Overdue/.test(box) && /Overdue by 7 days/.test(box) && !/Expired|Renewal/.test(box) && !me.errs.length,
        JSON.stringify({ chips, box, errs: me.errs }));
  await me.ctx.close();
}

/* T35 — v1.107.0 (Asim, 11 Oct). A Stops the bus item marked Defect turns
   red, and so does the dash, but nothing pops up and no Call shows until the
   check is submitted. After Submit the Sent screen carries the Call. */
if (want("T35")) {
  const me = await phone({ clock: "2026-09-27T09:40:00+01:00", world: { coordinator: { name: "Bro Calvin", phone: "07399671575" } } });
  await me.load(); await me.close(["howDone"]); await me.signIn();
  await me.click("Vehicle check", "#s-hub"); await me.pickBus("NH56 FWP"); await me.onward(); await me.close(["busAskStay"]);
  await me.setInput("miles", "48262"); await me.fuel(12); await me.onward();
  let mid = null;
  for (let i = 0; i < 8 && (await me.where()) === "s-stage"; i++) {
    const has = await me.pg.evaluate(() => [...document.querySelectorAll("#itemList .item")].some(x => /^Tyres/.test((x.querySelector(".item-name, h3, b, strong") || x).textContent.trim())));
    if (has) {
      await me.answerStage({ "Tyres": { a: "Defect", note: "Cut in the sidewall" } });
      mid = await me.pg.evaluate(() => {
        const d = document.getElementById("dash"), al = d.querySelector(".dash-alert");
        const c = [...document.querySelectorAll("#itemList .item")].find(x => /Tyres/.test(x.textContent));
        return { red: d.classList.contains("is-stop"), banner: getComputedStyle(al).display, itemRed: c.classList.contains("is-def") };
      });
      mid.toast = await me.toast();
      const input = await me.pg.evaluateHandle(() => [...document.querySelectorAll("#itemList .item")].find(x => /Tyres/.test(x.textContent)).querySelector("input[type=file]"));
      await input.asElement().setInputFiles(new URL("../../icon-512.png", import.meta.url).pathname);
      await me.wait(1500);
    } else {
      await me.answerStage({});
    }
    await me.onward();
  }
  await me.pg.evaluate(() => { const b = [...document.querySelectorAll("#jobChips button")].find(x => (x.textContent || "").trim() === "Nothing needed"); if (b) b.click(); });
  await me.setInput("sign", "Sample");
  const review = { at: await me.where(), call: await me.pg.evaluate(() => !!document.querySelector("#verdict .callbtn")),
                   card: await me.text("#verdict h2"),
                   banner: await me.pg.evaluate(() => getComputedStyle(document.querySelector("#dash .dash-alert")).display) };
  await me.onward(); await me.wait(2500);
  const sent = { at: await me.where(), call: await me.pg.evaluate(() => { const a = document.querySelector("#sentVerdict .callbtn"); return a ? a.getAttribute("href") : ""; }),
                 banner: await me.pg.evaluate(() => getComputedStyle(document.querySelector("#dash .dash-alert")).display) };
  check("T35", "a critical Defect turns red with no pop-up and no Call until the check is submitted",
        mid && mid.red && mid.itemRed && mid.banner === "none" && !mid.toast &&
        review.at === "s-review" && review.card === "The bus does not run" && !review.call && review.banner === "none" &&
        sent.at === "s-sent" && sent.call === "tel:07399671575" && sent.banner !== "none" && !me.errs.length,
        JSON.stringify({ mid, review, sent, errs: me.errs }));
  await me.ctx.close();
}

/* T36 — v1.117.0 (Asim, 14 Oct). The hub shows the coming Sunday's check
   and departure; Start the check tells the live server; a coordinator's
   check opens on Full, a driver's has no choice. */
if (want("T36")) {
  const duty = (state) => (post) => ({ ok: true, sunday: "2026-09-27", route: "North",
    check: "09:32", depart: "09:52", state });
  const me = await phone({ clock: "2026-09-27T09:40:00+01:00", world: { duty: duty("late") } });
  await me.load(); await me.close(["howDone"]); await me.signIn(); await me.wait(1200);
  const card = await me.text("#hubDuty");
  await me.click("Vehicle check", "#s-hub"); await me.pickBus("NH56 FWP"); await me.onward(); await me.close(["busAskStay"]);
  const driverMode = await me.pg.evaluate(() => getComputedStyle(document.getElementById("modeCard")).display);
  await me.setInput("miles", "48262"); await me.fuel(12); await me.onward(); await me.wait(800);
  const go = me.posted.find(p => p.action === "checkgo");
  await me.ctx.close();

  const co = await phone({ role: "Coordinator", clock: "2026-09-27T09:40:00+01:00",
                           world: { duty: duty("going"), leadRoles: ["Coordinator"] } });
  await co.load(); await co.close(["howDone"]); await co.signIn(); await co.wait(1200);
  const coCard = await co.text("#hubDuty");
  await co.click("Vehicle check", "#s-hub"); await co.pickBus("NH56 FWP"); await co.onward(); await co.close(["busAskStay"]);
  const mode = await co.pg.evaluate(() => ({
    first: document.querySelector("#modeCard .choose button").id,
    full: document.getElementById("modeFull").classList.contains("on"),
    hint: document.getElementById("modeHint").textContent }));
  check("T36", "the hub card gives check and departure; Start the check is told; a coordinator opens on Full",
        /Today · North/i.test(card) && /Check 09:32 · Depart 09:52/.test(card) && /Vehicle check not started/.test(card) &&
        driverMode === "none" && go && go.checkgo && go.checkgo.reg === "NH56 FWP" &&
        /Vehicle check in progress/.test(coCard) &&
        mode.first === "modeFull" && mode.full && /^\d+ items$/.test(mode.hint) && !me.errs.length && !co.errs.length,
        JSON.stringify({ card, driverMode, go, coCard, mode, errs: me.errs.concat(co.errs) }));
  await co.ctx.close();
}

/* T39 — v1.128.0 (Asim, 18 Oct 2026: "Nobody goes back to pick you when
   you've been left behind"). Only the stretch from the last marked stop to
   the next booked one can be tapped; Undo and the other answer are on the
   last marked stop only, and one step back only. */
if (want("T39")) {
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world: { checks: okCheck() } });
  await startRun(me);
  await me.jump(11); await me.wait(300);
  const has = (sel) => me.pg.evaluate(q => [...document.querySelectorAll(q)].some(x => x.offsetParent), sel);
  const aheadShut = !(await has('[data-triptap="N03"]')) && !(await has('[data-triptap="N05"]'));
  await tap(me, "pickup", "N01"); await me.wait(1500);
  const undo1 = await has('[data-tripundo="N01"]');
  await me.jump(1); await me.wait(300);
  await tap(me, "pickup", "N02"); await me.wait(1500);
  const behind = !(await has('[data-tripundo="N01"]')) && !(await has('.trip-row-btns [data-triptap="N01"]'));
  const undo2 = await has('[data-tripundo="N02"]');
  /* No Someone was here from v1.163.0 (Asim, 15 Nov 2026). */
  const someone = !(await has('[data-triptap="N03"]'));
  const past = !(await has('[data-triptap="N05"]'));
  await me.pg.click('[data-tripundo="N02"]'); await me.wait(600);
  await me.pg.click("#undoYes"); await me.wait(1500);
  const oneStep = !(await has('[data-tripundo="N01"]'));
  const refused = await me.pg.evaluate(() => { tripTap(rotaStops.find(x => x.id === "N05"), "pickup");
                                               return !trip.served.N05; });
  check("T39", "only the stretch to the next booked stop can be tapped; Undo on the last marked stop, one step back",
        aheadShut && undo1 && behind && undo2 && someone && past && oneStep && refused && !me.errs.length,
        JSON.stringify({ aheadShut, undo1, behind, undo2, someone, past, oneStep, refused, errs: me.errs }));
  await me.ctx.close();
}

/* T40 — v1.128.1 (Asim, 18 Oct 2026, "Add 60 s"). A phone that reports its
   speed but never sees the bus move: the next stop is refused at first, and
   taken 60 seconds after the last tap. */
if (want("T40")) {
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world: { checks: okCheck() } });
  await startRun(me);
  await me.jump(11); await me.wait(300);
  await tap(me, "pickup", "N01"); await me.wait(1500);
  const still = { lat: 53.45, lng: -2.94, acc: 8, speed: 0 };
  await me.emit(still); await me.wait(300);
  const tryN02 = () => me.pg.evaluate(() => { tripTap(rotaStops.find(x => x.id === "N02"), "pickup");
                                             return !!trip.served.N02; });
  const early = await tryN02();
  await me.jump(1); await me.emit(still); await me.wait(300);
  const later = await tryN02();
  check("T40", "a phone that never sees the bus move may tap the next stop 60 seconds after the last tap, not before",
        !early && later && !me.errs.length, JSON.stringify({ early, later, errs: me.errs }));
  await me.ctx.close();
}

/* T45 — v1.142.0 (Asim, 2 Nov 2026). Five minutes past Church time with the
   last booked stop unanswered, the pickup pop-up turns red and asks "Did you
   pick up at (stop)?" (from v1.204.0 only with no recent fix away from
   Church); the answer goes as late. Then a
   red "Are you at Church?": Yes is refused until the fence has seen the bus
   back inside, then ends the run. */
if (want("T45")) {
  const world = { checks: okCheck(), counts: { North: { N01: 2 }, South: {} } };
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world });
  await startRun(me);
  await me.jump(2); await me.emit(AWAY); await me.wait(500);
  const box = (id) => me.pg.evaluate((id) => {
    const m = document.getElementById(id);
    const h = m.querySelector("h2");
    return { up: m.classList.contains("is-on"), red: m.classList.contains("is-alert"),
             text: h ? h.textContent.trim() : "" };
  }, id);
  const before = await box("pickModal");
  /* No fix since: from v1.204.0 a fresh fix clearly away from Church holds
     the ask back (T65), and a phone with no location is asked. */
  await me.jump(64); await me.wait(11500);
  const asked = await box("pickModal");
  await me.shot("T45-ask-stop");
  /* ?. so a pop-up that never came up is a ✗ here, not a crash that hides every check after it. */
  await me.pg.evaluate(() => document.querySelector('#pickModal [data-pick="pickup"]')?.click());
  await me.wait(2500);
  const sent = me.posted.map(p => p.trip && (p.trip.events || []).find(e => e.event === "pickup")).find(Boolean) || {};
  await me.wait(11000);
  const church = await box("churchModal");
  await me.shot("T45-ask-church");
  await me.pg.evaluate(() => document.querySelector("[data-churchyes]")?.click()); await me.wait(400);
  const refused = await me.toast();
  await me.emit(CHURCH); await me.wait(500);
  await me.pg.evaluate(() => document.querySelector("[data-churchyes]")?.click()); await me.wait(1500);
  const end = me.posted.map(p => p.trip && (p.trip.events || []).find(e => e.event === "end")).find(Boolean) || {};
  const gone = await box("churchModal");
  check("T45", "past Church time the red pop-up asks about the unanswered stop, then Are you at Church?; Yes needs the fence, then ends the run",
        !before.up && asked.up && asked.red && /^Did you pick up at .+\?$/.test(asked.text) &&
        sent.late === 1 && church.up && church.red && church.text === "Are you at Church?" &&
        /Not at Church/.test(refused) && !!end.at && !gone.up && !me.errs.length,
        JSON.stringify({ before, asked, sent, church, refused, end, gone, errs: me.errs }));
  await me.ctx.close();
}

/* T46 — v1.142.0 (Asim, 2 Nov 2026). A driver who went to the next stop in
   Maps comes back to the app standing at it: the app never saw the bus
   move, but it is at the next stop's pin, far from the last, so the pop-up
   comes up and Picked up goes through. */
if (want("T46")) {
  const world = { checks: okCheck(), counts: { North: { N01: 2, N02: 1 }, South: {} } };
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world });
  await startRun(me);
  await me.jump(11); await me.wait(300);
  await tap(me, "pickup", "N01"); await me.wait(1500);
  const N01 = { lat: 53.449234, lng: -2.936301, acc: 8, speed: 0 };
  await me.emit(N01); await me.wait(4000); await me.emit(N01); await me.wait(11000);
  const atLast = await me.pg.evaluate(() => document.getElementById("pickModal").classList.contains("is-on"));
  await me.jump(8);
  for (let i = 0; i < 5; i++) { await me.emit(AWAY); await me.wait(1000); }
  await me.wait(10000);
  const up = await me.pg.evaluate(() => {
    const m = document.getElementById("pickModal");
    return { up: m.classList.contains("is-on"), text: (document.getElementById("pickTitle") || {}).textContent || "" };
  });
  if (up.up) await me.pg.evaluate(() => document.querySelector('#pickModal [data-pick="pickup"]').click());
  await me.wait(2000);
  const sent = me.posted.map(p => p.trip && (p.trip.events || []).find(e => e.event === "pickup" && e.stopId === "N02")).find(Boolean) || {};
  check("T46", "back from Maps standing at the next stop, never seen moving: the pop-up comes up there and Picked up goes",
        !atLast && up.up && /Grace Road/.test(up.text) && !!sent.at && !me.errs.length,
        JSON.stringify({ atLast, up, sent, errs: me.errs }));
  await me.ctx.close();
}

/* T47 — v1.143.0 (Asim, 2 Nov 2026). The sent check is a final arrival: a
   swipe back from it goes home, never into the check, also after a look at
   Stops and bookings. From Start trip on, Back on Stops goes home, never to
   the sent check, with the PIN kept while the run is live. */
if (want("T47")) {
  const sent = async () => {
    const me = await phone({ clock: "2026-09-27T09:50:00+01:00", world: { checks: okCheck() } });
    await me.load(); await me.close(["howDone"]);
    await me.signIn();
    await me.fullCheck({ bus: "NH56 FWP" });
    await me.close();
    return me;
  };
  const a = await sent();
  const at1 = await a.where();
  await a.pg.goBack(); await a.wait(600);
  const back1 = await a.where();
  await a.ctx.close();

  const b = await sent();
  await b.click("Start your run", "#footbar"); await b.wait(1300); await b.close();
  const at2 = await b.where();
  await b.clickId("stopsBack"); await b.wait(400);
  const back2 = await b.where();
  await b.pg.goBack(); await b.wait(600);
  const back3 = await b.where();
  await b.ctx.close();

  const c = await sent();
  await c.click("Start your run", "#footbar"); await c.wait(1300); await c.close();
  await c.jump(11);
  await c.click("Start trip · NH56 FWP", "#s-stops"); await c.wait(1500); await c.close();
  await c.clickId("stopsBack"); await c.wait(500);
  const back4 = await c.where();
  const pin = await c.pg.evaluate(() => !pinGateNeeded());
  await c.click("Stops and bookings", "#s-hub"); await c.wait(1200); await c.close();
  await c.pg.evaluate(() => tripAutoEnd()); await c.wait(500);
  await c.clickId("stopsBack"); await c.wait(400);
  const back5 = await c.where();
  check("T47", "the sent check is final: back from it goes home; from Start trip, Back on Stops goes home with the PIN kept",
        at1 === "s-sent" && back1 === "s-hub" && at2 === "s-stops" && back2 === "s-sent" && back3 === "s-hub" &&
        back4 === "s-hub" && pin && back5 === "s-hub" && !c.errs.length,
        JSON.stringify({ at1, back1, at2, back2, back3, back4, pin, back5, errs: c.errs }));
  await c.ctx.close();
}

/* T48 — v1.143.0. Started from the sent check and ended at Church, Done on
   Stops goes straight home, the check cleared. */
if (want("T48")) {
  const me = await phone({ clock: "2026-09-27T09:50:00+01:00", world: { checks: okCheck() } });
  await me.load(); await me.close(["howDone"]);
  await me.signIn();
  await me.fullCheck({ bus: "NH56 FWP" });
  await me.close();
  await me.click("Start your run", "#footbar"); await me.wait(1300); await me.close();
  await me.jump(11);
  await me.click("Start trip · NH56 FWP", "#s-stops"); await me.wait(1500); await me.close();
  await me.pg.evaluate(() => tripAutoEnd()); await me.wait(800);
  const noDone = await footGone(me);
  await me.clickId("stopsBack"); await me.wait(500);
  const where = await me.where();
  const cleared = await me.pg.evaluate(() => st.veh === null);
  check("T48", "after the run ends, no Done on Stops; Back goes home, not to the sent check",
        noDone && where === "s-hub" && cleared && !me.errs.length, JSON.stringify({ noDone, where, cleared, errs: me.errs }));
  await me.ctx.close();
}

/* T49 — HAND OVER (v1.144.0, Asim, 2 Nov 2026). A coordinator hands the run
   to another driver: the phone that was driving lets it go and says to whom. */
if (want("T49")) {
  const me = await phone({ clock: "2026-09-27T09:50:00+01:00", world: { checks: okCheck() } });
  await startRun(me);
  const before = await me.pg.evaluate(() => trip.id);
  const t = me.world.trips.North;
  t.driver = "Bro Somebody"; t.handed = { from: "x", to: "Bro Somebody", at: Date.now() };
  await me.pg.evaluate(() => rotaCountsFetch()); await me.wait(1500);
  const after = await me.pg.evaluate(() => ({ id: trip.id, toast: document.getElementById("toast").textContent }));
  check("T49", "a run handed to another driver is let go on this phone, with whose it is now",
        !!before && after.id === "" && after.toast === "Run handed to Bro Somebody." && !me.errs.length,
        JSON.stringify({ before, after, errs: me.errs }));
  await me.ctx.close();
}

/* T50 — and the driver it was handed to picks it up on its route, wherever
   the rota has him, with the stops already marked. */
if (want("T50")) {
  const me = await phone({ clock: "2026-09-27T10:20:00+01:00", world: { checks: okCheck() } });
  await me.load(); await me.close(["howDone"]);
  await me.signIn();
  const name = await me.pg.evaluate(() => st.driver);
  me.world.trips.North = { trip: "t-handed", route: "North", reg: "NH56 FWP", driver: name,
    started: Date.parse("2026-09-27T09:52:00+01:00"), ended: 0,
    served: { N01: { at: Date.parse("2026-09-27T10:04:00+01:00"), event: "pickup" } },
    lastStop: "", lastAt: 0, offset: null, handed: { from: "Bro Somebody", to: name, at: Date.now() } };
  me.world.myRun = "North";
  await me.pg.evaluate(() => rotaCountsFetch()); await me.wait(1200);
  await me.toStops(); await me.close(); await me.wait(1500);
  const got = await me.pg.evaluate(() => ({ route: rotaMyRoute(), id: trip.id, served: Object.keys(trip.served || {}) }));
  check("T50", "the driver a run is handed to picks it up on its route, its marked stops kept",
        got.route === "North" && got.id === "t-handed" && got.served.join() === "N01" && !me.errs.length,
        JSON.stringify({ got, errs: me.errs }));
  await me.ctx.close();
}

/* T51 — HAND OVER ASKED (v1.145.0, Asim, 2 Nov 2026). The driver holding
   today's run asks from the duty card: picks a name, confirms, and the card
   reads waiting. */
if (want("T51")) {
  const me = await phone({ clock: "2026-09-27T10:20:00+01:00", world: { checks: okCheck(),
    duty: () => ({ ok: true, sunday: "2026-09-27", route: "", hand: { route: "North", ask: null } }) } });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.wait(1500);
  const btn = await me.pg.evaluate(() => !!document.getElementById("handBtn"));
  await me.pg.evaluate(() => document.getElementById("handBtn").click()); await me.wait(300);
  const to = await me.pg.evaluate(() => { const b = document.querySelector("#undoBody [data-handto]"); b.click(); return b.getAttribute("data-handto"); });
  await me.wait(300);
  const ask = await me.pg.evaluate(() => document.getElementById("undoTitle").textContent);
  await me.pg.evaluate(() => document.getElementById("undoYes").click()); await me.wait(1500);
  const sent = (me.world.handasks || [])[0] || {};
  const card = await me.pg.evaluate(() => document.getElementById("hubDuty").textContent);
  check("T51", "the driver asks to hand his run over from the duty card; it reads waiting",
        btn && ask === "Ask to hand North to " + to + "?" && sent.to === to && sent.route === "North" &&
        card.indexOf("Hand over to " + to) !== -1 && card.indexOf("Waiting for a coordinator") !== -1 && !me.errs.length,
        JSON.stringify({ btn, ask, sent, card, errs: me.errs }).slice(0, 600));
  await me.ctx.close();
}

/* T52 — an ask made with no signal is kept and sent when signal returns
   (v1.146.0). */
if (want("T52")) {
  const me = await phone({ clock: "2026-09-27T10:20:00+01:00", world: { checks: okCheck(),
    duty: () => ({ ok: true, sunday: "2026-09-27", route: "", hand: { route: "North", ask: null } }) } });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.wait(1500);
  await me.ctx.setOffline(true);
  await me.pg.evaluate(() => document.getElementById("handBtn").click()); await me.wait(300);
  const to = await me.pg.evaluate(() => { const b = document.querySelector("#undoBody [data-handto]"); b.click(); return b.getAttribute("data-handto"); });
  await me.wait(300);
  await me.pg.evaluate(() => document.getElementById("undoYes").click()); await me.wait(800);
  const off = await me.pg.evaluate(() => document.getElementById("hubDuty").textContent);
  const sentOff = (me.world.handasks || []).length;
  await me.ctx.setOffline(false); await me.wait(2500);
  const sent = (me.world.handasks || [])[0] || {};
  const on = await me.pg.evaluate(() => document.getElementById("hubDuty").textContent);
  check("T52", "a hand over asked with no signal is kept, then sent when signal returns",
        /Not sent yet/.test(off) && sentOff === 0 && sent.to === to && /Waiting for a coordinator/.test(on) && !me.errs.length,
        JSON.stringify({ off, sentOff, sent, on, errs: me.errs }).slice(0, 600));
  await me.ctx.close();
}

/* T53 — COVER (v1.153.0, Asim, 8 Nov 2026). A Cover request names the
   driver covering him and may be Morning only; with nobody named it is not sent. */
if (want("T53")) {
  const me = await phone({ clock: "2026-09-26T19:00:00+01:00" });
  const sent = [];
  me.pg.on("request", (r) => {
    if (r.method() !== "POST") return;
    try { const b = JSON.parse(r.postData() || "{}"); if (b.action === "rotaRequest") sent.push(b.request); }
    catch (e) {}
  });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.close();
  const key = "2026-10-04";
  await me.pg.evaluate((k) => rotaOpenRequest(k), key);
  await me.wait(400);
  await me.pg.selectOption("#rotaReqType", "Request cover");
  await me.wait(100);
  const shown = await me.pg.evaluate(() => document.getElementById("rotaCoverField").style.display !== "none" &&
                                           document.getElementById("rotaSwapField").style.display === "none");
  const names = await me.pg.$$eval("#rotaCoverBy option", (o) => o.map((x) => x.value).filter(Boolean));
  await me.setInput("rotaReqReason", "Car broke down");
  await me.clickId("rotaSubmitRequest");
  await me.wait(400);
  const refused = await me.pg.evaluate(() => document.getElementById("toast").textContent);
  const before = sent.length;
  await me.pg.selectOption("#rotaCoverBy", names[0] || "");
  await me.pg.evaluate(() => { document.getElementById("rotaCoverMorning").checked = true; });
  await me.clickId("rotaSubmitRequest");
  await me.wait(1500);
  const rq = sent[0] || {};
  check("T53", "a Cover request names who covers, Morning only ticked; with nobody named it is not sent",
        shown && names.length > 0 && names.indexOf("Bro Sample") === -1 && /Choose who covers\./.test(refused) && before === 0 &&
        rq.type === "Request cover" && rq.coverBy === names[0] && rq.morning === true && !me.errs.length,
        JSON.stringify({ shown, names, refused, before, rq, errs: me.errs }).slice(0, 600));
  await me.ctx.close();
}

/* T54 — ONE CHECK, NOT TWO (v1.156.0, Asim, 8 Nov 2026). A bus checked today
   says so on the bus list, choosing it asks "Check again?" (Cancel keeps it
   unchosen, Check again chooses it), and a driver with no duty card who sent
   a check today sees "Vehicle check done" on home. */
if (want("T54")) {
  const other = "Bro Other";
  const me = await phone({ clock: "2026-09-27T10:05:00+01:00", world: {
    checks: { "YS70 PWE": { state: "ok", at: T("09:58"), driver: other, id: "c9" } },
    duty: () => ({ ok: true, sunday: "2026-09-27", route: "" }) } });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.close(); await me.wait(800);
  const homeBefore = await me.pg.evaluate(() => document.getElementById("hubDuty").textContent);
  await me.click("Vehicle check", "#s-hub"); await me.wait(1500);
  const chips = await me.pg.evaluate(() => Object.fromEntries([...document.querySelectorAll("#vehList .veh")].map(b =>
    [b.querySelector(".veh-plate").textContent, (b.querySelector(".chip.done") || {}).textContent || ""])));
  const tapBus = (reg) => me.pg.evaluate((r) => [...document.querySelectorAll("#vehList .veh")]
    .find(b => b.querySelector(".veh-plate").textContent === r).click(), reg);
  await tapBus("YS70 PWE"); await me.wait(300);
  const ask = await me.pg.evaluate(() => document.getElementById("undoTitle").textContent);
  await me.pg.evaluate(() => document.getElementById("undoKeep").click()); await me.wait(200);
  const afterCancel = await me.pg.evaluate(() => st.veh ? st.veh.reg : "");
  await tapBus("YS70 PWE"); await me.wait(300);
  await me.pg.evaluate(() => document.getElementById("undoYes").click()); await me.wait(300);
  const afterYes = await me.pg.evaluate(() => st.veh ? st.veh.reg : "");
  await tapBus("NH56 FWP"); await me.wait(300);
  const plain = await me.pg.evaluate(() => (st.veh ? st.veh.reg : "") + "|" +
    document.getElementById("undoModal").classList.contains("is-on"));
  /* His own check, as the board has it: home says it went in. */
  const home = await me.pg.evaluate((who) => {
    tripChecks = { "YS70 PWE": { state: "ok", at: Date.parse("2026-09-27T09:58:00+01:00"), driver: who, id: "c9" } };
    tripChecksDay = new Date().toDateString();
    show("hub"); dutyPaint();
    return document.getElementById("hubDuty").textContent;
  }, SAMPLE);
  check("T54", "a bus checked today says so, choosing it asks Check again?, and home shows the check sent",
        homeBefore === "" && chips["YS70 PWE"] === "Checked 09:58 · " + other && chips["NH56 FWP"] === "" &&
        ask === "YS70 PWE was checked at 09:58 by " + other + ". Check again?" &&
        afterCancel === "" && afterYes === "YS70 PWE" && plain === "NH56 FWP|false" &&
        /Today · YS70 PWE/.test(home) && /Vehicle check done ✓/.test(home) && /Sent 09:58/.test(home) && !me.errs.length,
        JSON.stringify({ homeBefore, chips, ask, afterCancel, afterYes, plain, home, errs: me.errs }).slice(0, 700));
  await me.ctx.close();
}

/* T55 — NEEDS FUEL LOCKED ON at 1/4 or less (v1.160.0 at 3/8; 1/4 from v1.169.0, Asim, 15 Nov 2026):
   ticked by itself, cannot be unticked, and Nothing needed cannot clear it. */
if (want("T55")) {
  const me = await phone({ clock: "2026-09-27T09:20:00+01:00" });
  await me.load(); await me.close(["howDone"]);
  await me.signIn();
  await me.fullCheck({ fuel: 4, jobs: ["Needs fuel", "Nothing needed"], stopAtReview: true });
  const chips = await me.pg.evaluate(() => [...document.querySelectorAll("#jobChips button")].map(b => b.textContent.trim() + ":" + (b.className === "on" ? "on" : "off") + ":" + (b.disabled ? "locked" : "open")));
  await me.onward(); await me.wait(1500);
  const chk = me.posted.find(p => p.action === "check");
  const jobs = chk && chk.check.jobs;
  check("T55", "1/4: Needs fuel ticked, locked on, and Nothing needed cannot clear it",
        chips.includes("Needs fuel:on:locked") && chips.includes("Nothing needed:off:locked") &&
        Array.isArray(jobs) && jobs.indexOf("Needs fuel") !== -1 && !me.errs.length,
        JSON.stringify({ chips, jobs, errs: me.errs }));
  await me.ctx.close();
}

/* T55b — 3/8 NO LONGER LOCKS Needs fuel (v1.169.0, Asim, 15 Nov 2026), and
   the slider follows a finger step by step: 2/16 slid to 6/16 reads "3/8". */
if (want("T55b")) {
  const me = await phone({ clock: "2026-09-27T09:20:00+01:00" });
  await me.load(); await me.close(["howDone"]);
  await me.signIn();
  /* The fuel step slides with the mouse held down, from 2/16 to 6/16. */
  let seen = [], read = "", hint = "", knob = "";
  me.fuel = async () => {
    const tr = me.pg.locator("#fuelBar .fg-track");
    await tr.scrollIntoViewIfNeeded();
    const bb = await tr.boundingBox();
    const y = bb.y + bb.height / 2, x = (n) => bb.x + bb.width * n / 16;
    await me.pg.mouse.move(x(2), y); await me.pg.mouse.down();
    for (let s = 2.2; s <= 6.01; s += 0.4) { await me.pg.mouse.move(x(s), y); seen.push(await me.text("#fuelBar .fg-read")); }
    await me.pg.mouse.up();
    await me.wait(200);
    read = await me.text("#fuelBar .fg-read"); hint = await me.text("#fuelHint");
    knob = await me.pg.evaluate(() => document.querySelector("#fuelBar .fg-knob").style.left);
    await me.shot("T55b-fuel-3-8");
  };
  await me.fullCheck({ jobs: ["Nothing needed"], stopAtReview: true });
  const chips = await me.pg.evaluate(() => [...document.querySelectorAll("#jobChips button")].map(b => b.textContent.trim() + ":" + (b.className === "on" ? "on" : "off") + ":" + (b.disabled ? "locked" : "open")));
  const steps = [...new Set(seen.filter(Boolean))].join(" ");
  check("T55b", "a slide from 2/16 stops on every step on the way to 3/8; 3/8 is Getting low and does not lock Needs fuel",
        read === "3/8" && knob === "37.5%" && steps === "3/16 1/4 5/16 3/8" && /Getting low/.test(hint) &&
        chips.includes("Needs fuel:off:open") && chips.includes("Nothing needed:on:open") && !me.errs.length,
        JSON.stringify({ read, knob, steps, hint, chips, errs: me.errs }));
  await me.ctx.close();
}

/* T56 — due dates from 60 days, as the coordinator app (v1.161.0, Asim,
   14 Nov 2026), a parking permit from 30 days (v1.168.0, 15 Nov 2026): an
   MOT 48 days off shows; a permit 30 days off shows, 31 days off does not. */
if (want("T56")) {
  const me = await phone({ clock: "2026-11-14T09:40:00+00:00", world: { dates: {
    "NH56 FWP": { mot: "2027-04-28", service: "2027-06-30", insurance: "2027-07-08", permit: "2026-12-14" },
    "YS70 PWE": { mot: "2027-01-01", service: "2027-06-25", insurance: "2027-06-26", permit: "2026-12-15" } } } });
  await me.load(); await me.close(["howDone"]); await me.signIn();
  await me.click("Vehicle check", "#s-hub"); await me.wait(800);
  const chips = await me.pg.evaluate(() => Object.fromEntries([...document.querySelectorAll("#vehList .veh")].map(b =>
    [b.querySelector(".veh-plate").textContent, (b.querySelector(".chip.over, .chip.soon") || {}).textContent || ""])));
  const box = await me.pg.evaluate(() => {
    const d = document.createElement("div");
    d.innerHTML = dueHTML(VEHICLES.find(v => v.reg === "NH56 FWP"));
    return d.textContent;
  });
  check("T56", "an MOT 48 days off and a parking permit 30 days off show on the bus card and Before you start; a permit 31 days off does not",
        chips["NH56 FWP"] === "Parking permit due soon" && chips["YS70 PWE"] === "MOT due soon" &&
        /Coming up/.test(box) && /Due in 30 days · 14\/12\/2026/.test(box) && !me.errs.length,
        JSON.stringify({ chips, box, errs: me.errs }));
  await me.ctx.close();
}

/* T58 — v1.166.0 (Asim, 15 Nov 2026). A check that cannot go on says so in
   the red box with bold white text, naming the item; OK goes to it. An
   Advisory or Defect with all it needs moves on to the next item by itself:
   Done on the keyboard, or the Defect's first photo coming in. */
if (want("T58")) {
  const me = await phone({ clock: "2026-09-27T09:40:00+01:00" });
  await me.pg.setViewportSize({ width: 390, height: 760 });
  await me.load(); await me.close(["howDone"]); await me.signIn();
  await me.click("Vehicle check", "#s-hub"); await me.pickBus("NH56 FWP"); await me.onward(); await me.close(["busAskStay"]);
  await me.setInput("miles", "48262"); await me.fuel(12); await me.onward();
  await me.answerStage({}); await me.onward();
  /* Stage two: Engine oil a Defect with words and no photo. */
  await me.answerStage({ "Engine oil": { a: "Defect", note: "Engine oil needs top up" } });
  await me.onward();
  const box = () => me.pg.evaluate(() => {
    const m = document.getElementById("checkModal"), sh = m.querySelector(".pick-sheet"), h = m.querySelector("h2");
    return { on: m.classList.contains("is-on"), line: h ? h.textContent : "",
             bg: getComputedStyle(sh).backgroundColor, fw: h ? getComputedStyle(h).fontWeight : "" };
  });
  const photo = await box();
  await me.pg.screenshot({ path: (process.env.SHOTS || "/tmp") + "/T58-photo-needed.png" });
  await me.pg.evaluate(() => document.querySelector("#checkModal [data-checkok]").click()); await me.wait(900);
  const shut = !(await box()).on;
  const atOil = await me.pg.evaluate(() => { const r = document.getElementById("item-oil").getBoundingClientRect(); return r.top > 0 && r.top < innerHeight; });
  /* Unanswered first, in screen order. */
  await me.pg.evaluate(() => { delete st.res.oil; renderStage(); paintFoot(); });
  await me.onward();
  const answer = (await box()).line;
  await me.pg.evaluate(() => document.querySelector("#checkModal [data-checkok]").click()); await me.wait(400);
  /* Defect, words, then the photo: the next item comes to the top. */
  const items = await me.pg.evaluate(() => [...document.querySelectorAll("#itemList .item")].map(x => x.id));
  const topOf = (id) => me.pg.evaluate(i => Math.round(document.getElementById(i).getBoundingClientRect().top), id);
  await me.pg.click("#item-oil .def"); await me.wait(300);
  await me.pg.keyboard.type("Low on the dipstick"); await me.wait(100);
  const oilNext = items[items.indexOf("item-oil") + 1];
  const input = await me.pg.$("#item-oil input[type=file]");
  await me.pg.evaluate(() => document.activeElement.blur());
  await me.wait(100);
  await input.setInputFiles(new URL("../../icon-512.png", import.meta.url).pathname);
  await me.wait(2200);
  const afterPhoto = await topOf(oilNext);
  /* Advisory, words, Done on the keyboard: the next item comes to the top. */
  const adv = items[items.indexOf("item-oil") + 1], advNext = items[items.indexOf(adv) + 1];
  await me.pg.click("#" + adv + " .adv"); await me.wait(300);
  await me.pg.keyboard.type("A little low"); await me.pg.keyboard.press("Enter"); await me.wait(1400);
  const afterDone = await topOf(advNext);
  const advNote = await me.pg.evaluate(i => st.res[i.slice(5)].note, adv);
  await me.pg.screenshot({ path: (process.env.SHOTS || "/tmp") + "/T58-advisory-moved-on.png" });
  const dash = await me.pg.evaluate(() => Math.round(document.getElementById("dash").getBoundingClientRect().height));
  const nearTop = (y) => y >= dash && y <= dash + 60;
  check("T58", "a blocked check shows the red box naming the item, OK goes to it, and a complete Advisory or Defect moves on",
        photo.on && photo.line === "Photo needed: Engine oil." && photo.bg === "rgb(168, 35, 27)" && +photo.fw >= 700 &&
        shut && atOil && /^Answer needed: Engine oil\.$/.test(answer) &&
        nearTop(afterPhoto) && nearTop(afterDone) && advNote === "A little low" && !me.errs.length,
        JSON.stringify({ photo, shut, atOil, answer, afterPhoto, afterDone, dash, advNote, items, errs: me.errs }));
  await me.ctx.close();
}

/* T59 — from v1.167.0 (Asim, 15 Nov 2026): on the road, the map button sits
   on the booked line under the stop name, never beside the name. */
if (want("T59")) {
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00",
    world: { checks: okCheck(), etas: { North: { N02: T("10:27") } }, offset: { North: 5 } } });
  await startRun(me);
  await me.wait(5600);
  const r = await me.pg.evaluate(() => {
    const row = document.querySelector("#s-stops .stop-row.trip-next");
    if (!row) return { row: false };
    const go = row.querySelector(".stop-go"), line = go && go.closest(".stop-line"),
          n = line && line.querySelector(".stop-n"), name = row.querySelector(".stop-name");
    const name1 = name && name.firstChild && name.firstChild.nodeType === 3 ? name.firstChild.textContent : "";
    const rg = document.createRange(); if (name && name.firstChild) rg.selectNode(name.firstChild);
    const nb = name && name.firstChild ? rg.getBoundingClientRect() : { bottom: 0 };
    const gb = go ? go.getBoundingClientRect() : { top: 0 }, cb = n ? n.getBoundingClientRect() : { top: 0, bottom: 0 };
    return { row: true, go: !!go, inLine: !!line, n: n ? n.textContent : "", name1,
             below: gb.top >= nb.bottom - 1, sameLine: gb.top < cb.bottom && gb.bottom > cb.top };
  });
  await me.pg.screenshot({ path: (process.env.SHOTS || "/tmp") + "/T59-map-on-booked-line.png" });
  check("T59", "the map button sits on the booked line, under the stop name",
        r.row && r.go && r.inLine && /booked/i.test(r.n) && r.below && r.sameLine && !me.errs.length,
        JSON.stringify({ r, errs: me.errs }));
  await me.ctx.close();
}

/* T60 — Bus used (v1.191.0, Asim, 25 Nov 2026): a weekday trip from the
   first screen, no check; sent with his name; a ✓ on the first screen. */
if (want("T60")) {
  const me = await phone({ clock: "2026-09-29T19:00:00+01:00" });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.close();
  await me.clickId("toUsed"); await me.wait(400);
  const title = await me.text("#dashTitle");
  await me.pg.click('#usedBus button[data-reg="NH56 FWP"]');
  const days = await me.pg.$$eval('#usedDay option', (o) => o.map((x) => x.textContent));
  await me.pg.selectOption('#usedDay', '2026-09-28');
  await me.pg.fill("#usedTaken", "48262");
  await me.pg.fill("#usedMiles", "48296");
  await me.pg.evaluate(() => { const b = [...document.querySelectorAll("#footbar button")].find(x => x.textContent === "Save"); b.click(); });
  await me.wait(300);
  const refused = await me.text("#usedSay");
  const box = await me.pg.$eval("#usedFuel .fg-track", (t) => { const r = t.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
  await me.pg.mouse.click(box.x + box.w * 6 / 16 - 2, box.y + box.h / 2);
  await me.wait(200);
  await me.pg.screenshot({ path: (process.env.SHOTS || "/tmp") + "/T60-bus-used.png" });
  await me.pg.evaluate(() => { const b = [...document.querySelectorAll("#footbar button")].find(x => x.textContent === "Save"); b.click(); });
  await me.wait(1200);
  const sent = me.posted.filter(p => p.action === "busused").pop() || {};
  const card = await me.text("#hubUsed");
  await me.pg.screenshot({ path: (process.env.SHOTS || "/tmp") + "/T60-bus-used-saved.png" });
  const u = sent.used || {};
  check("T60", "Bus used: the screen, a refusal without fuel, sent with his name, a ✓ on the first screen",
        /^bus used$/i.test(title) && days.length === 2 && days[0] === "Tue 29 Sep" && days[1] === "Mon 28 Sep" && /fuel/i.test(refused) && u.reg === "NH56 FWP" && u.day === "2026-09-28" && u.taken === 48262 &&
        u.miles === 48296 && u.fuel === "3/8 tank" && u.driver && /48,296 ✓/.test(card) && !me.errs.length,
        JSON.stringify({ title, days, refused, u, card, errs: me.errs }));
  await me.ctx.close();
}

/* T61 — Bus used with one reading and Fuel not noted (v1.192.0, Asim,
   25 Nov 2026): the mileage when taken alone; fuel left blank. */
if (want("T61")) {
  const me = await phone({ clock: "2026-09-29T19:00:00+01:00" });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.close();
  await me.clickId("toUsed"); await me.wait(400);
  await me.pg.click('#usedBus button[data-reg="NH56 FWP"]');
  const save = () => me.pg.evaluate(() => { const b = [...document.querySelectorAll("#footbar button")].find(x => x.textContent === "Save"); b.click(); });
  await save(); await me.wait(300);
  const noMiles = await me.text("#usedSay");
  await me.pg.fill("#usedTaken", "48262");
  await save(); await me.wait(300);
  const noFuel = await me.text("#usedSay");
  const seen = await me.pg.isVisible("#usedNoFuel");
  await me.pg.click("#usedNoFuel"); await me.wait(200);
  const taken = await me.pg.$eval("#usedTaken", (i) => i.value);
  await me.pg.screenshot({ path: (process.env.SHOTS || "/tmp") + "/T61-fuel-not-noted.png" });
  await save(); await me.wait(1200);
  const u = (me.posted.filter(p => p.action === "busused").pop() || {}).used || {};
  const card = await me.text("#hubUsed");
  await me.pg.screenshot({ path: (process.env.SHOTS || "/tmp") + "/T61-saved.png" });
  check("T61", "Bus used: one reading is enough; Fuel not noted sends blank fuel",
        /taken or when left/.test(noMiles) && /Fuel not noted/.test(noFuel) && seen && taken === "48262" && u.taken === 48262 && u.miles === null &&
        u.fuel === "" && u.fuelNotNoted === true && /48,262 ✓/.test(card) && /Fuel not noted/.test(card) && !me.errs.length,
        JSON.stringify({ noMiles, noFuel, seen, taken, u, card, errs: me.errs }));
  await me.ctx.close();
}

/* T62 — Skip (v1.196.0, Asim, 29 Nov 2026). The next stop's line carries a
   Skip button; Skip asks first, then sends the stop to the end, before
   Church. Once every other booked stop is answered: Continue to it, or Go to
   Church. Go to Church sends "tochurch"; then the Church pop-up, and back
   inside the fence it counts down "Trip ending in" to the run's own end. */
async function skipWorld() {
  const etas = { North: {}, South: {} };
  const world = { checks: okCheck(), etas, counts: { North: { N01: 2, N03: 1, N05: 2 }, South: {} } };
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world });
  await startRun(me);
  await me.jump(11); await tap(me, "pickup", "N01"); await me.wait(3500);
  const order = () => me.pg.evaluate(() => [...document.querySelectorAll("#stopsBody .stop-row")].map((r) =>
    ((r.querySelector(".stop-name") || {}).textContent || "").split(/[ ,]/)[0] +
    (r.classList.contains("trip-next") ? "*" : "") + (r.classList.contains("trip-skipped") ? "~" : "")));
  const ask = () => me.pg.evaluate(() => {
    const m = document.getElementById("churchModal");
    return { up: m.classList.contains("is-on"), title: (document.getElementById("churchTitle") || {}).textContent || "",
             go: !!m.querySelector("[data-skipgo]"), church: !!m.querySelector("[data-skipchurch]"),
             goText: ((m.querySelector("[data-skipgo]") || {}).textContent || "").trim(),
             keep: ((m.querySelector(".church-keep") || {}).textContent || "").trim() };
  });
  return { me, etas, order, ask };
}
const sent = (me, kind) => me.posted.map(p => p.trip && (p.trip.events || []).find(e => e.event === kind)).filter(Boolean);
if (want("T62")) {
  const { me, etas, order, ask } = await skipWorld();
  const btn = await me.pg.evaluate(() => { const b = document.querySelector('[data-tripskip="N03"]'); return b ? b.textContent.trim() : ""; });
  await me.shot("T62-skip-button");
  await me.pg.evaluate(() => document.querySelector('[data-tripskip="N03"]').click()); await me.wait(300);
  const confirm = await me.text("#undoTitle");
  await me.shot("T62-skip-confirm");
  await me.pg.evaluate(() => document.getElementById("undoYes").click()); await me.wait(3500);
  const skip = sent(me, "skip")[0] || {};
  const after = await order();
  await me.shot("T62-skipped");
  await me.jump(22); await tap(me, "pickup", "N05"); await me.wait(3500);
  const a1 = await ask();
  await me.shot("T62-continue-or-church");
  await me.pg.evaluate(() => document.querySelector("[data-skipchurch]").click()); await me.wait(3500);
  const tc = sent(me, "tochurch")[0] || {};
  etas.North.N09 = T("10:58");
  await me.clickId("stopsBack"); await me.toStops(); await me.close(); await me.wait(1500);
  const church = await ask();
  await me.jump(1); await me.emit(AWAY); await me.wait(500);
  await me.jump(1); await me.emit(CHURCH); await me.wait(2500);
  const count = await ask();
  await me.shot("T62-countdown");
  check("T62", "Skip on the next stop's line, asked first; the stop waits before Church; then Continue or Go to Church; Go to Church sent; countdown inside the fence",
        btn === "Skip" && confirm === "Skip Little Kings & Queens Nursery, Litherland Road?" &&
        skip.stopId === "N03" && after[0] === "Westminster*" && after[1] === "Little~" && after[2] === "Church" &&
        a1.up && a1.go && a1.church && /^Continue to /.test(a1.goText) &&
        tc.stopId === "N03" && church.up && /Church about/.test(church.title) &&
        count.up && /^Trip ending in 0:\d\d$/.test(count.title) && !me.errs.length,
        JSON.stringify({ btn, confirm, skip, after, a1, tc, church, count, errs: me.errs }));
  await me.ctx.close();
}

/* T63 — Skip, then Continue: the skipped stop is the next stop again, and
   Picked up marks it. */
if (want("T63")) {
  const { me, order, ask } = await skipWorld();
  await me.pg.evaluate(() => document.querySelector('[data-tripskip="N03"]').click()); await me.wait(300);
  await me.pg.evaluate(() => document.getElementById("undoYes").click()); await me.wait(3500);
  await me.jump(22); await tap(me, "pickup", "N05"); await me.wait(3500);
  await me.pg.evaluate(() => document.querySelector("[data-skipgo]").click()); await me.wait(800);
  const gone = await ask();
  const now = await order();
  await me.jump(2); const tapped = await tap(me, "pickup", "N03"); await me.wait(3500);
  const picks = sent(me, "pickup").map(e => e.stopId);
  check("T63", "Continue: the skipped stop is next again, and Picked up marks it",
        !gone.up && now[0].endsWith("*") && tapped && picks.indexOf("N03") !== -1 && !sent(me, "tochurch").length && !me.errs.length,
        JSON.stringify({ gone, now, tapped, picks, errs: me.errs }));
  await me.ctx.close();
}

/* T64 — v1.198.0 (Asim, 30 Nov 2026). Start trip shows the Church pop-up's
   red line once, "Do not close or lock until Church", with OK. */
if (want("T64")) {
  const world = { checks: okCheck() };
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.toStops(); await me.close();
  await me.jump(1);
  const before = await me.sheetsUp();
  await me.click("Start trip · NH56 FWP", "#s-stops"); await me.wait(1300);
  await me.close(["alertAskNot", "howDone", "pinModalNot"]);
  const up = await me.pg.evaluate(() => { const m = document.getElementById("keepModal");
    const t = document.getElementById("keepTitle");
    return { on: m.classList.contains("is-on"), text: t.textContent,
             red: getComputedStyle(t).color === getComputedStyle(document.documentElement).getPropertyValue("--stop").trim() ||
                  t.classList.contains("church-keep") }; });
  await me.shot("T64-keep-open");
  await me.pg.evaluate(() => document.getElementById("keepOk").click()); await me.wait(300);
  const after = await me.sheetsUp();
  check("T64", "Start trip: red Do not close or lock until Church, once, OK puts it away",
        before.indexOf("keepModal") === -1 && up.on && up.text === "Do not close or lock until Church" && up.red &&
        after.indexOf("keepModal") === -1 && !me.errs.length,
        JSON.stringify({ before, up, after, errs: me.errs }));
  await me.ctx.close();
}

/* T65 — v1.204.0 (Asim, 6 Dec 2026: South ran half an hour late; after the
   Ottley Street tap at 11:08 the red "Did you pick up at" came straight up
   for the next stops, 1.3 km away). A stop tap empties the estimates until
   the server has it, and the ask read the timetable's 11:00 in that gap.
   (a) Church estimate 11:25: a tap at 11:09 brings no red ask.
   (b) Past 11:30, a fresh fix away from Church holds the ask back.
   (c) No fix for two minutes: the ask comes up, red.
   (d) A fresh fix away from Church takes it back down. */
if (want("T65")) {
  const world = { checks: okCheck(), counts: { North: { N01: 2, N02: 1 }, South: {} },
                  etas: { North: { N09: T("11:25") }, South: {} } };
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world });
  await startRun(me);
  await me.jump(2); await me.emit(AWAY); await me.wait(500);
  const box = () => me.pg.evaluate(() => {
    const m = document.getElementById("pickModal");
    const h = m.querySelector("h2");
    return { up: m.classList.contains("is-on"), red: m.classList.contains("is-alert"),
             text: h ? h.textContent.trim() : "" };
  });
  await me.jump(64);
  for (let i = 0; i < 12; i++) { await me.emit(STILL); await me.wait(1000); }
  const tapped = await tap(me, "pickup", "N01");
  for (let i = 0; i < 12; i++) { await me.emit(STILL); await me.wait(1000); }
  const a = await box();
  await me.shot("T65-after-tap");
  await me.jump(22);
  for (let i = 0; i < 12; i++) { await me.emit(STILL); await me.wait(1000); }
  const b = await box();
  await me.jump(2); await me.wait(11500);
  const c = await box();
  for (let i = 0; i < 12; i++) { await me.emit(STILL); await me.wait(1000); }
  const d = await box();
  check("T65", "late run: no red ask on a stop tap before the Church estimate, none while clearly away from Church, up with no location, down again on a fix away",
        tapped && !a.red && !(a.up && /^Did you pick up/.test(a.text)) &&
        !b.up && c.up && c.red && /^Did you pick up at .+\?$/.test(c.text) && !d.up && !me.errs.length,
        JSON.stringify({ tapped, a, b, c, d, errs: me.errs }));
  await me.ctx.close();
}

/* T66 — Back on the blue bar for Stops and bookings and the Driving rota
   (v1.211.0, Asim, 13 Dec 2026); the row above the list is gone. */
if (want("T66")) {
  const me = await phone({ clock: "2026-09-26T19:00:00+01:00" });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.close();
  await toHub(me);
  const bar = () => me.pg.evaluate(() => {
    const b = document.getElementById("dashBack"), s = document.getElementById("stopsBack");
    return { bar: !!(b && b.offsetParent) ? b.textContent.trim() : "", row: !!(s && s.offsetParent), screen: (document.querySelector(".screen.is-on") || {}).id || "" };
  });
  const hub = await bar();
  await me.click("Stops and bookings", "#s-hub"); await me.wait(1200);
  const stops = await bar();
  await me.shot("T66-stops-back-on-bar");
  await me.pg.evaluate(() => { const b = document.getElementById("dashBack"); if (b) b.click(); }); await me.wait(800);
  const after = await bar();
  check("T66", "Back sits on the blue bar on Stops and bookings, not above the list, and takes him back",
        hub.bar === "" && stops.screen === "s-stops" && /Home|Back/.test(stops.bar) && !stops.row && after.screen !== "s-stops" && !me.errs.length,
        JSON.stringify({ hub, stops, after, errs: me.errs }));
  await me.ctx.close();
}

/* T67 — call ahead (v1.214.0, Asim, 13 Dec 2026): before Start trip, a
   booked stop's line opens who is booked there with Call passenger; Close
   takes it down. */
if (want("T67")) {
  const asked = [];
  const world = { checks: okCheck(), etas: { North: {}, South: {} }, trips: { North: null, South: null },
    people: (post) => { asked.push(post.who || {}); return { ok: true, route: "North", people: {
      N01: [{ phone: "07700 900123", seats: 1 }], N02: [{ phone: "07700 900456", seats: 2 }] } }; } };
  const me = await phone({ clock: "2026-09-27T08:30:00+01:00", world });
  await me.load(); await me.close(["howDone"]);
  await me.signIn(); await me.close();
  await me.toStops(); await me.close(); await me.wait(1200);
  const rows = await me.pg.evaluate(() => [...document.querySelectorAll("[data-callopen]")].map(r => r.getAttribute("data-callopen")));
  await me.pg.evaluate(() => { const r = document.querySelector("[data-callopen]"); if (r) r.click(); });
  await me.wait(1500);
  const sheet = await me.pg.evaluate(() => { const m = document.getElementById("aheadModal");
    return { up: m.classList.contains("is-on"), text: m.textContent.replace(/\s+/g, " ").trim(),
      calls: [...m.querySelectorAll("[data-aheadcall]")].map(x => x.getAttribute("data-aheadcall")) }; });
  await me.shot("T67-call-ahead");
  await me.pg.evaluate(() => document.getElementById("aheadShut").click()); await me.wait(400);
  const shut = await me.pg.evaluate(() => document.getElementById("aheadModal").classList.contains("is-on"));
  check("T67", "before Start trip a booked stop's line shows its passengers' numbers with Call passenger",
        rows.length > 0 && sheet.up && /booked/.test(sheet.text) && sheet.calls.length === 1 && /^tel:07700900/.test(sheet.calls[0]) &&
        asked.length > 0 && asked[0].route === "North" && !shut && !me.errs.length,
        JSON.stringify({ rows, sheet, asked, shut, errs: me.errs }));
  await me.ctx.close();
}

/* T68 (v1.218.0, Asim 13 Dec 2026): after the close a booked stop's time is
   bold (leave Church and Church too) and a stop nobody booked is faint;
   before it all plain. */
if (want("T68")) {
  const look = async (closed) => {
    const world = { checks: okCheck(), closed, etas: { North: {}, South: {} }, trips: { North: null, South: null } };
    const me = await phone({ clock: "2026-09-27T08:30:00+01:00", world });
    await me.load(); await me.close(["howDone"]);
    await me.signIn(); await me.close();
    await me.toStops(); await me.close(); await me.wait(1200);
    const r = await me.pg.evaluate(() => [...document.querySelectorAll("#stopsBody .stop-row")].map(row => {
      const t = row.querySelector(".stop-time"), n = row.querySelector(".stop-n");
      return { booked: !!(n && n.classList.contains("has")), church: /^Church/.test((row.querySelector(".stop-name") || {}).textContent || ""),
               w: getComputedStyle(t).fontWeight, o: Number(getComputedStyle(t).opacity) };
    }));
    if (closed) await me.shot("T68-planned-bold");
    const errs = me.errs.slice();
    await me.ctx.close();
    return { r, errs };
  };
  const open = await look(false), shut = await look(true);
  const booked = shut.r.filter(x => x.booked), free = shut.r.filter(x => !x.booked && !x.church);
  check("T68", "after the close: booked and Church times bold, unbooked faint; before it plain",
        booked.length > 0 && free.length > 0 && booked.every(x => x.w === "700") && free.every(x => x.o < 0.6) &&
        shut.r.filter(x => x.church).every(x => x.w === "700") &&
        open.r.every(x => x.w === "400" && x.o === 1) && !open.errs.length && !shut.errs.length,
        JSON.stringify({ open, shut }));
}

/* T69 — v1.235.0/v1.236.0 (Asim, 20 Dec 2026): an alert tap opens its
   screen; but while his run is live a check or Rota alert keeps him on
   Stops and bookings. */
if (want("T69")) {
  const tapGo = (me, g) => me.pg.evaluate(x => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { go: x } })), g);
  const before = {};
  for (const h of ["check", "rota", "stops"]) {
    const me = await phone({ clock: "2026-09-27T09:20:00+01:00" });
    await me.load("/#" + h); await me.close(["howDone"]); await me.signIn(); await me.wait(1200);
    const cold = await me.where();
    await me.ctx.close();
    /* And tapped with the app open on the first screen. */
    const you = await phone({ clock: "2026-09-27T09:20:00+01:00" });
    await you.load("/"); await you.close(["howDone"]); await you.signIn(); await you.wait(800);
    await tapGo(you, h); await you.wait(1200);
    before[h] = [cold, await you.where(), me.errs.length + you.errs.length];
    await you.ctx.close();
  }
  const me = await phone({ clock: "2026-09-27T10:03:00+01:00", world: { checks: okCheck() } });
  await startRun(me);
  const live = [];
  for (const h of ["check", "rota"]) { await tapGo(me, h); await me.wait(1200); live.push(await me.where()); }
  await me.pg.evaluate(() => { try { goHome(); } catch (e) {} }); await me.wait(400);
  await tapGo(me, "check"); await me.wait(1500); live.push(await me.where());
  const want0 = { check: "s-vehicle", rota: "s-rota", stops: "s-stops" };
  check("T69", "alerts open their screen; during a live run check and Rota alerts stay on Stops",
        Object.keys(want0).every(h => before[h][0] === want0[h] && before[h][1] === want0[h] && !before[h][2]) &&
        live.every(x => x === "s-stops") && !me.errs.length,
        JSON.stringify({ before, live, errs: me.errs }));
  await me.ctx.close();
}

await done();
const bad = results.filter(r => !r.ok);
console.log("\n  " + results.length + " checks, " + (results.length - bad.length) + " passed, " + bad.length + " failed");
process.exit(bad.length ? 1 : 0);
