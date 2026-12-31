/* ==========================================================================
   MINIBUS API — Cloudflare Worker

   Answers the calls that happen DURING a Sunday. Everything administrative
   stays on Apps Script: the rota, the PIN's authority, the emails, the menus,
   the archiver. Nothing in that list has somebody standing at a kerb waiting
   for it.

   The walkaround used to be on that list. It came off it on 20 September
   2026, when a check took long enough to send that it failed at the kerb.
   It lands here now and Apps Script files it on the drain, the same way the
   stop taps always have.

   The payload shapes here are byte-compatible with Code.gs on purpose. That
   is the whole trick: both pages needed one constant changed and nothing
   else, so every fix already in them — the service worker race, the
   sequential flush, the stepper, the focus handling — survives untouched.
   If you ever change a shape here, you have to change it in Code.gs too,
   because the rollback path is the pages pointing back at Apps Script.

   WHAT ANSWERS: the version below is printed on both pages beside their own.
   A page reading "script w..." is talking to this Worker; one reading
   "script v1.50.0" has fallen back to Apps Script. That one line tells you
   which backend served a page without opening anything.
   ========================================================================== */

const SCRIPT_VERSION = "w2.227.0";

/* THE SHEET'S OWN VERSION, so both apps can print all three numbers on one
   line and nobody has to open the spreadsheet to find the third.

   It is not this file's number to know, so it is told: every sync from Apps
   Script carries the version of the Apps Script that sent it, and that is
   parked in settings and handed back on every reply.

   Held in a module variable because json() is synchronous and has no env to
   read from. An isolate that has never seen a sync loads it once, and after
   that it is refreshed on a timer, because a second isolate that was already
   warm when the sync arrived would otherwise keep printing the old number
   until it was recycled. Five minutes of staleness on a version stamp that
   only changes on a deploy is nothing, and the same five minutes already
   applies to the PIN hashes. */
const SHEET_VERSION_TTL = 5 * 60 * 1000;
let sheetVersion = "";
let sheetVersionAt = 0;

/* WHO PEOPLE RING, and it rides the same way as the version above.

   From w2.21.0 it is the row with Role Coordinator on the Drivers tab, told
   on every sync, parked in settings and stamped on every reply by json(). No
   page carries a name or a number of its own any more; each takes this from
   whatever answer it gets first and keeps it for when there is no signal.

   Null until a sheet that sends it has synced, and then nothing is stamped,
   so a page keeps whatever it last knew rather than being told "nobody". */
let coordinator = null;

/* WHOSE TITLES MAKE THEM A COORDINATOR, the same way. From w2.22.0 the list
   is COORDINATOR_ROLES in the sheet's Script Properties, sent on every sync
   as authRules and kept in settings for this server's own checks already.
   Stamped on every reply as leadRoles, so the pages use the sheet's list
   rather than the one typed into config.js. Null until a sync has sent one. */
let leadRoles = null;

function rolesOf(v) {
  if (!Array.isArray(v)) return null;
  const list = v.map((r) => String(r || "").replace(/\s+/g, " ").trim().slice(0, 60)).filter(Boolean);
  return list.length ? list.slice(0, 12) : null;
}

/* The drivers' WhatsApp numbers as the sheet sends them, cleaned: a name of
   sixty characters at most, and a number of 11 to 15 digits or nothing. */
function driverWaOf(v) {
  const out = {};
  if (!v || typeof v !== "object") return out;
  for (const k of Object.keys(v).slice(0, 200)) {
    const name = String(k || "").trim().slice(0, 60);
    const wa = String(v[k] == null ? "" : v[k]).replace(/\D/g, "");
    if (name && wa.length >= 11 && wa.length <= 15) out[name] = wa;
  }
  return out;
}

/* WHO TAKES EMERGENCY CALLS INSTEAD, from w2.41.0. After the Ushers app,
   where a setting is changed in the admin app, kept on the server and
   recorded with who changed it.

   A coordinator away for a Sunday picks somebody else in the coordinator's
   app, and every "Call ..." button on every page shows that person until the
   choice runs out. "Today only" runs out at midnight London time, so nobody
   has to remember to put it back. The sheet's own answer (coordinator above)
   is left alone underneath and comes back by itself.

   Kept in settings as contact_override and loaded with the version below,
   so another isolate has it within the same five minutes. */
let contactOverride = null;

function contactOverrideOf(v) {
  if (!v || typeof v !== "object") return null;
  const name = String(v.name || "").trim().slice(0, 60);
  const phone = String(v.phone || "").trim().slice(0, 24);
  if (!name || !phone) return null;
  return { name: name, phone: phone, until: Number(v.until) || 0,
           by: String(v.by || "").slice(0, 60), at: Number(v.at) || 0 };
}

/* The choice if it has not run out, else null. until 0 is "until changed". */
function contactOverrideLive(now) {
  const o = contactOverride;
  if (!o) return null;
  if (o.until && (now || Date.now()) >= o.until) return null;
  return o;
}

/* Who people ring, as every answer carries it. */
function contactNow() {
  const o = contactOverrideLive();
  return o ? { name: o.name, phone: o.phone } : coordinator;
}

function coordinatorOf(v) {
  if (!v || typeof v !== "object") return null;
  return { name: String(v.name || "").trim().slice(0, 60),
           phone: String(v.phone || "").trim().slice(0, 24) };
}

async function sheetVersionLoad(env) {
  /* Gated on WHEN it was last looked for, never on what was found. Gated on
     the value, an isolate that found nothing — which is every isolate until
     the sync has run once — would read the database again on every single
     request, for ever. Not finding it is an answer, and it is cached for the
     same five minutes as finding it. */
  if (sheetVersionAt && (Date.now() - sheetVersionAt) < SHEET_VERSION_TTL) return;

  /* Stamped before the read, compared after it. One isolate serves many
     requests at once: this read can be in flight when a sync on the next
     request commits a NEWER value and sets the variable directly. Assigning
     unconditionally on the way back would put the older number over the top
     of it and hold it there for the full five minutes. A read older than
     what is already in hand is thrown away. */
  const asked = Date.now();
  try {
    const rows = await env.DB.prepare(
      "SELECT k, v FROM settings WHERE k IN ('sheet_version','coordinator','auth_rules','contact_override')").all();
    const got = {};
    for (const r of (rows && rows.results) || []) got[r.k] = r.v;
    if (sheetVersionAt <= asked) {
      sheetVersion = String(got.sheet_version || "");
      let c = null;
      try { c = got.coordinator ? JSON.parse(got.coordinator) : null; } catch (e) { c = null; }
      coordinator = coordinatorOf(c);
      let o = null;
      try { o = got.contact_override ? JSON.parse(got.contact_override) : null; } catch (e) { o = null; }
      contactOverride = contactOverrideOf(o);
      let r = null;
      try { r = got.auth_rules ? JSON.parse(got.auth_rules) : null; } catch (e) { r = null; }
      leadRoles = rolesOf(r && r.roles);
    }
  } catch (e) { /* a version stamp is never worth failing a request over */ }
  if (sheetVersionAt <= asked) sheetVersionAt = Date.now();
}

/* ---- the two values that are not code ----------------------------------

   Both are read from the environment first and fall back to the literal
   below, which is the same pattern COORDINATOR_EMAIL already follows in
   Code.gs: a value a file should not really be carrying, kept working
   either way.

   It matters because of where this file might live. Pasted into the
   Cloudflare dashboard it is private, and the literals are no more exposed
   than Code.gs is today. Put it in a PUBLIC GitHub repository to get
   automatic deploys and they are on the open web — so if you ever take that
   route, set both as Secrets in the Worker's settings first and delete the
   literals here. Nothing else has to change.

   TOKEN must match TOKEN in Code.gs. It guards the driver's trip taps and
   the sync and nothing else: bookings have never used it and do not need
   it, because there is nothing on a booking row that names anybody.

   PHONE_SALT must match PHONE_SALT in Code.gs EXACTLY. Change it and every
   fingerprint already on the Bus Bookings tab stops matching the number
   that made it, orphaning every live booking at once. */
const TOKEN_FALLBACK = "minibusapp";
const SALT_FALLBACK = "rccg dominion liverpool minibus v1";

const tokenOf = (env) => (env && env.TOKEN) || TOKEN_FALLBACK;

/* THE SHEET'S OWN PASSWORD, from w2.23.0.

   TOKEN is in config.js, so every phone has it and so does anybody who reads
   the page source. It is right for what phones send. It was also all that
   guarded what only the spreadsheet should send: a sync that replaces the
   rota, drivers and stops, the drain, a coordinator alert. SHEET_TOKEN is a
   second password that only the spreadsheet and this Worker know: a Secret
   here, a Script Property there, the same value in both. Those messages need
   it, and so does everything this Worker sends to the sheet.

   Not set, nothing changes, so a Worker deployed before the Secret is added
   keeps working. "Is the live server working?" says when it is missing. */
const sheetTokenOf = (env) => String((env && env.SHEET_TOKEN) || "");
const SHEET_ONLY_ACTIONS = ["ping", "mint", "outcome", "cleartrips", "sync",
                            "coordAlert", "drain", "drained", "sheetbookings", "sentMail",
                            "trail", "sheettrips", "keyok", "sheetparked", "unalerted", "livelog", "dayplan"];
function sheetTokenOk(env, body) {
  const want = sheetTokenOf(env);
  return !want || String((body && body.sheetToken) || "") === want;
}
const saltOf = (env) => (env && env.PHONE_SALT) || SALT_FALLBACK;

const TZ = "Europe/London";

/* All the same numbers as Code.gs, and they must stay the same numbers. */
/* 06:00 from w2.128.0 (Asim, 13 Dec 2026): the morning is planned on the
   booked stops at the close, so the close comes before anybody sets off. */
const BOOKING_CUTOFF_DAY = 0, BOOKING_CUTOFF_HOUR = 6, BOOKING_CUTOFF_MIN = 0;
const RUN_BACKSTOP_HOUR = 12, RUN_BACKSTOP_MIN = 0;
const TRIP_MAX_EARLY = 12;
const TRIP_IMMINENT_MINUTES = 1;
const RUN_DONE_MARGIN_MIN = 30;
const RUN_DONE_QUIET_MIN = 30;
const IDENTIFY_MAX_TRIES = 25;
const IDENTIFY_WINDOW_MINUTES = 15;
const IDENTIFY_CALLER_MAX = 40;

/* ==========================================================================
   LONDON TIME

   Workers run in UTC. Apps Script ran in Europe/London, and every date in
   this app is a local one: a Sunday is a London Sunday, the cutoff is 06:00
   London, a stop timetabled 10:05 is 10:05 London. Do this with UTC maths
   and the whole thing is an hour out for seven months of the year and right
   for the other five, which is the worst kind of wrong — it would work all
   winter and break on the last Sunday in March.
   ========================================================================== */

function tzOffsetMs(date) {
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ, hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit"
  });
  const p = {};
  for (const part of f.formatToParts(date)) p[part.type] = part.value;
  const asIfUTC = Date.UTC(+p.year, +p.month - 1, +p.day,
                           p.hour === "24" ? 0 : +p.hour, +p.minute, +p.second);
  return asIfUTC - date.getTime();
}

/* The London calendar fields of a moment. */
function londonParts(date) {
  const d = new Date(date.getTime() + tzOffsetMs(date));
  return {
    y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(),
    hh: d.getUTCHours(), mi: d.getUTCMinutes(), dow: d.getUTCDay()
  };
}

const p2 = (n) => (n < 10 ? "0" : "") + n;

/* YYYY-MM-DD for the London day a moment falls in. */
function londonKey(date) {
  const p = londonParts(date);
  return p.y + "-" + p2(p.m) + "-" + p2(p.d);
}

/* A London wall-clock time on a given day, as a real instant.

   Two passes on purpose. The offset depends on the instant, and the instant
   is what we are working out, so the first pass can land on the wrong side
   of a clock change. The second pass corrects it. On the two Sundays a year
   when the clocks move this is the difference between a bus that is on time
   and one the page says is an hour late. */
function londonMoment(key, hhmm) {
  const [y, m, d] = String(key).split("-").map(Number);
  const [hh, mi] = String(hhmm || "00:00").split(":").map(Number);
  if (!y || !m || !d || isNaN(hh) || isNaN(mi)) return null;
  const wall = Date.UTC(y, m - 1, d, hh, mi, 0);
  let t = wall - tzOffsetMs(new Date(wall));
  t = wall - tzOffsetMs(new Date(t));
  return new Date(t);
}

function londonHHMM(date) {
  const p = londonParts(date);
  return p2(p.hh) + ":" + p2(p.mi);
}

function keyAddWeeks(key, n) {
  const [y, m, d] = String(key).split("-").map(Number);
  const t = Date.UTC(y, m - 1, d + n * 7);
  const x = new Date(t);
  return x.getUTCFullYear() + "-" + p2(x.getUTCMonth() + 1) + "-" + p2(x.getUTCDate());
}

/* The coming Sunday, or today when today IS Sunday. Same rule as sundayOf. */
function sundayKeyOf(date) {
  const p = londonParts(date);
  if (p.dow === 0) return londonKey(date);
  const t = Date.UTC(p.y, p.m - 1, p.d + (7 - p.dow));
  const x = new Date(t);
  return x.getUTCFullYear() + "-" + p2(x.getUTCMonth() + 1) + "-" + p2(x.getUTCDate());
}

function anyToKey(v) {
  const s = String(v == null ? "" : v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const uk = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (uk) return uk[3] + "-" + p2(+uk[2]) + "-" + p2(+uk[1]);
  return "";
}

/* ==========================================================================
   THE ESTIMATE
   ==========================================================================

   Until v1.71.0 a passenger's estimate was his own timetabled time plus
   however many minutes the bus was running behind at the last stop it marked.
   Honest, cheap, and wrong in one specific way: it projects over the
   TIMETABLE, including the stops the bus is not going to make. On a morning
   where four of the seven North stops have nobody booked, the bus reaches
   London Road several minutes before the estimate says, because the estimate
   has charged it for four stops it drove straight past.

   THE DIRECTION OF THE ERROR IS THE WHOLE DESIGN. An estimate that is too
   LATE means the bus comes early and the passenger misses it, and the next
   one is next week. An estimate that is too EARLY means he waits at a kerb he
   was going to stand at anyway. Those costs are not equal, so where this is
   unsure it leans towards predicting the bus earlier. Every default below is
   set that way and anything added here should be too.

   Skipping a stop removes two things: the time the bus stands there, and the
   extra distance it drives to reach that kerb and get back out again.

       saving = dwell + detour
       detour = drive(prev->skipped) + drive(skipped->next) - drive(prev->next)

   The detour needs coordinates. The dwell does not, and on this timetable the
   dwell is nearly all of it: S03 and S04 are 195 metres apart with three
   minutes between them, which is twenty seconds of driving and two and a half
   of standing. So a saving modelled as DISTANCE saved would barely move the
   estimate in a cluster, and the bus would keep arriving early — the exact
   fault this replaces. Dwell is the term that matters; distance is the
   correction. */

const ETA_FALLBACK = {
  dwellSeconds: 75,
  skipSaves: 0.8,
  speedMph: 18,
  maxSkipMinutes: 6,
  /* From w2.16.0. How far behind the timetable a bus may be and still be
     given an estimate. 0 is no limit, which is the ruling of 27 September:
     a bus an hour late is still coming, and the people waiting for it want
     the time more than anybody. It was a fixed 45 until w2.15.0. */
  maxBehindMinutes: 0,
  /* How long an estimate stays up once its time has passed with the stop
     still unmarked. It was two minutes, after which the page dropped back to
     the timetable while the bus was plainly still on its way. Fifteen is the
     same as the quiet rule, so in practice the estimate stays until the bus
     is marked at that stop or a later one, or goes quiet. */
  keepMinutes: 15
};

/* ==========================================================================
   A DECISION MADE FROM AN EMAIL
   ==========================================================================

   Two things arrive in the coordinator's inbox and both used to end with
   "open the spreadsheet": a bus stopped by a critical defect, and a driver
   asking to swap or be covered. Both are decisions he can make from the
   message itself, having already read everything he needs, and both were
   costing him a laptop.

   IT IS NEVER A ONE-CLICK LINK, and that is the whole shape of this.

   A link that ACTS when it is opened is acted on by whatever opens it, and
   plenty of things open a link before a person does: the mail provider
   scanning for malware, the phone warming up a preview, a corporate gateway
   rewriting the URL and fetching it to see where it goes. Any of those would
   authorise a bus with a fault on it, or approve a swap, while the email was
   still unread. That is not a theoretical risk; it is the ordinary behaviour
   of modern mail.

   So the link opens a PAGE. The page says what the decision is and asks for
   the coordinator's own PIN, checked here, with the same three tries and the
   same five minute lockout as everything else that carries his name. Looking
   costs nothing and burns nothing, so a scanner may fetch it as often as it
   likes. Only the PIN acts.

   ONE USE, AND IT EXPIRES. An hour by default. A mailbox is a filing cabinet
   people keep for years, and a link that still works in March is a way into
   the record that nobody is watching.

   WHAT A LINK REVEALS is exactly what the email it came in already said, and
   no more. Somebody holding the link learns nothing they did not have. */

const LINK_FALLBACK = { on: true, ttlMinutes: 60 };

async function linkRules(env) {
  let r = null;
  try { r = await cacheGet(env, "link_rules"); } catch (e) {}
  const n = Number(r && r.ttlMinutes);
  return {
    on: !(r && r.on === false),
    ttlMinutes: (isFinite(n) && n > 0) ? Math.min(60 * 24 * 7, n) : LINK_FALLBACK.ttlMinutes
  };
}

let linksReady = false;
async function ensureLinks(env) {
  if (linksReady) return;
  try {
    await env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS links (" +
      "  token   TEXT PRIMARY KEY," +
      "  kind    TEXT NOT NULL," +
      "  subject TEXT NOT NULL," +
      "  made    INTEGER NOT NULL," +
      "  expires INTEGER NOT NULL," +
      "  used    INTEGER NOT NULL DEFAULT 0," +
      "  used_at INTEGER," +
      "  used_by TEXT NOT NULL DEFAULT ''," +
      "  choice  TEXT NOT NULL DEFAULT ''," +
      "  cover   TEXT NOT NULL DEFAULT ''," +
      "  synced  INTEGER NOT NULL DEFAULT 0)"
    ).run();
    /* Added to a database that already had the table, the same way every
       other column in this file arrives: asked for, allowed to fail because
       it is already there, and then CHECKED rather than assumed. */
    try {
      await env.DB.prepare("ALTER TABLE links ADD COLUMN cover TEXT NOT NULL DEFAULT ''").run();
    } catch (e) { /* already there */ }
    await env.DB.prepare("SELECT token, cover FROM links LIMIT 1").all();
    linksReady = true;
  } catch (e) { linksReady = false; }
}

/* Long enough that guessing is not a strategy, short enough to survive being
   wrapped by a mail gateway. 128 bits, hex, from the platform's own generator
   and never from Math.random. */
function newToken() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b).map((x) => ("0" + x.toString(16)).slice(-2)).join("");
}

/* Apps Script asks for one as it builds the email. If this fails the email
   still goes, without a link and saying so: a decision that has to be made on
   the spreadsheet is the behaviour everybody already has. */
async function handleMintLink(env, body) {
  const rules = await linkRules(env);
  if (!rules.on) return json({ ok: false, error: "off" });
  await ensureLinks(env);

  const l = (body && body.link) || {};
  const kind = String(l.kind || "").trim();
  if (kind !== "authorise" && kind !== "rota") return json({ ok: false, error: "kind" });

  const token = newToken();
  const now = Date.now();
  const ttl = Number(l.ttlMinutes) > 0 ? Math.min(60 * 24 * 7, Number(l.ttlMinutes)) : rules.ttlMinutes;

  await env.DB.prepare(
    "INSERT INTO links (token, kind, subject, made, expires) VALUES (?,?,?,?,?)"
  ).bind(token, kind, JSON.stringify(l.subject || {}), now, now + ttl * 60000).run();

  return json({ ok: true, token: token, expires: now + ttl * 60000, minutes: ttl });
}

/* What a link is about. Looking burns nothing: see the note above about what
   opens a link before a person does. */
/* WHO COULD TAKE IT, AND WHAT A COORDINATOR NEEDS TO KNOW ABOUT EACH.

   A bare list of names is the thing I said should not go in an email, and I
   was right about the list and wrong about the conclusion. Picking cover is a
   judgement about people: who is already out that morning, and who has been
   asked most recently. Both of those are in the record this server already
   holds, so the page can carry the judgement rather than just the names.

     busy   the route they are already down for on THAT Sunday, if any. A man
            cannot cover North while he is driving South.
     last   the most recent Sunday they were down for, so "ask the one who
            has not done it for a while" is a thing the eye can do.

   The requester is left out: he is the one asking to be excused. */
async function coverCandidates(env, key, exclude) {
  const skip = String(exclude || "").trim().toLowerCase();
  let people = [];
  try {
    const r = await env.DB.prepare(
      "SELECT name FROM drivers WHERE active = 1 ORDER BY ord, name").all();
    people = (r.results || []).map((d) => String(d.name || "").trim()).filter(Boolean);
  } catch (e) { return []; }

  let rows = [];
  try {
    const r = await env.DB.prepare(
      "SELECT sunday, north, north_cover, south, south_cover FROM rota ORDER BY sunday DESC LIMIT 120"
    ).all();
    rows = r.results || [];
  } catch (e) { rows = [] }

  const today = sundayKeyOf(new Date());
  const on = (row, who) => {
    const w = who.toLowerCase();
    if (String(row.south_cover || row.south || "").trim().toLowerCase() === w) return "South";
    if (String(row.north_cover || row.north || "").trim().toLowerCase() === w) return "North";
    return "";
  };

  const target = rows.find((x) => String(x.sunday) === key) || null;

  return people.filter((n) => n.toLowerCase() !== skip).map((n) => {
    let last = "";
    for (const row of rows) {
      if (String(row.sunday) > today) continue;      /* not driven yet */
      if (on(row, n)) { last = String(row.sunday); break; }
    }
    return { name: n, busy: target ? on(target, n) : "", last: last };
  });
}

async function handleLinkWhat(env, body) {
  await ensureLinks(env);
  const token = String((body && body.token) || "").trim();
  if (!/^[0-9a-f]{32}$/.test(token)) return json({ ok: false, error: "no link" });

  const row = await env.DB.prepare("SELECT * FROM links WHERE token=?").bind(token).first();
  if (!row) return json({ ok: false, error: "no link" });

  let subject = {};
  try { subject = JSON.parse(row.subject || "{}"); } catch (e) {}

  const out = {
    ok: true, kind: row.kind, subject: subject,
    used: !!row.used, usedBy: row.used_by || "", choice: row.choice || "",
    expired: Date.now() > Number(row.expires),
    minutesLeft: Math.max(0, Math.round((Number(row.expires) - Date.now()) / 60000))
  };

  /* A stopped bus may have been dealt with elsewhere since the email went,
     from the app or from the Outcome column, and the page should say so
     rather than offering a decision somebody has already made. */
  if (row.kind === "authorise" && subject.reg) {
    try {
      const nowState = await checksToday(env);
      const rec = nowState[subject.reg] || null;
      out.state = rec ? rec.state : "";
      out.stateBy = rec ? (rec.by || "") : "";
      out.stale = !!(rec && subject.checkId && rec.id && String(rec.id) !== String(subject.checkId));
    } catch (e) {}
  }
  /* WHO COULD COVER IT. Only for a request that WANTS a cover: a swap names
     its own partner and moves two Sundays, so offering a third name there
     would be offering to do something else entirely. */
  if (row.kind === "rota" && String(subject.type || "") !== "Request a swap") {
    try {
      out.candidates = await coverCandidates(env, String(subject.sunday || ""),
                                             String(subject.driver || ""));
    } catch (e) { out.candidates = []; }
  }

  /* WHO MAY DECIDE, as a count rather than a list of names.

     The page says "Your PIN" and now knows whether anybody's would do. None
     at all is worth saying before somebody types four digits and is told they
     are wrong: it means no active coordinator has a PIN against their name in
     the Drivers tab, which is a spreadsheet problem and not a typing one. */
  try {
    const rules = await authRules(env);
    const people = await env.DB.prepare(
      "SELECT name, role, pin_hash FROM drivers WHERE active = 1").all();
    const own = await ownPinsAll(env);
    out.canDecide = (people.results || []).filter((d) =>
      pinWantedOf(d, own[pinKey(d.name)]) &&
      rules.roles.indexOf(String(d.role || "").trim().toLowerCase()) !== -1).length;
  } catch (e) { out.canDecide = null; }

  return json(out);
}

/* The PIN, and the decision. This is the only thing here that acts. */
async function handleLinkDo(env, body) {
  await ensureLinks(env);
  const token = String((body && body.token) || "").trim();
  const pin = String((body && body.pin) || "").replace(/\D/g, "");
  const choice = String((body && body.choice) || "").trim();
  if (!/^[0-9a-f]{32}$/.test(token)) return json({ ok: false, error: "no link" });

  const row = await env.DB.prepare("SELECT * FROM links WHERE token=?").bind(token).first();
  if (!row) return json({ ok: false, error: "no link" });
  if (row.used) return json({ ok: false, error: "used", by: row.used_by || "", choice: row.choice || "" });
  if (Date.now() > Number(row.expires)) return json({ ok: false, error: "expired" });

  let subject = {};
  try { subject = JSON.parse(row.subject || "{}"); } catch (e) {}

  /* ANY COORDINATOR'S PIN, WHICH IS THE RULE THE APP HAS ALWAYS USED.

     This asked for ONE named person's — subject.to, which the spreadsheet
     fills in with coordinatorName(). That name was then whoever
     COORDINATOR_EMAIL matched in the Email column, FALLING BACK to the first
     active driver in an authorising role when nothing matched (from sheet
     v1.117.0 it is that title order alone).

     On 24 September a coordinator opened his own link, keyed his own PIN, and
     was told it was not right. It was not right — for the man the fallback had
     chosen, who is first in the Drivers tab and whose hash it was being
     compared against. Nothing on the page said whose PIN it wanted, so there
     was no way to see that from the outside, and the one message it could
     give was the one that sounds like your own mistake.

     One rule, in one place: the app lets any active driver in an authorising
     role authorise a bus, so this does too, and the record names whoever
     actually keyed a PIN rather than whoever the email happened to be
     addressed to.

     THE TRIES ARE COUNTED PER LINK, not per name. There is no name to count
     against until one matches, and a link is the thing being guessed at. */
  const rules = await authRules(env);
  const people = await env.DB.prepare(
    "SELECT name, role, pin_hash FROM drivers WHERE active = 1").all();
  const own = await ownPinsAll(env);
  const may = (people.results || []).filter((d) =>
    pinWantedOf(d, own[pinKey(d.name)]) &&
    rules.roles.indexOf(String(d.role || "").trim().toLowerCase()) !== -1);
  if (!may.length) return json({ ok: false, error: "no pin" });

  const tkey = pinTriesKey("link:" + token);
  const held = await cacheGet(env, tkey);
  const now = Date.now();
  let tries = 0;
  if (held && now - (Number(held.at) || 0) < PIN_LOCK_MINUTES * 60000) tries = Number(held.n) || 0;
  if (tries >= PIN_MAX_TRIES) return json({ ok: false, locked: true, minutes: PIN_LOCK_MINUTES });

  let driver = null;
  if (pin) {
    for (const d of may) {
      if (await pinMatchesOf(env, d, own[pinKey(d.name)], pin)) { driver = d; break; }
    }
  }
  if (!driver) {
    try { await cachePut(env, tkey, { n: tries + 1, at: now }).run(); } catch (e) {}
    return json({ ok: false, error: "bad pin", left: Math.max(0, PIN_MAX_TRIES - tries - 1) });
  }
  try { await env.DB.prepare("DELETE FROM settings WHERE k=?").bind(tkey).run(); } catch (e) {}
  /* A coordinator's own PIN, never the default (w2.82.0, audit). */
  if (!hasOwnPin(own[pinKey(driver.name)])) return json({ ok: false, error: "default pin" });

  if (row.kind === "authorise") {
    if (choice !== "run") return json({ ok: false, error: "choice" });
    /* Through the ordinary handler, so a bus authorised from an email and a
       bus authorised from the app are the same act writing the same record.
       It re-checks that the bus is still stopped and that this check is still
       the current one, which is exactly what should happen to a decision made
       from a message that may have sat in an inbox for fifty minutes. */
    const res = await handleAuthorise(env, {
      authorise: { reg: subject.reg, who: driver.name, pin: pin,
                   inspector: subject.inspector || "" }
    });
    const out = JSON.parse(await res.text());
    if (!out.ok) return json(out);
    await burnLink(env, token, driver.name, choice);
    return json({ ok: true, kind: "authorise", by: driver.name, reg: subject.reg });
  }

  if (row.kind === "rota") {
    if (choice !== "Approved" && choice !== "Rejected") return json({ ok: false, error: "choice" });

    /* THE SAME ACT AS THE COORDINATOR APP'S DECIDE, from w2.99.0 (Asim,
       19 Nov 2026: Approve from the email waited on the sheet). Written on
       this server, laid over the rota here at once, and the sheet knocked
       after the answer. It also spends this link. Only a request this
       server has never heard of falls through to the old way below. */
    const viaApp = await coordAct(env, { name: driver.name, role: driver.role || "" }, {
      id: "link-" + token.slice(0, 24), kind: "decide", requestId: String(subject.id || ""),
      choice: choice, cover: choice === "Approved" ? String((body && body.cover) || "").trim() : ""
    });
    if (viaApp && viaApp.ok) {
      let given = "";
      try {
        const a = await env.DB.prepare("SELECT body FROM coord_actions WHERE id=?")
          .bind("link-" + token.slice(0, 24)).first();
        given = String((JSON.parse((a && a.body) || "{}") || {}).cover || "");
      } catch (e) {}
      return json({ ok: true, kind: "rota", by: driver.name, choice: choice,
                    cover: given, applied: true, request: subject.id || "" });
    }
    if (viaApp && viaApp.error && !/not on the live server/.test(String(viaApp.error))) {
      return json({ ok: false, error: "refused", message: String(viaApp.error) });
    }

    /* THE NAME IS CHECKED AGAINST THE REGISTER, not taken on trust from the
       request. A page can send anything; only somebody the spreadsheet knows
       as an active driver may be written into a Sunday. Anything else is
       dropped rather than refused, because the decision itself is still
       good — it simply lands as "approved, cover to be arranged", which is
       exactly what it was before this page could offer a cover at all. */
    let cover = String((body && body.cover) || "").trim();
    if (cover && choice === "Approved") {
      const ok = await env.DB.prepare(
        "SELECT name FROM drivers WHERE active = 1 AND lower(name) = lower(?)").bind(cover).first();
      cover = ok ? String(ok.name) : "";
    } else {
      cover = "";
    }
    if (cover) {
      try {
        await env.DB.prepare("UPDATE links SET cover = ? WHERE token = ?").bind(cover, token).run();
      } catch (e) { /* an older database has no such column; the rest stands */ }
    }
    /* Written down here first, so that it is safe whatever happens next. */
    await burnLink(env, token, driver.name, choice);

    /* THEN CARRIED OVER AT ONCE, if the spreadsheet is there to take it.

       The Rota Requests tab is where this actually lands, and approving a
       swap moves two Sundays and sends two emails — all of it on the other
       side. Handing it over now rather than waiting to be asked for it is
       the difference between a man watching the rota change and a man being
       told to come back later.

       'applied' is the truth about which of those just happened, and the
       page words itself from it. Never guessed at: unheard is not applied,
       and the drain is underneath either way. */
    const applied = await pushDecision(env, token, {
      id: subject.id || "", sunday: subject.sunday || "",
      driver: subject.driver || "", choice: choice, cover: cover,
      by: driver.name, at: Date.now()
    });

    return json({ ok: true, kind: "rota", by: driver.name, choice: choice,
                  cover: cover, applied: applied, request: subject.id || "" });
  }

  return json({ ok: false, error: "kind" });
}

/* ---- KNOCKING ON THE SPREADSHEET'S DOOR --------------------------------

   The one call this server makes outwards, and it exists for one reason: a
   man standing in a car park at half past nine has just keyed his PIN to
   approve somebody's cover, and "it will be on the rota within five minutes"
   is not an answer. It is an answer about our plumbing.

   The decision is already written down here and already queued for the drain
   before this is called. This is a shortcut, not a route: if the sheet is
   slow, asleep, redeployed, over quota or simply not answering, we say
   nothing about it, mark nothing, and the ordinary five minute tick carries
   the same decision in the ordinary way. The only thing that changes is how
   long somebody stands there.

   CAPPED AT EIGHT SECONDS. Apps Script waking up cold can take most of that;
   past it, waiting costs the person more than the certainty is worth, and
   the honest "within five minutes" is right there to fall back on. */
const SHEET_PUSH_MS = 8000;

async function sheetPush(env, payload, capMs) {
  /* The same call as sheetAsk in THE COORDINATOR'S APP, which also hands
     back what the sheet said. Here only whether it said yes. The redirect is
     followed on purpose: a POST to /exec answers 302 to googleusercontent,
     and fetch re-issues that as a GET, which is how Apps Script serves a web
     app's reply. doPost has already run by then. The cap is overridable
     (env.SHEET_PUSH_MS) so it can be tested without waiting eight seconds. */
  const out = await sheetAsk(env, payload, capMs);
  return !!(out && out.ok === true);
}

/* A decision carried over at once. Answers true only if the spreadsheet said
   it had it, which is the only thing that may mark it done here. */
async function pushDecision(env, token, decision) {
  let landed = false;
  try { landed = await sheetPush(env, { action: "decision", decision: decision }); }
  catch (e) { landed = false; }
  if (!landed) return false;
  /* Marked so the next drain does not carry it a second time. Harmless if
     this fails — applyRotaDecision leaves a decided request alone. */
  try {
    await env.DB.prepare("UPDATE links SET synced=1 WHERE token=?").bind(token).run();
  } catch (e) {}
  return true;
}

async function burnLink(env, token, by, choice) {
  await env.DB.prepare(
    "UPDATE links SET used=1, used_at=?, used_by=?, choice=? WHERE token=?"
  ).bind(Date.now(), String(by || ""), String(choice || ""), token).run();
}

/* Old links, cleared on the way past. A mailbox keeps a link for years and
   this table should not. Anything expired more than a week ago has nothing
   left to say, and a used rota decision is kept until the sheet has it. */
async function sweepLinks(env) {
  try {
    await ensureLinks(env);
    await env.DB.prepare("DELETE FROM links WHERE expires < ? AND (used = 0 OR synced = 1)")
      .bind(Date.now() - 7 * 86400000).run();
  } catch (e) {}
}

/* ---- WHEN A PASSENGER IS TOLD SOMETHING --------------------------------

   Pushed from Code.gs (PASSENGER_RULES) on every sync, same as the
   authorise rules and the estimate's. The four that matter:

     resendMinutes    the estimate has to have moved by more than this before
                      a passenger is told again. The stop just before his and
                      his own always send, whatever this says.
     morningMessage   the first message of the day, sent at the same time as
                      the drivers are told they are driving.
     quietFrom/To     hours nothing is sent between, in London time. A booking
                      reminder is a convenience and a convenience does not
                      wake anybody up.

   WHY resendMinutes EXISTS. North has eight pickups and South seven, so on a
   full morning a passenger at the last stop is woken once for every booked
   stop in front of him. The coordinates show where those land: S05, S06 and
   S07 sit inside 438 metres of each other, and N05 through N07 inside 556.
   Without a threshold the last man on either route gets three buzzes in a few
   minutes, all saying very nearly the same thing, and the one that mattered
   is the one he has stopped reading. */
const PASSENGER_FALLBACK = {
  resendMinutes: 3,
  morningMessage: true,
  quietFrom: 21,
  quietTo: 8
};

/* When the booking nudges go out, until the sheet says otherwise. Days are 0
   for Sunday and the hours are whole hours in London time. */
const BOOKING_FALLBACK = {
  on: true,
  oncePerWeek: false,
  windows: [
    { day: 0, from: 15, to: 16 },   /* Sunday afternoon, after the run */
    { day: 3, from: 18, to: 19 },   /* Wednesday evening */
    /* Saturday evening, the last one that can act, and from w2.19.0 the one
       that tells a man with a seat what he has booked. */
    { day: 6, from: 18, to: 19, booked: true }
  ]
};

async function bookingRules(env) {
  let r = null;
  try { r = await cacheGet(env, "booking_rules"); } catch (e) {}
  const num = (x, y) => (typeof x === "number" && isFinite(x) && x >= 0) ? x : y;

  /* A window, or null if it is not one. A day nobody has written down is not
     a window at midnight — it is a typo, and dropping it is the only safe
     reading. `to` can never be earlier than `from`, so a transposed pair
     yields a moment rather than a window that spans the whole clock. */
  const win = (v) => {
    if (!v || typeof v !== "object") return null;
    const day = num(v.day, -1);
    if (!(day >= 0 && day <= 6)) return null;
    const from = Math.min(23, num(v.from, 0));
    return { day: day, from: from, to: Math.max(from, Math.min(23, num(v.to, from))),
             booked: v.booked === true };
  };

  /* EITHER SHAPE, AND THIS IS NOT TIDINESS.

     The deploy order is worker first, spreadsheet second, so for the few
     minutes between those two steps this Worker is reading settings the OLD
     script pushed — `after` and `mid` rather than `windows`. Unrecognised,
     that would fall to the built-in list, which is a different schedule
     again. Understood, the nudges keep the old times until the sheet goes up
     and the new times from the moment it does.

     A sheet that has never synced leaves r null, and the built-in below is
     what runs. */
  let list = [];
  if (r && Array.isArray(r.windows)) list = r.windows.map(win).filter(Boolean);
  else if (r && (r.after || r.mid)) list = [win(r.after), win(r.mid)].filter(Boolean);
  if (!list.length) list = BOOKING_FALLBACK.windows.map(win).filter(Boolean);

  return {
    on: !(r && r.on === false),
    oncePerWeek: (r && typeof r.oncePerWeek === "boolean")
                   ? r.oncePerWeek : BOOKING_FALLBACK.oncePerWeek,
    windows: list
  };
}

async function passengerRules(env) {
  let r = null;
  try { r = await cacheGet(env, "passenger_rules"); } catch (e) {}
  const num = (v, d) => (typeof v === "number" && isFinite(v) && v >= 0) ? v : d;
  return {
    resendMinutes:  num(r && r.resendMinutes, PASSENGER_FALLBACK.resendMinutes),
    morningMessage: !(r && r.morningMessage === false),
    quietFrom:      Math.min(23, num(r && r.quietFrom, PASSENGER_FALLBACK.quietFrom)),
    quietTo:        Math.min(23, num(r && r.quietTo, PASSENGER_FALLBACK.quietTo))
  };
}

/* Is it the middle of the night in Liverpool?

   Written to cope with a window that crosses midnight, which is the only kind
   anybody would set: 21 to 8 is nine hours, not minus thirteen. Equal hours
   mean no quiet time at all rather than a whole day of it, because a setting
   somebody has switched off should switch it off. */
function quietNow(rules, when) {
  const p = londonParts(when || new Date());
  const from = rules.quietFrom, to = rules.quietTo;
  if (from === to) return false;
  return from < to ? (p.hh >= from && p.hh < to) : (p.hh >= from || p.hh < to);
}

/* Pushed from Code.gs (ETA_RULES) on every sync, exactly as the authorise rules are, so
   the number a passenger is shown and the number a driver is shown come from
   one place and cannot drift apart. */
async function etaSettings(env) {
  let r = null;
  try { r = await cacheGet(env, "eta_rules"); } catch (e) {}
  const num = (v, d) => (typeof v === "number" && isFinite(v) && v >= 0) ? v : d;
  return {
    dwellSeconds:   num(r && r.dwellSeconds,   ETA_FALLBACK.dwellSeconds),
    skipSaves:      Math.min(1, num(r && r.skipSaves, ETA_FALLBACK.skipSaves)),
    speedMph:       Math.max(4, num(r && r.speedMph, ETA_FALLBACK.speedMph)),
    maxSkipMinutes: num(r && r.maxSkipMinutes, ETA_FALLBACK.maxSkipMinutes),
    maxBehindMinutes: num(r && r.maxBehindMinutes, ETA_FALLBACK.maxBehindMinutes),
    keepMinutes:    num(r && r.keepMinutes, ETA_FALLBACK.keepMinutes),
    /* From w2.98.0: each stop's own stand, where it has enough history. */
    dwellLearned:   await learnedDwell(env, Date.now())
  };
}

function hasPin(s) {
  return !!(s && typeof s.lat === "number" && typeof s.lng === "number" &&
            isFinite(s.lat) && isFinite(s.lng));
}

/* Straight line, in metres. Equirectangular rather than haversine: over the
   two kilometres these stops span it is accurate to well under a metre, and
   the input is a hand-typed coordinate off a phone, so a more exact formula
   would be false precision on top of a rounded number. */
function metresBetween(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const x = (b.lng - a.lng) * rad * Math.cos((a.lat + b.lat) * rad / 2);
  const y = (b.lat - a.lat) * rad;
  return Math.sqrt(x * x + y * y) * R;
}

/* Minutes of driving, as the crow flies plus a third for the fact that roads
   are not straight. Deliberately crude: it is only ever used as the part of a
   gap that a skip CANNOT save, and being crude in that direction makes the
   saving larger, which is the safe side. */
function driveMinutes(a, b, set) {
  if (!hasPin(a) || !hasPin(b)) return 0;
  const metres = metresBetween(a, b) * 1.33;
  const mps = (set.speedMph * 1609.34) / 3600;
  return metres / mps / 60;
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

/* One comparison for names, everywhere on this server.

   Both ends of every name in this system are typed by hand — the Drivers tab,
   the Rota cell, the name a phone signs in with — so an exact match is not a
   test of whether two people are the same person, it is a test of whether two
   people typed the same spaces. The sweep that wakes a driver already learned
   this the hard way: a handset registered as "bro arthur" was invisible to the
   only query that would ever have woken it.

   The same looseness, and no looser. It does not guess at nicknames. */
const sameName = (a, b) =>
  String(a == null ? "" : a).trim().toLowerCase() ===
  String(b == null ? "" : b).trim().toLowerCase();

/* Minutes on the timetable between two stops. Never negative: a timetable
   typed out of order is a fault on the tab, and reading it as a bus going
   backwards would put the estimate somewhere absurd. */
function gapMinutes(key, from, to) {
  const a = londonMoment(key, from.time), b = londonMoment(key, to.time);
  if (!a || !b) return 0;
  return Math.max(0, (b.getTime() - a.getTime()) / 60000);
}

/* WHAT A WHOLE STRETCH OF SKIPPED STOPS TAKES OFF THE RUN.

   Worked out a SEGMENT at a time — from the last stop the bus is calling at,
   over however many it is passing, to the next one it calls at — and never
   one stop at a time.

   That is not tidiness. Two stops skipped in a row share a gap: the gap out
   of the first IS the gap into the second. Adding up per-stop savings counts
   that gap twice and hands back a number larger than the whole stretch, which
   on the North route means an estimate that precedes the bus leaving the
   previous kerb. Asked as one question from P to Q, it cannot happen.

       with pins     saving = gap(P..Q) - drive(P->Q)
       without       saving = sum over skipped of (dwell, or a fraction of
                              its own gap, whichever is larger)

   The first of those is the honest one, and it is why the coordinates are
   worth typing in: it takes off the dwell AND the padding the timetable put
   there for a stop the bus is not making, and keeps only the driving. An
   earlier draft charged only dwell plus detour, which on this timetable made
   the estimate LATER once the pins were filled in — adding data made the
   answer worse, in the one direction that leaves somebody at a kerb.

   Both are floored at one dwell per stop skipped, because a stop the bus does
   not pull into is always worth at least the standing time, coordinates or
   not. Both are capped by maxSkipMinutes per stop AND by the whole gap from P
   to Q, so nothing here can ever put the bus somewhere it has not been. */
function segmentSaving(key, ordered, pIdx, qIdx, set) {
  const P = ordered[pIdx], Q = ordered[qIdx];
  if (!P || !Q || qIdx <= pIdx + 1) return 0;

  const skipped = ordered.slice(pIdx + 1, qIdx);
  const whole = gapMinutes(key, P, Q);
  const dwell = set.dwellSeconds / 60;
  const floor = Math.min(dwell * skipped.length, whole);
  const ceiling = Math.min(set.maxSkipMinutes * skipped.length, whole);

  /* Both on the day's plan (w2.127.0): its times already leave out the
     stops nobody booked, so there is nothing more to take off. */
  if (P.planned && Q.planned) return 0;
  const pinned = hasPin(P) && hasPin(Q) && skipped.every(hasPin);
  if (pinned) return clamp(whole - driveMinutes(P, Q, set), floor, ceiling);

  let sum = 0;
  for (let i = pIdx + 1; i < qIdx; i++) {
    sum += Math.max(dwell, set.skipSaves * gapMinutes(key, ordered[i - 1], ordered[i]));
  }
  return clamp(sum, floor, ceiling);
}

/* THE ESTIMATE ITSELF.

   Walk from the last stop the driver marked to the passenger's own, taking
   the timetable as given and removing what each unbooked stop in between
   would have cost. Returns minutes to subtract from the timetabled arrival;
   the caller adds the run's offset as before.

   `booked` is a set of stop ids with somebody on them. A stop the passenger
   himself booked is in it by definition, so his own stop is never skipped. */
function etaSavedMinutes(key, ordered, lastStopId, myStopId, booked, set) {
  if (!ordered || !ordered.length) return 0;
  const idx = (id) => ordered.findIndex((s) => String(s.id) === String(id));
  const mine = idx(myStopId);
  if (mine < 0) return 0;

  /* Nothing marked yet means the bus has only just left, so everything ahead
     of it is in play. The departure row is index 0 on a properly filled tab. */
  let from = lastStopId ? idx(lastStopId) : 0;
  if (from < 0) from = 0;
  if (mine <= from) return 0;

  let saved = 0;
  /* Walk forward, collecting runs of stops the bus is passing, and close each
     run against the next stop it actually calls at. His own stop closes the
     last one, and is never itself skipped. */
  let lastCalled = from;
  for (let i = from + 1; i <= mine; i++) {
    const stop = ordered[i];
    const passing = i < mine &&
                    String(stop.kind || "pickup") === "pickup" &&
                    !booked.has(String(stop.id));
    if (passing) continue;
    saved += segmentSaving(key, ordered, lastCalled, i, set);
    lastCalled = i;
  }
  return saved;
}

/* Which stops on a route have somebody on them today. */
async function bookedStopIds(env, key, route) {
  const rows = await liveBookings(env, key);
  const out = new Set();
  for (const b of rows) {
    if (Number(b.seats) > 0) out.add(String(b.stopId));
  }
  return out;
}

/* ==========================================================================
   THE ESTIMATE FROM WHERE THE BUS IS, from w2.72.0 (Asim, 25 Oct 2026)

   Until now the estimate only moved when a stop was tapped: the timetable,
   moved by how early or late the last marked stop was. A long leg with
   nothing to tap left it standing still.

   Now the driving phone sends where it is with every board poll, and once
   a minute this server asks the sheet, which asks Google Maps in Asim's own
   Apps Script (no key, no card), how long the drive is from there to the
   next stop that will be called at, in today's traffic. Every ten minutes it
   also asks for each leg after that, one stop to the next, timed for when the
   bus should be there. Google only gives a time in traffic for a route that
   does not stop on the way, which is why it is asked one leg at a time.

       next called stop   when the bus was there + the drive in traffic
       each one after it  the one before + its stand (learned, else dwellSeconds) + that leg

   A leg not asked for yet takes the timetable's own gap, less what skipped
   stops save, the same increment the tap estimate uses. A stop nobody booked
   is placed by the timetable from the called stop before it.

   FALLS BACK, never guesses. No fix for two minutes (phone locked, no
   signal, app closed), a route the sheet could not answer, or the next
   called stop no longer the one the route was asked for (a tap since): the
   estimate is the tap estimate, exactly as before. One answer for the
   driver's list, the pop-up, the passenger page and the alerts, because all
   four ask liveEtaMap through stopEtaMs.

   run_live: one row per run, made by this Worker on first use.
   ========================================================================== */
const LIVE_FRESH_MS = 2 * 60000;       /* a fix or a route older than this is not used */
const LIVE_ROUTE_EVERY_MS = 60000;     /* the drive to the next stop, at most this often */
const LIVE_LEG_EVERY_MS = 10 * 60000;  /* each later leg, at most this often */
const LIVE_FIX_EVERY_MS = 15000;       /* a fix is written at most this often */
const LIVE_MAX_ACC_M = 200;            /* a vaguer fix is not used */
const LIVE_ROUTE_MS = 8000;            /* how long the sheet is waited for */
const LIVE_LEGS_PER_ASK = 4;

let runLiveReady = false;
async function ensureRunLive(env) {
  if (runLiveReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS run_live (" +
    "  trip TEXT PRIMARY KEY," +
    "  lat REAL, lng REAL, acc REAL," +
    "  fix_at INTEGER NOT NULL DEFAULT 0," +
    "  next_id TEXT, next_ms INTEGER, next_traffic INTEGER," +
    "  routed_fix_at INTEGER NOT NULL DEFAULT 0," +
    "  ask_at INTEGER NOT NULL DEFAULT 0, ask_next TEXT," +
    "  legs TEXT, err TEXT)").run();
  runLiveReady = true;
}

async function liveGet(env, trip) {
  if (!trip) return null;
  try {
    await ensureRunLive(env);
    const r = await env.DB.prepare("SELECT * FROM run_live WHERE trip=?").bind(String(trip)).first();
    if (!r) return null;
    let legs = {};
    try { legs = JSON.parse(r.legs || "{}") || {}; } catch (e) { legs = {}; }
    return Object.assign({}, r, { legs });
  } catch (e) { return null; }
}

/* Where the driving phone says it is. Only a sure enough, recent fix. */
async function liveFix(env, trip, fix, now) {
  const lat = Number(fix && fix.lat), lng = Number(fix && fix.lng);
  /* By its age, not the phone's clock, which may be minutes out. */
  const acc = Number(fix && fix.acc) || 0;
  const at = (fix && fix.at) ? Number(fix.at) : now - Math.max(0, Number(fix && fix.age) || 0);
  if (!trip || !isFinite(lat) || !isFinite(lng) || (lat === 0 && lng === 0)) return null;
  if (acc > LIVE_MAX_ACC_M || at > now + 60000 || now - at > LIVE_FRESH_MS) return null;
  await ensureRunLive(env);
  const had = await liveGet(env, trip);
  if (had && Number(had.fix_at) >= at) return had;
  if (had && at - Number(had.fix_at) < LIVE_FIX_EVERY_MS) return had;
  if (!had) {
    try {
      await env.DB.prepare("DELETE FROM run_live WHERE fix_at < ?").bind(now - 7 * 86400000).run();
    } catch (e) {}
    await env.DB.prepare(
      "INSERT OR IGNORE INTO run_live (trip, lat, lng, acc, fix_at) VALUES (?,?,?,?,?)")
      .bind(String(trip), lat, lng, acc, at).run();
  } else {
    await env.DB.prepare("UPDATE run_live SET lat=?, lng=?, acc=?, fix_at=? WHERE trip=? AND fix_at<?")
      .bind(lat, lng, acc, at, String(trip), at).run();
  }
  return await liveGet(env, trip);
}

/* ==========================================================================
   HOW LONG THE BUS STANDS AT EACH STOP, LEARNED FROM REAL RUNS, from w2.98.0
   (Asim, 19 Nov 2026)

   The live estimate adds a stand at every stop the bus calls at before the
   passenger's own. Until now that was dwellSeconds, 75 s, at every kerb. A
   stop where three people climb on with a pram is not a stop where one man
   steps up, and the estimate should know which is which.

   Measured from the driving phone's own fixes, on this server's clock, so a
   phone whose clock is minutes out cannot bend it:

       arrived   the first fix within DWELL_NEAR_M of the stop's pin
       left      the first fix after that beyond it

   A stand is only kept when both ends are sure: a fix no more than
   DWELL_GAP_MS before the arrival and after the last one inside, so a phone
   that was locked on the way in or out does not turn into a ten minute stand.
   And only at a stop the run marked Picked up: a stop driven past stands for
   nothing, and a Nobody here wait is longer than a pickup, so counting it
   would put the bus later than it is, the side this file never leans to.

   Each stop's figure is the middle of its last DWELL_KEEP sure stands, by
   route and stop name (ids are renumbered, names are not), once it has
   DWELL_NEED of them. Until then, and for anything that goes wrong here, the
   75 s setting stands. Only the live estimate uses it. The Bus Stops
   timetable is never touched. No screen and no setting.
   ========================================================================== */
const DWELL_NEAR_M = 80;               /* at the stop: this close to its pin, on a fix this sure */
const DWELL_GAP_MS = 45000;            /* a fix this close before arriving and after leaving */
const DWELL_MIN_S = 10;                /* a stand shorter or longer than these is not a stand */
const DWELL_MAX_S = 600;
const DWELL_KEEP = 8;                  /* the last this many sure stands per stop */
const DWELL_NEED = 3;                  /* and at least this many before it is used */
const DWELL_MEMO_MS = 5 * 60000;
const DWELL_KEEP_DAYS = 180;

let stopDwellReady = false;
async function ensureStopDwell(env) {
  if (stopDwellReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS stop_dwell (" +
    "  trip TEXT NOT NULL, stop_id TEXT NOT NULL," +
    "  route TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT ''," +
    "  arrived INTEGER NOT NULL, sure_in INTEGER NOT NULL DEFAULT 0," +
    "  last_in INTEGER NOT NULL, left_at INTEGER, sure_out INTEGER NOT NULL DEFAULT 0," +
    "  PRIMARY KEY (trip, stop_id))").run();
  stopDwellReady = true;
}

/* One stop across renumbering: its route and its name, as typed. */
const dwellKey = (route, name) =>
  String(route || "").trim().toLowerCase() + "|" +
  String(name || "").trim().toLowerCase().replace(/\s+/g, " ");

/* One fix from the driving phone. `prevAt` is when the fix before it came,
   0 when none did. Called before liveFix writes this one. */
async function dwellFix(env, trip, ordered, fix, prevAt, now) {
  const lat = Number(fix && fix.lat), lng = Number(fix && fix.lng);
  const acc = Number(fix && fix.acc) || 0;
  const at = (fix && fix.at) ? Number(fix.at) : now - Math.max(0, Number(fix && fix.age) || 0);
  if (!trip || !isFinite(lat) || !isFinite(lng) || (lat === 0 && lng === 0)) return;
  if (acc > DWELL_NEAR_M || at > now + 60000 || now - at > LIVE_FRESH_MS) return;
  await ensureStopDwell(env);
  const here = { lat, lng };
  const pins = ordered.filter((s) => String(s.kind || "pickup") === "pickup" && hasPin(s));
  const byId = {};
  for (const s of pins) byId[String(s.id)] = s;

  const open = (await env.DB.prepare(
    "SELECT stop_id, last_in FROM stop_dwell WHERE trip=? AND left_at IS NULL").bind(String(trip)).all()).results || [];
  let inside = null;
  for (const r of open) {
    if (at <= Number(r.last_in)) { inside = r.stop_id; continue; }
    const s = byId[String(r.stop_id)];
    if (s && metresBetween(here, s) <= DWELL_NEAR_M) {
      inside = r.stop_id;
      await env.DB.prepare("UPDATE stop_dwell SET last_in=? WHERE trip=? AND stop_id=? AND last_in<?")
        .bind(at, String(trip), String(r.stop_id), at).run();
    } else {
      const sure = at - Number(r.last_in) <= DWELL_GAP_MS ? 1 : 0;
      await env.DB.prepare("UPDATE stop_dwell SET left_at=?, sure_out=? WHERE trip=? AND stop_id=? AND left_at IS NULL")
        .bind(at, sure, String(trip), String(r.stop_id)).run();
    }
  }
  if (inside !== null) return;

  let near = null, best = Infinity;
  for (const s of pins) {
    const m = metresBetween(here, s);
    if (m <= DWELL_NEAR_M && m < best) { near = s; best = m; }
  }
  if (!near) return;
  const sureIn = prevAt > 0 && at - prevAt <= DWELL_GAP_MS && at > prevAt ? 1 : 0;
  const put = await env.DB.prepare(
    "INSERT OR IGNORE INTO stop_dwell (trip, stop_id, route, name, arrived, sure_in, last_in) VALUES (?,?,?,?,?,?,?)")
    .bind(String(trip), String(near.id), String(near.route || ""), String(near.stop || ""), at, sureIn, at).run();
  if (put && put.meta && put.meta.changes) {
    try {
      await env.DB.prepare("DELETE FROM stop_dwell WHERE arrived < ?").bind(now - DWELL_KEEP_DAYS * 86400000).run();
    } catch (e) {}
  }
}

/* The middle of a list of seconds. */
function middleOf(list) {
  const v = list.slice().sort((a, b) => a - b);
  const n = v.length;
  return n % 2 ? v[(n - 1) / 2] : (v[n / 2 - 1] + v[n / 2]) / 2;
}

/* Every stop with enough history: dwellKey to seconds. Read at most every
   five minutes per database. {} when there is nothing or anything fails. */
const dwellMemo = new WeakMap();
async function learnedDwell(env, now) {
  const db = env && env.DB;
  if (!db) return {};
  const had = dwellMemo.get(db);
  if (had && now - had.at < DWELL_MEMO_MS && now >= had.at) return had.map;
  const map = {};
  try {
    await ensureStopDwell(env);
    const rows = (await db.prepare(
      "SELECT d.route, d.name, d.arrived, d.left_at FROM stop_dwell d " +
      "WHERE d.sure_in=1 AND d.sure_out=1 AND d.left_at IS NOT NULL AND EXISTS (" +
      "  SELECT 1 FROM trip_events e WHERE e.trip=d.trip AND e.stop_id=d.stop_id" +
      "  AND e.event IN ('" + TAP_PICKED.join("','") + "') AND e.status<>'Undone') " +
      "ORDER BY d.arrived DESC").all()).results || [];
    const by = {};
    for (const r of rows) {
      const s = (Number(r.left_at) - Number(r.arrived)) / 1000;
      if (!(s >= DWELL_MIN_S && s <= DWELL_MAX_S)) continue;
      const k = dwellKey(r.route, r.name);
      const l = (by[k] = by[k] || []);
      if (l.length < DWELL_KEEP) l.push(s);
    }
    for (const k of Object.keys(by)) if (by[k].length >= DWELL_NEED) map[k] = Math.round(middleOf(by[k]));
  } catch (e) { return {}; }
  dwellMemo.set(db, { at: now, map });
  return map;
}

/* The stand at one stop, in seconds: its own when it has one. */
function dwellAt(set, stop) {
  const own = set && set.dwellLearned && stop ? set.dwellLearned[dwellKey(stop.route, stop.stop)] : undefined;
  return typeof own === "number" && isFinite(own) && own > 0 ? own : set.dwellSeconds;
}

/* The stops the bus will pull into after `from`, in run order: every
   pickup somebody booked, and the church. */
function liveCalled(ordered, from, booked) {
  const out = [];
  for (let i = from + 1; i < ordered.length; i++) {
    const k = String(ordered[i].kind || "pickup");
    if (k === "arrival" || (k === "pickup" && booked.has(String(ordered[i].id)))) out.push(i);
  }
  return out;
}

const liveLegKey = (a, b) => String(a.id) + ">" + String(b.id);

function liveFrom(ordered, lastStopId) {
  if (!lastStopId) return 0;
  const i = ordered.findIndex((s) => String(s.id) === String(lastStopId));
  return i < 0 ? 0 : i;
}

/* The tap estimate for one stop, in ms. Only its differences are used here,
   so the run's offset is left out. */
function tapEtaNoOffset(key, ordered, lastStopId, i, booked, set) {
  const m = londonMoment(key, ordered[i].time);
  if (!m) return null;
  return m.getTime() - etaSavedMinutes(key, ordered, lastStopId, ordered[i].id, booked, set) * 60000;
}

/* Every stop ahead of the bus, id to ms, from where it is. null when the
   live estimate cannot be used and the tap estimate stands. */
function liveEtaMapFrom(key, ordered, lastStopId, booked, set, live, now) {
  if (!live || !live.next_id || !(Number(live.next_ms) > 0)) return null;
  if (now - Number(live.fix_at) > LIVE_FRESH_MS) return null;
  if (now - Number(live.routed_fix_at) > LIVE_FRESH_MS) return null;
  const from = liveFrom(ordered, lastStopId);
  const called = liveCalled(ordered, from, booked);
  if (!called.length || String(ordered[called[0]].id) !== String(live.next_id)) return null;

  const tap = (i) => tapEtaNoOffset(key, ordered, lastStopId, i, booked, set);
  const legs = live.legs || {};
  const out = {};
  let prev = called[0], at = Number(live.next_ms);
  out[ordered[prev].id] = at;
  for (let k = 1; k < called.length; k++) {
    const i = called[k];
    const leg = legs[liveLegKey(ordered[prev], ordered[i])];
    let step = null;
    if (leg && Number(leg.sec) >= 0) step = dwellAt(set, ordered[prev]) * 1000 + Number(leg.sec) * 1000;
    else {
      const a = tap(prev), b = tap(i);
      if (a !== null && b !== null) step = Math.max(0, b - a);
    }
    if (step === null) break;
    at += step;
    out[ordered[i].id] = at;
    prev = i;
  }

  /* A stop nobody booked, from the called stop before it, never after the
     called stop after it. One before the next called stop counts back. */
  const first = called[0];
  for (let i = from + 1; i < ordered.length; i++) {
    const s = ordered[i];
    if (s.id in out) continue;
    const k = String(s.kind || "pickup");
    if (k !== "pickup" && k !== "arrival") continue;
    const own = tap(i);
    if (own === null) continue;
    let p = -1, q = -1;
    for (let j = i - 1; j > from; j--) if (ordered[j].id in out) { p = j; break; }
    for (let j = i + 1; j < ordered.length; j++) if (ordered[j].id in out) { q = j; break; }
    let v = null;
    if (p >= 0) { const a = tap(p); if (a !== null) v = out[ordered[p].id] + Math.max(0, own - a); }
    else if (q === first) { const b = tap(q); if (b !== null) v = out[ordered[q].id] - Math.max(0, b - own); }
    if (v === null) continue;
    if (q >= 0) v = Math.min(v, out[ordered[q].id]);
    out[s.id] = Math.max(now, v);
  }
  return out;
}

async function liveEtaMap(env, key, route, all, state, booked, set) {
  if (!state || !state.trip || !state.started || state.ended) return null;
  const live = await liveGet(env, state.trip);
  if (!live) return null;
  return liveEtaMapFrom(key, stopsOnRoute(all, route), state.lastStopId,
                        bookedLessSkips(booked, state), set, live, Date.now());
}

/* ONE STOP'S ESTIMATE, in ms: from where the bus is when that can be used,
   the tap estimate when not. The caller has already checked the run may be
   projected at all. */
async function stopEtaMs(env, key, route, all, state, stopId, booked, set, liveMap) {
  const ordered = stopsOnRoute(all, route);
  const stop = ordered.find((x) => String(x.id) === String(stopId));
  if (!stop) return null;
  /* SKIPPED STOPS (w2.116.0): off the ordinary walk, and the ones still to
     come are driven to after the last booked stop, then Church. */
  const plain = bookedLessSkips(booked, state);
  const pending = skipsPending(state, ordered);
  if ((pending.length || backFromSkip(state)) && (stop.arrival || pending.indexOf(stop) !== -1)) {
    const chain = await skipChainMs(env, key, route, all, state, plain, set, liveMap, ordered, pending);
    if (chain && chain[stop.id] !== undefined) return chain[stop.id];
  }
  return stopEtaPlain(env, key, route, all, state, stop, plain, set, liveMap, ordered);
}

/* The skipped stops still to come, and Church after them, id to ms. From the
   last booked stop still ahead (its estimate and its stand), else from now
   at the last stop marked; each one the drive from the one before (pins,
   else the timetable gap) and its stand. */
async function skipChainMs(env, key, route, all, state, plain, set, liveMap, ordered, pending) {
  const sv = state.served || {};
  const fromIdx = liveFrom(ordered, state.lastStopId);
  let last = null;
  for (let i = fromIdx + 1; i < ordered.length; i++) {
    const s = ordered[i];
    if (String(s.kind || "pickup") === "pickup" && !s.arrival && !s.depart &&
        plain.has(String(s.id)) && !sv[s.id]) last = s;
  }
  const now = Date.now();
  let at, from;
  if (last) {
    const e = await stopEtaPlain(env, key, route, all, state, last, plain, set, liveMap, ordered);
    if (e === null || e === undefined || !isFinite(e)) return null;
    at = Math.max(now, e) + dwellAt(set, last) * 1000;
    from = last;
  } else {
    at = now;
    from = ordered.find((s) => String(s.id) === String(state.lastStopId)) ||
           ordered.find((s) => s.depart) || null;
  }
  const leg = (a, b) => {
    if (a && hasPin(a) && hasPin(b)) return driveMinutes(a, b, set) * 60000;
    if (!a) return 0;
    const ma = londonMoment(key, a.time), mb = londonMoment(key, b.time);
    return (ma && mb) ? Math.abs(mb.getTime() - ma.getTime()) : 0;
  };
  const out = {};
  for (const p of pending) {
    at += leg(from, p);
    out[p.id] = at;
    at += dwellAt(set, p) * 1000;
    from = p;
  }
  const arr = ordered.find((s) => s.arrival);
  if (arr) out[arr.id] = at + leg(from, arr);
  return out;
}

async function stopEtaPlain(env, key, route, all, state, stop, booked, set, liveMap, ordered) {
  const map = liveMap !== undefined ? liveMap : await liveEtaMap(env, key, route, all, state, booked, set);
  if (map && map[stop.id] !== undefined) return map[stop.id];
  const sched = londonMoment(key, stop.time);
  if (!sched) return null;
  const saved = etaSavedMinutes(key, ordered, state.lastStopId, stop.id, booked, set);
  return sched.getTime() + Number(state.offset) * 60000 - saved * 60000;
}

/* ASK FOR THE ROUTE, at most once a minute per run, and at once when the
   next called stop changes. The sheet answers { ok, next:{sec,traffic},
   legs:{ key:{sec,traffic} } }. A failed ask is not repeated for a minute,
   and leaves the last good answer to age out on its own. */
async function liveRoute(env, key, route, all, state, booked, set, now) {
  if (!state || !state.trip || !state.started || state.ended) return false;
  const live = await liveGet(env, state.trip);
  if (!live || now - Number(live.fix_at) > LIVE_FRESH_MS) return false;
  const ordered = stopsOnRoute(all, route);
  const from = liveFrom(ordered, state.lastStopId);
  booked = bookedLessSkips(booked, state);
  const called = liveCalled(ordered, from, booked);
  if (!called.length) return false;
  const N = ordered[called[0]];
  if (!hasPin(N)) return false;

  const same = String(live.next_id || "") === String(N.id);
  const asked = String(live.ask_next || "") === String(N.id) && now - Number(live.ask_at) < LIVE_ROUTE_EVERY_MS;
  if (asked) return false;
  if (same && now - Number(live.routed_fix_at) < LIVE_ROUTE_EVERY_MS) return false;

  /* Claimed before asking, so polls five seconds apart do not ask twice. */
  const claim = await env.DB.prepare(
    "UPDATE run_live SET ask_at=?, ask_next=? WHERE trip=? AND ask_at=?")
    .bind(now, String(N.id), String(state.trip), Number(live.ask_at) || 0).run();
  if (!(claim && claim.meta && claim.meta.changes)) return false;

  const offset = Number(state.offset) || 0;
  const tapAbs = (i) => {
    const v = tapEtaNoOffset(key, ordered, state.lastStopId, i, booked, set);
    return v === null ? now : v + offset * 60000;
  };
  /* Four legs an ask at most, nearest first, so the sheet answers well
     inside LIVE_ROUTE_MS; the rest are asked on the minutes after. */
  const legs = [];
  for (let k = 1; k < called.length && legs.length < LIVE_LEGS_PER_ASK; k++) {
    const a = ordered[called[k - 1]], b = ordered[called[k]];
    if (!hasPin(a) || !hasPin(b)) continue;
    const lk = liveLegKey(a, b), had = live.legs[lk];
    if (had && now - Number(had.at) < LIVE_LEG_EVERY_MS) continue;
    legs.push({ key: lk, from: { lat: a.lat, lng: a.lng }, to: { lat: b.lat, lng: b.lng },
                depart: Math.max(now + 60000, tapAbs(called[k - 1])) });
  }

  const fixAt = Number(live.fix_at);
  let got = null;
  try {
    got = await sheetAsk(env, { action: "route",
      from: { lat: Number(live.lat), lng: Number(live.lng) },
      to: { lat: N.lat, lng: N.lng }, depart: now + 30000, legs: legs }, LIVE_ROUTE_MS);
  } catch (e) { got = null; }

  if (!got || got.ok !== true || !got.next || !(Number(got.next.sec) >= 0)) {
    const why = String((got && (got.error || got.message)) || "no answer").slice(0, 200);
    try { await env.DB.prepare("UPDATE run_live SET err=? WHERE trip=?").bind(why, String(state.trip)).run(); }
    catch (e) {}
    await runLocNote(env, state.trip, "fail", now, why);
    return false;
  }
  const merged = Object.assign({}, live.legs);
  const back = (got.legs && typeof got.legs === "object") ? got.legs : {};
  for (const lk of Object.keys(back)) {
    const v = back[lk];
    if (v && Number(v.sec) >= 0) merged[lk] = { sec: Number(v.sec), traffic: v.traffic ? 1 : 0, at: now };
  }
  await env.DB.prepare(
    "UPDATE run_live SET next_id=?, next_ms=?, next_traffic=?, routed_fix_at=?, legs=?, err=NULL WHERE trip=?")
    .bind(String(N.id), fixAt + Number(got.next.sec) * 1000, got.next.traffic ? 1 : 0,
          fixAt, JSON.stringify(merged), String(state.trip)).run();
  await runLocNote(env, state.trip, "ok", now);
  return true;
}

/* LIVE LOCATION, PER RUN, from w2.105.0 (Asim, 22 Nov 2026). On 22 Nov
   neither bus's times came from location and nothing on record said why:
   the phone sending nothing and Google not answering looked the same. So
   each run keeps a count: fixes from the phone driving it (and when the
   first and last came), fixes too vague to use, fixes from another phone
   signed in as its driver, and the sheet's Google drive times that came
   back or failed, with the last reason. The Sunday run report reads it
   (sheet v1.149.0, action livelog). Counts and times only, no positions.
   The row "_since" says from when this was kept, so a run before it reads
   "not recorded" rather than "none". Kept 60 days. */
const RUN_LOC_KEEP_MS = 60 * 86400000;
let runLocReady = false;
async function ensureRunLoc(env) {
  if (runLocReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS run_loc (" +
    "  trip TEXT PRIMARY KEY," +
    "  made INTEGER NOT NULL DEFAULT 0," +
    "  got INTEGER NOT NULL DEFAULT 0, first_at INTEGER, last_at INTEGER," +
    "  vague INTEGER NOT NULL DEFAULT 0, other INTEGER NOT NULL DEFAULT 0," +
    "  route_ok INTEGER NOT NULL DEFAULT 0, route_fail INTEGER NOT NULL DEFAULT 0," +
    "  route_err TEXT)").run();
  await env.DB.prepare("INSERT OR IGNORE INTO run_loc (trip, made) VALUES ('_since', ?)").bind(Date.now()).run();
  runLocReady = true;
}

/* what: "got" (a usable fix from the driving phone), "vague", "other",
   "ok" or "fail" (a Google drive-time ask). Never throws. */
async function runLocNote(env, trip, what, now, why) {
  if (!trip || !env || !env.DB) return;
  try {
    await ensureRunLoc(env);
    const ins = await env.DB.prepare("INSERT OR IGNORE INTO run_loc (trip, made) VALUES (?,?)")
      .bind(String(trip), now).run();
    if (ins && ins.meta && ins.meta.changes) {
      try {
        await env.DB.prepare("DELETE FROM run_loc WHERE trip<>'_since' AND made < ?")
          .bind(now - RUN_LOC_KEEP_MS).run();
      } catch (e) {}
    }
    let sql = null, args = [];
    if (what === "got") {
      sql = "UPDATE run_loc SET got=got+1, first_at=COALESCE(first_at, ?), last_at=? WHERE trip=?";
      args = [now, now];
    } else if (what === "vague") sql = "UPDATE run_loc SET vague=vague+1 WHERE trip=?";
    else if (what === "other") sql = "UPDATE run_loc SET other=other+1 WHERE trip=?";
    else if (what === "ok") sql = "UPDATE run_loc SET route_ok=route_ok+1 WHERE trip=?";
    else if (what === "fail") {
      sql = "UPDATE run_loc SET route_fail=route_fail+1, route_err=? WHERE trip=?";
      args = [String(why || "no answer").slice(0, 200)];
    }
    if (!sql) return;
    await env.DB.prepare(sql).bind(...args, String(trip)).run();
  } catch (e) {}
}

/* For the run report (w2.109.0): that Sunday's stops moved to the other
   route, { id: route }, and each split route's Trip 2 stops. */
async function dayPlanFor(env, sundayIn) {
  const key = anyToKey(sundayIn) || runSunday();
  const moves = {};
  for (const m of await stopMovesOn(env, key)) moves[m.id] = m.to;
  const splits = {};
  const day = (await splitDay(env, key)) || {};
  for (const rt of Object.keys(day)) if (splitOn(day[rt])) splits[rt] = (day[rt].t2 || []).slice();
  /* A special event's night (w2.172.0): its name, for the run report. */
  const sp = specialList().find((x) => x && x.key === key) || null;
  /* Its own stops (w2.177.0), so the report lists one booked and never marked. */
  const nightOnly = sp ? (sp.stops || []).map((x) => ({ id: x.id, route: x.route, stop: x.stop, after: x.after || "" })) : [];
  return { ok: true, sunday: key, moves, splits, special: sp ? String(sp.name || "") : "", nightStops: nightOnly };
}

/* For the run report: each asked-for run's counts, and from when they
   were kept. */
async function runLocFor(env, trips) {
  await ensureRunLoc(env);
  const since = await env.DB.prepare("SELECT made FROM run_loc WHERE trip='_since'").first();
  const out = {};
  for (const id of (Array.isArray(trips) ? trips : []).slice(0, 20)) {
    const t = String(id || "").trim();
    if (!t || t === "_since") continue;
    const r = await env.DB.prepare("SELECT * FROM run_loc WHERE trip=?").bind(t).first();
    out[t] = r ? { got: Number(r.got) || 0, first: r.first_at ? Number(r.first_at) : null,
                   last: r.last_at ? Number(r.last_at) : null, vague: Number(r.vague) || 0,
                   other: Number(r.other) || 0, ok: Number(r.route_ok) || 0,
                   fail: Number(r.route_fail) || 0, err: r.route_err || "" }
               : { got: 0, first: null, last: null, vague: 0, other: 0, ok: 0, fail: 0, err: "" };
  }
  return { ok: true, since: since ? Number(since.made) : Date.now(), trips: out };
}

/* ==========================================================================
   SMALL HELPERS
   ========================================================================== */

/* Eleven digits, starting with a zero, and nothing else accepted. Forgiving
   about how it is typed and strict about what it becomes. Identical rules to
   normalisePhone in Code.gs — they must agree or a number saved on one side
   is not found by the other. */
function normalisePhone(raw) {
  let d = String(raw == null ? "" : raw).replace(/[^0-9+]/g, "");
  if (d.indexOf("+44") === 0) d = "0" + d.substring(3);
  else if (d.indexOf("0044") === 0) d = "0" + d.substring(4);
  else if (d.indexOf("44") === 0 && d.length === 12) d = "0" + d.substring(2);
  d = d.replace(/[^0-9]/g, "");
  if (d.length !== 11) return "";
  if (d.charAt(0) !== "0") return "";
  return d;
}

/* SHA-256 of salt:number, first 24 hex characters. Identical to passengerId
   in Code.gs, which is what lets a booking made before the move still be
   found by the phone that made it. */
async function passengerId(env, phone) {
  if (!phone) return "";
  const bytes = new TextEncoder().encode(saltOf(env) + ":" + phone);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0")).join("").substring(0, 24);
}

/* The row this person owns. Number first, old browser handle second — a
   booking made before numbers existed has no fingerprint, so it is still
   found by the handle. A row that already has an owner is never handed over
   on a handle match, whoever is asking. */
function bookingFor(rows, pid, ref) {
  let mine = null;
  if (pid) for (const b of rows) if (b.pid && b.pid === pid) mine = b;
  if (!mine && ref) for (const b of rows) if (!b.pid && b.device === ref) mine = b;
  return mine;
}

function json(obj, status) {
  if (obj && typeof obj === "object" && obj.script === undefined) {
    /* script is what the pages read before the three numbers were split
       apart. Kept so a page that has not been redeployed yet still sees
       something, and so nothing else that reads it has to change. */
    obj.script = SCRIPT_VERSION;
    obj.server = SCRIPT_VERSION;
    if (sheetVersion) obj.sheet = sheetVersion;
  }
  /* Over the top of anything already there, including a copy on the shelved
     rota: that was built up to an hour ago, and this was told on the last
     sync, which a Drivers tab edit sends within seconds. */
  const ring = contactNow();
  if (ring && obj && typeof obj === "object" && !Array.isArray(obj)) {
    obj.coordinator = ring;
  }
  if (leadRoles && obj && typeof obj === "object" && !Array.isArray(obj)) {
    obj.leadRoles = leadRoles;
  }
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: {
      "content-type": "application/json;charset=UTF-8",
      /* The pages are on GitHub Pages and this is another origin. Apps Script
         answered any origin and nothing here is more private than it was:
         a booking row names nobody. */
      "access-control-allow-origin": "*",
      "cache-control": "no-store"
    }
  });
}

/* ==========================================================================
   READING WHAT THE SHEET OWNS
   ========================================================================== */

/* getStops(env, key): the timetable as it stands for that Sunday (the run
   Sunday when no key is given), with any stop moved to the other route for
   that Sunday alone laid over it (stopMovesOn). getStopsRaw is the Bus
   Stops tab with nothing laid over. */
async function getStops(env, key, opt) {
  const k = key || runDay();
  let list = await getStopsRaw(env);
  let moves = [];
  try { moves = await stopMovesOn(env, k); } catch (e) { moves = []; }
  if (moves.length) list = applyStopMoves(list, moves);
  /* Trip 2's call at a full Trip 1 stop (w2.142.0), with or without the split. */
  try { list = await applySplitExtrasFor(env, k, list); } catch (e) {}
  const sp = specialFor(k);
  /* The day's plan from booked stops (w2.127.0), once bookings have closed.
     A special's plan is in its own times, so it goes on after them (w2.209.0). */
  if (!sp && !(opt && opt.noPlan) && new Date(k + "T12:00:00Z").getUTCDay() === 0) { try { list = await applyDayPlansFor(env, k, list); } catch (e) {} }
  /* A second trip for overflow (w2.106.0), unless asked for without it. */
  if (!(opt && opt.noSplit)) { try { list = await applySplitsFor(env, k, list); } catch (e) {} }
  /* A special event's own times (w2.163.0). */
  if (sp && isJourney(sp)) return journeyStops(sp);
  if (sp) {
    list = specialTimes(list, sp);
    if (!(opt && opt.noPlan)) { try { list = await applyDayPlansFor(env, k, list); } catch (e) {} }
  }
  return list;
}
/* A JOURNEY (w2.191.0, Asim, 28 Dec 2026: e.g. Festival of Life). No
   pickups: everyone boards at Church at the agreed time. Bus 1 (on the North
   line) fills first, then Bus 2 (South), then a hired Bus 3 when the
   coordinators add one: a list only, no Driver App run. */
const JOURNEY_PICK = { North: "JB1", South: "JB2" };
const JOURNEY_BUS3 = "JB3";
const JOURNEY_ONE = "JC";
function isJourney(sp) { return !!(sp && sp.kind === "journey"); }
/* THE WHOLE JOURNEY CALLED OFF (w2.203.0, Asim 29 Dec 2026: "All off" is the
   whole journey off, a hired Bus 3 included). */
function journeyOff(sp, rotaRow) {
  return isJourney(sp) && routeCancelled(rotaRow, "North") && routeCancelled(rotaRow, "South");
}
function journeyOffWords(sp) { return String((sp && sp.name) || "") + " is called off."; }
function journeyBusName(route) { return route === "South" ? "Bus 2" : route === "Hired" ? "Bus 3" : "Bus 1"; }
/* Each bus's seats and seats booked, this booking's own left out. */
async function journeyBuses(env, sp, pid, ref, rowId) {
  const rows = await liveBookings(env, sp.key);
  /* A coordinator's edit names the row itself (w2.192.0). */
  const mine = rowId ? (rows.find((r) => Number(r.row) === Number(rowId)) || null) : (pid || ref) ? bookingFor(rows, pid, ref) : null;
  const buses = await getBuses(env);
  let rotaRow = null;
  try { rotaRow = await getRotaRow(env, sp.key); } catch (e) {}
  const out = [];
  for (const rt of ["North", "South"]) {
    if (routeCancelled(rotaRow, rt)) continue;
    let bus = {};
    try { bus = await busFor(env, sp.key, rt, buses, rotaRow); } catch (e) {}
    out.push({ route: rt, id: JOURNEY_PICK[rt], reg: bus.reg || "", seats: Number(bus.seats) || 0 });
  }
  /* Not on a journey called off (w2.203.0): the hired Bus 3 goes with it. */
  if (Number(sp.bus3) > 0 && !journeyOff(sp, rotaRow)) out.push({ route: "Hired", id: JOURNEY_BUS3, reg: "Hired", seats: Number(sp.bus3) });
  for (const b of out) {
    b.booked = rows.filter((r) => r.stopId === b.id && !(mine && r.row === mine.row))
      .reduce((n, r) => n + (Number(r.seats) || 0), 0);
  }
  return { list: out, mine };
}
async function journeyPick(env, sp, seats, pid, ref, rowId) {
  const { list, mine } = await journeyBuses(env, sp, pid, ref, rowId);
  const fits = (b) => b.seats - b.booked >= seats;
  /* Kept on the bus it is on while it still fits there. */
  const had = mine ? list.find((b) => b.id === mine.stopId) : null;
  const b = (had && fits(had)) ? had : list.find(fits);
  if (!b) {
    /* Only when every bus really is full (w2.192.0, audit of PRs 292-297):
       a party too big for the seats left is refused, nobody is told. */
    if (list.length && list.every((x) => x.booked >= x.seats)) { try { await journeyFull(env, sp, list); } catch (e) {} }
    return null;
  }
  return { id: b.id, route: b.route, stop: "Church", time: sp.church, arrival: false };
}
/* A JOURNEY'S BUS CALLED OFF (w2.201.0, Asim, 28 Dec 2026: "Move them to
   Bus 2"). Its passengers move, first booked first, to the next bus with
   room (Bus 2, then a hired Bus 3), each phone told its new bus once. A party
   that fits nowhere stays where it was and hears "No bus" as before. */
async function journeyMoveOff(env, sp, route) {
  const from = JOURNEY_PICK[route];
  if (!from) return 0;
  const rows = (await liveBookings(env, sp.key))
    .filter((r) => r.stopId === from && Number(r.seats) > 0)
    .sort((a, b) => Number(a.row) - Number(b.row));
  if (!rows.length) return 0;
  const { list } = await journeyBuses(env, sp, "", "");
  const into = {};
  let moved = 0;
  for (const r of rows) {
    const seats = Number(r.seats) || 0;
    const b = list.find((x) => x.id !== from && x.seats - x.booked >= seats);
    if (!b) continue;
    const res = await env.DB.prepare("UPDATE bookings SET route=?, stop_id=?, stop='Church', synced=0 WHERE id=? AND stop_id=?")
      .bind(b.route, b.id, Number(r.row), from).run();
    if (!(res && res.meta && res.meta.changes)) continue;
    b.booked += seats;
    moved++;
    into[b.route] = (into[b.route] || 0) + seats;
    const once = await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
      .bind("jmove|" + sp.key + "|" + r.row + "|" + b.id, "1").run();
    if (once && once.meta && once.meta.changes === 0) continue;
    try {
      await tellBookingPhones(env, r.pid, "jmove-" + r.row, "Now on " + journeyBusName(b.route),
        String(sp.name || "") + ", " + shortDay(sp.key) + ". " + journeyBusName(route) + " is not running.", "");
    } catch (e) {}
  }
  if (moved) {
    const where = Object.keys(into).map((rt) => seatWord(into[rt]) + " to " + journeyBusName(rt)).join(", ");
    try { await trail(env, { title: String(sp.name || "") + ": " + journeyBusName(route) + " called off", body: "Moved " + where + "." }); } catch (e) {}
  }
  return moved;
}
/* One line to coordinators, once, when the buses are full. */
async function journeyFull(env, sp, list) {
  const names = list.map((b) => journeyBusName(b.route));
  const words = names.length > 1 ? names.slice(0, -1).join(", ") + " and " + names[names.length - 1] : names[0] || "Bus 1";
  await trail(env, { once: "p|jfull|" + sp.key + "|" + list.length, plain: true, kind: "special",
                     go: "special/" + sp.id, title: String(sp.name || "") + ": " + words + " full", body: shortDay(sp.key) + "." });
}
function journeyStops(sp) {
  const out = [];
  for (const rt of ["North", "South"]) {
    out.push({ id: JOURNEY_PICK[rt], route: rt, time: sp.church, stop: "Church", postcode: "", where: "",
               kind: "pickup", arrival: false, depart: false });
    out.push({ id: "JA" + (rt === "North" ? 1 : 2), route: rt, time: sp.ends || sp.church, stop: "Church", postcode: "", where: "",
               kind: "arrival", arrival: true, depart: false });
  }
  return out;
}

async function getStopsRaw(env) {
  /* SELECT * rather than naming lat and lng: a database this Worker has not
     yet added those columns to must still answer the board, and a stop with
     no pin is the ordinary case until the six coordinates are typed in. */
  let results = [];
  try {
    ({ results } = await env.DB.prepare("SELECT * FROM stops ORDER BY route, seq").all());
  } catch (e) { results = []; }
  return (results || []).map((r) => ({
    id: r.stop_id, route: r.route, time: r.time, stop: r.stop,
    postcode: r.postcode || "", where: r.place || "",
    kind: r.kind || "pickup",
    arrival: r.kind === "arrival", depart: r.kind === "depart",
    /* A blank cell is no pin, not a pin at the equator. Zero is a real
       coordinate in the Gulf of Guinea and half a world from Liverpool, so it
       has to be told apart from empty or the geometry silently reads every
       unfilled stop as the same place. */
    lat: numOrNull(r.lat), lng: numOrNull(r.lng)
  }));
}

function numOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return isFinite(n) ? n : null;
}

/* WHAT A STOP TAP IS CALLED, AND THERE ARE TWO NAMES FOR EACH.

   The driver app has always sent "pickup" for Picked up and "empty" for
   Nobody there (its buttons' data-tripkind). The tap alerts, the Run record
   and the coordinator's Add were written against "picked" and "none", the
   words the tests used, so up to w2.30.0 not one real tap woke the next
   stop's passengers or showed on the Run record, and Add could put a second
   time beside a driver's real one. The sheet always read all four.

   One list, read everywhere a tap is asked about. The older words stay in
   it, because rows the coordinator's Add wrote before w2.30.1 say "picked".
   Anything written from now says what the driver app says. */
const TAP_PICKED = ["pickup", "picked"];
const TAP_EMPTY = ["empty", "none"];
const TAP_KINDS = TAP_PICKED.concat(TAP_EMPTY);
const isStopTap = (kind) => TAP_KINDS.indexOf(String(kind || "").trim().toLowerCase()) !== -1;
const TAP_SQL = "('" + TAP_KINDS.join("','") + "')";
/* A skipped stop (w2.116.0): "skip" sends it to the end of the run, and
   "tochurch" is Go to Church when it is the last one left. Never stop taps. */
/* "skipgo" is Continue to it (w2.120.0, audit 30 Nov 2026), kept on the
   record so a phone taking the run over does not ask again. */
const SKIP_EVENTS = ["skip", "tochurch", "skipgo"];

/* The skipped stops still to come: skipped, not answered since, and no Go to
   Church. In run order. */
function skipsPending(state, ordered) {
  const sk = (state && state.skipped) || {}, sv = (state && state.served) || {};
  return ordered.filter((s) => sk[s.id] && !sk[s.id].gone && !sv[s.id]);
}
/* Every skipped stop not answered since, Go to Church or not: off the run's
   ordinary order. */
function skipsOpen(state) {
  const sk = (state && state.skipped) || {}, sv = (state && state.served) || {};
  return Object.keys(sk).filter((id) => !sv[id]);
}
/* booked without the skipped stops, for the ordinary walk. Once a stop has
   been skipped, without the stops already answered too: after going back for
   a skipped stop, the ones answered beyond it are not called at again. */
function bookedLessSkips(booked, state) {
  const sk = (state && state.skipped) || {};
  if (!booked || !Object.keys(sk).length) return booked;
  const off = skipsOpen(state), sv = (state && state.served) || {};
  return new Set([...booked].filter((id) => off.indexOf(String(id)) === -1 && !sv[id]));
}
/* The last stop marked was a skipped one: the bus went back for it. */
function backFromSkip(state) {
  const id = state && state.lastStopId;
  return !!(id && state.skipped && state.skipped[id] && state.served && state.served[id]);
}

/* A STOP IS ITS NUMBER. The coordinator keeps a fixed range of numbers and
   edits the place behind one when the passengers change, so N05 can be one
   road this month and another the next. Everything is matched by number.

   The name is only ever COMPARED, never matched on: a booking or a tap keeps
   the name its number had at the time, and when that differs from the
   timetable's name for the same number today, the place has changed since.
   That is how the guards below notice a seat booked at the old place, and how
   a past Sunday's record can say what its stop was then. Spacing and capitals
   are not a change. */
const stopWords = (x) => String(x || "").trim().toLowerCase().replace(/\s+/g, " ");
const sameStopName = (a, b) => stopWords(a) === stopWords(b);

/* Every stop on one route, in the order a driver taps them, departure row
   first. getStops already orders by route then seq, so filtering keeps it. */
const stopsOnRoute = (all, route) =>
  all.filter((s) => String(s.route || "") === String(route || ""));

/* A Depart row is a timing point, not a place anybody waits. Filtered out
   here rather than at each call site so it cannot leak into a booking list,
   a seat count or a driver's tap list by somebody forgetting one. */
const pickupsAndArrivals = (all) => all.filter((s) => !s.depart);

/* The same stops with the doorstep address removed, for the page anybody can
   open. Fields are listed rather than deleted, so a field added later has to
   be let out deliberately instead of leaking the day it is written. */
const publicStops = (list) => list.map((s) => ({
  route: s.route, id: s.id, time: s.time, stop: s.stop,
  postcode: s.postcode, arrival: s.arrival, depart: s.depart
}));

function routeNames(stops) {
  const seen = {}, out = [];
  /* Not a "~" route: one trip of a split route (w2.106.0). */
  for (const s of stops) if (s.route && !seen[s.route] && String(s.route).indexOf("~") === -1) { seen[s.route] = 1; out.push(s.route); }
  return out;
}

function departStopFor(all, route) {
  for (const s of all) if (s.depart && s.route === route && s.time) return s;
  return null;
}

/* From w2.24.0 each bus also carries its renewal dates and the route it takes
   in odd months, from the Buses tab. Kept beside the table in settings
   (bus_extra, by registration) rather than as new columns, so an older
   database answers exactly as before and a sync from an older sheet, which
   sends neither, leaves the last ones alone. */
async function getBuses(env) {
  const { results } = await env.DB.prepare(
    "SELECT reg, seats, active FROM buses").all();
  let extra = {};
  try { extra = (await cacheGet(env, "bus_extra")) || {}; } catch (e) {}
  /* From w2.30.0 a renewal recorded in the coordinator's app shows here at
     once, before the sheet has written it on the Buses tab. The sync that
     names it as applied brings the tab's own date, and it stops being laid
     over then. */
  const over = {};
  /* From w2.35.0 a bus changed or added in the coordinator's app, the same
     way: laid over the table until the sheet has filed it, so the seat
     counts and the rotation have it at once. */
  const edits = [];
  try {
    for (const a of await coordPending(env, ["vlog", "vfix", "bus"])) {
      if (a.kind === "bus") { edits.push(a.body || {}); continue; }
      const b = a.body || {};
      const set = (reg, item, next) => {
        if (!reg || !item || !rnParts(next)) return;
        (over[String(reg).toUpperCase()] = over[String(reg).toUpperCase()] || {})[item] = next;
      };
      if (a.kind === "vlog" && b.status === "Done" && b.moves !== false) set(b.reg, VLOG_ITEM[b.what], b.next);
      if (a.kind === "vfix") for (const t of b.targets || []) set(t.reg, t.item, t.next);
    }
  } catch (e) {}
  const list = (results || []).map((b) => {
    const reg = String(b.reg || "").toUpperCase();
    const x = extra[reg] || {};
    /* Notes from v1.98.0 of the sheet. noNotes: an older sheet, which sends
       none, so the Buses screen does not offer to change them. */
    return { reg: b.reg, seats: Number(b.seats) || 0, active: !!b.active,
             dates: Object.assign({}, x.dates || {}), oddRoute: x.oddRoute || "",
             notes: typeof x.notes === "string" ? x.notes : "", noNotes: typeof x.notes !== "string" || !!x.notesCut };
  });
  for (const e of edits) busEditApply(list, e);
  /* After the edits, so a bus added in the app has a renewal recorded on it
     too. */
  for (const b of list) {
    const o = over[String(b.reg || "").toUpperCase()];
    if (o) b.dates = Object.assign({}, b.dates || {}, o);
  }
  return list;
}

async function getRotaRow(env, key) {
  /* A special event's night (w2.170.0): its own drivers, named on its
     card, and no bus of its own, so each route takes the usual one. */
  const sp = specialList().find((s) => s && s.key === key);
  /* Its own bus per route when chosen on its page (w2.183.0, Asim, 28 Dec
     2026); blank = the monthly bus. */
  if (sp) return { sunday: key, north: String(sp.north || ""), north_cover: "", north_bus: String(sp.northBus || ""),
                   south: String(sp.south || ""), south_cover: "", south_bus: String(sp.southBus || ""),
                   /* North off / South off on its own page (w2.176.0, audit 27 Dec 2026). */
                   status: String(sp.status || ""), notes: sp.name || "" };
  return await env.DB.prepare(
    "SELECT * FROM rota WHERE sunday = ?").bind(key).first();
}

/* ---- which bus is on which route --------------------------------------
   Odd calendar months follow the configured pairing, even months are the
   reverse. A month is four or five Sundays, so the swap never falls into
   step with a three or four driver rota and nobody stays in one bus.
   An entry in the rota's own bus column beats all of it, for that Sunday. */
/* Blank from w2.25.0: the pairing is the Buses tab's, and a Sunday with no
   pairing there gets no bus rather than another church's registration. */
const BUS_ROTATION_ODD = { north: "", south: "" };

/* The pairing is the Buses tab's from w2.24.0: the active bus marked North in
   its "Route in odd months" column and the one marked South. Either missing,
   or no buses given, the constant above, as before. */
function busPairing(buses) {
  let north = "", south = "";
  for (const b of buses || []) {
    if (!b || !b.active) continue;
    if (b.oddRoute === "North" && !north) north = b.reg;
    if (b.oddRoute === "South" && !south) south = b.reg;
  }
  return (north && south) ? { north, south } : BUS_ROTATION_ODD;
}

function busRule(key, buses) {
  const m = Number(String(key).split("-")[1]);
  if (!m) return null;
  const odd = m % 2 === 1;
  const p = busPairing(buses);
  return odd ? { North: p.north, South: p.south } : { North: p.south, South: p.north };
}

async function busFor(env, key, route, buses, rotaRow) {
  const want = String(route || "").toUpperCase().charAt(0) === "S" ? "South" : "North";
  const known = {};
  for (const b of buses) known[b.reg.toUpperCase()] = b;
  /* A replacement bus put on the run (w2.79.0) is the route's bus that day. */
  const swap = env && env.DB && key ? await busSwapOn(env, key, want) : null;
  if (swap) return { reg: swap.reg, from: swap.hired ? "hired" : "replacement", seats: swap.seats };

  const over = String((rotaRow && (want === "South" ? rotaRow.south_bus : rotaRow.north_bus)) || "").trim();
  if (over) {
    const hit = known[over.toUpperCase()];
    /* A registration nobody recognises is not an answer. Better to fall back
       to the rotation than to price a bus that does not exist. */
    if (hit) return { reg: hit.reg, from: "rota", seats: hit.seats };
  }
  const pair = busRule(key, buses);
  if (!pair) return { reg: "", from: "", seats: 0 };
  const hit = known[String(pair[want] || "").toUpperCase()];
  return hit ? { reg: hit.reg, from: "rotation", seats: hit.seats }
             : { reg: "", from: "", seats: 0 };
}

/* ==========================================================================
   BOOKINGS
   ========================================================================== */

function nextCutoffMs() {
  const sunday = sundayKeyOf(new Date());
  let key = sunday;
  if (BOOKING_CUTOFF_DAY !== 0) key = shiftDays(sunday, -(7 - BOOKING_CUTOFF_DAY));
  const c = londonMoment(key, p2(BOOKING_CUTOFF_HOUR) + ":" + p2(BOOKING_CUTOFF_MIN));
  if (c && c.getTime() > Date.now()) return c.getTime();
  /* Sunday after the close (06:00 from w2.128.0): next week's. */
  const n = londonMoment(keyAddWeeks(key, 1), p2(BOOKING_CUTOFF_HOUR) + ":" + p2(BOOKING_CUTOFF_MIN));
  return n ? n.getTime() : 0;
}

function shiftDays(key, n) {
  const [y, m, d] = key.split("-").map(Number);
  const x = new Date(Date.UTC(y, m - 1, d + n));
  return x.getUTCFullYear() + "-" + p2(x.getUTCMonth() + 1) + "-" + p2(x.getUTCDate());
}

function bookingsClosed(key) {
  const sp = specialFor(key);
  if (sp) {
    const at = specialCloseAt(sp);
    return at ? Date.now() > at.getTime() : false;
  }
  let cutKey = key;
  if (BOOKING_CUTOFF_DAY !== 0) cutKey = shiftDays(key, -(7 - BOOKING_CUTOFF_DAY));
  const cutoff = londonMoment(cutKey, p2(BOOKING_CUTOFF_HOUR) + ":" + p2(BOOKING_CUTOFF_MIN));
  return cutoff ? Date.now() > cutoff.getTime() : false;
}

/* The Sunday a passenger's seat, or a message to passengers, is about
   (w2.128.0). With bookings closing at 06:00, the run Sunday's morning is
   still today's from the close until the run is over (the backstop, or
   every route ended), not next week's. Otherwise the Sunday bookings are
   open for. */
function seatSunday() {
  const now = runSunday();
  if (!bookingsClosed(now)) return now;
  if (londonKey(new Date()) === now) {
    const backstop = londonMoment(now, p2(RUN_BACKSTOP_HOUR) + ":" + p2(RUN_BACKSTOP_MIN));
    if (backstop && Date.now() < backstop.getTime()) return now;
  }
  return keyAddWeeks(now, 1);
}

function cutoffClock() {
  return p2(BOOKING_CUTOFF_HOUR) + ":" + p2(BOOKING_CUTOFF_MIN);
}

function cutoffWords() {
  const day = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][BOOKING_CUTOFF_DAY];
  return day + " " + cutoffClock();
}
/* An event's own closing time (w2.220.0, Asim, 31 Dec 2026): the Crossover
   read "Bookings close Sunday 06:00." in the Driver App. A Sunday keeps
   cutoffWords(). */
function cutoffWordsFor(key) {
  /* Before its bookings open too (w2.221.0, audit PRs 326-327): an event
     listed on the Driver App's Stops ahead of opening read "Sunday 06:00". */
  const sp = specialFor(key) || specialList().find((x) => x && x.key === key) || null;
  if (!sp) return cutoffWords();
  return ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][keyParts(sp.closeDate || key).dow] + " " + sp.close;
}

/* The Sunday being DRIVEN. Today if today is Sunday, otherwise the next one.
   Not the same as the one the booking page is offering — see busCurrentSunday. */
const runSunday = () => sundayKeyOf(new Date());
/* THE RUN DAY (w2.170.0, Asim, 27 Dec 2026: the Crossover runs live, like a
   Sunday). From 12:00 on a special event's own day until 00:00 (w2.171.0) the next
   morning, the run the apps follow is that service's, not the coming
   Sunday's. Only the run reads this: bookings, the rota and every Sunday
   window still read runSunday(), so a Sunday is never touched by it. */
function specialRunning(t) {
  const at = t || new Date().getTime();
  return specialList().find((s) => s && s.key && at >= (Number(s.openAt) || 0) &&
    at >= specialStart(s).getTime() && !specialOver(s, at) && !isJourney(s)) || null;
}
const runDay = () => { const s = specialRunning(); return s ? s.key : runSunday(); };
/* Today is a run day: a Sunday, or a special event's night. */
function serviceDay(t) {
  const at = t || new Date().getTime();
  return londonParts(new Date(at)).dow === 0 || !!specialRunning(at);
}

async function liveBookings(env, key) {
  const { results } = await env.DB.prepare(
    "SELECT id, sunday, route, stop_id, stop, seats, device, pid, phone, status " +
    "FROM bookings WHERE sunday = ?").bind(key).all();
  return (results || []).filter((b) => String(b.status || "").toLowerCase() !== "cancelled").map((b) => ({
    row: b.id, sunday: b.sunday, stopId: b.stop_id, seats: Number(b.seats) || 0,
    device: b.device || "", pid: b.pid || "", phone: b.phone || "", status: b.status,
    /* What the stop was called when this seat was taken. The number is the
       booking; this is only ever compared, to notice the place behind a
       number changing after somebody booked it (sameStopName). */
    stop: b.stop || "", route: b.route || ""
  }));
}

/* THE TIME THE PASSENGER WAS GIVEN, from w2.32.0.

   A booking keeps its stop's timetable time as it stood when the seat was
   taken, in sched. Early or late at a booked stop is measured from that, not
   from whatever the Bus Stops tab says by the time the bus gets there. Added
   to a live database on first use, like every column since v1.70.0. */
let bookSchedReady = false;
async function ensureBookSched(env) {
  if (bookSchedReady) return true;
  try {
    await env.DB.prepare("ALTER TABLE bookings ADD COLUMN sched TEXT NOT NULL DEFAULT ''").run();
  } catch (e) { /* already there */ }
  try {
    await env.DB.prepare("SELECT sched FROM bookings LIMIT 1").all();
    bookSchedReady = true;
  } catch (e) { bookSchedReady = false; }
  return bookSchedReady;
}

/* Stamps a booking with its stop's time. force for a new seat or a change of
   stop; otherwise only a row that has none yet, so changing the number of
   seats keeps the time first given. synced=0 so the sheet gets it even when a
   drain took the row between the write and this. */
async function stampBooked(env, id, hhmm, force) {
  if (!id || !hhmm) return;
  try {
    if (!(await ensureBookSched(env))) return;
    await env.DB.prepare("UPDATE bookings SET sched=?, synced=0 WHERE id=?" +
      (force ? "" : " AND sched=''")).bind(hhmm, Number(id)).run();
  } catch (e) { /* the timetable time still applies */ }
}

/* stopId to the booked time for one Sunday and route, from the first live
   booking there that has one. Empty when nothing is booked or the column is
   not there yet, and the timetable applies. */
async function bookedTimes(env, key, route) {
  const out = {};
  try {
    if (!(await ensureBookSched(env))) return out;
    const q = await env.DB.prepare(
      "SELECT stop_id, sched, status FROM bookings WHERE sunday=? AND route=? AND sched<>'' ORDER BY id")
      .bind(key, route).all();
    for (const b of (q.results || [])) {
      const st = String(b.status || "").toLowerCase();
      if (st === "cancelled") continue;
      if (!out[b.stop_id]) out[b.stop_id] = String(b.sched);
    }
  } catch (e) {}
  return out;
}

function bookingCounts(rows) {
  const out = {};
  for (const b of rows) out[b.stopId] = (out[b.stopId] || 0) + b.seats;
  return out;
}

async function seatsFor(env, key, route, stops, buses, rotaRow, rows) {
  const want = String(route || "").toUpperCase().charAt(0) === "S" ? "South" : "North";
  const bus = await busFor(env, key, want, buses, rotaRow);
  const byStop = {};
  for (const s of stops) byStop[s.id] = s;
  let booked = 0;
  for (const b of rows) {
    const s = byStop[b.stopId];
    /* Both trips of a split route (w2.109.0). */
    if (!s || baseRoute(s.route) !== want) continue;
    booked += b.seats;
  }
  const seats = bus.seats || 0;
  return {
    route: want, reg: bus.reg, from: bus.from, seats, booked,
    /* Negative when more are booked than the bus holds. The page says "full"
       either way; the number is for the coordinator, who can still act. */
    left: seats ? seats - booked : null
  };
}

/* ==========================================================================
   THE RUN
   ========================================================================== */

async function tripState(env, key, routeIn, which) {
  /* A SPLIT ROUTE (w2.106.0): "North~1" is Trip 1's run and "North~2" Trip
     2's. "North" is the route's run: Trip 1, then Trip 2, and between the two
     none (Trip 1 has ended, Trip 2 is still to start). which "latest" is the
     run that began last, as before the split existed. */
  const route = baseRoute(routeIn), leg = routeLeg(routeIn);
  const { results } = await env.DB.prepare(
    "SELECT * FROM trip_events WHERE sunday = ? AND route = ? ORDER BY happened").bind(key, route).all();

  /* ONE RUN AT A TIME, AND IT IS THE LATEST ONE.

     This used to fold every row for the route into one state, which is right
     for as long as a route only ever holds one run in a day, and that is
     nearly always true: two buses, one per route, one driver.

     Nearly. A second run can reach the record the slow way. A driver starts
     offline, his phone finds a mast an hour later, and his whole morning
     arrives after somebody else's run has already been filed and ended. The
     folded state then took the LATEST start and the LATEST end from two
     different runs, so a run that was still going read as finished, and its
     served list carried the other man's stops. The record was right the whole
     time; every screen reading it was wrong.

     So: the rows are filtered once, the run is chosen, and the state is built
     from that run's rows alone. With one run in the day, which is the ordinary
     Sunday, this is identical to what it replaced. */
  const live = [];
  for (const r of results || []) {
    const st = String(r.status || "").toLowerCase();
    if (st === "undone") continue;
    if (!(Number(r.happened) || 0)) continue;
    live.push(r);
  }

  /* The run that began last. Rows arrive ordered by the DRIVER'S clock, so
     this is the run that started most recently on the road rather than the
     one whose rows reached the server last.

     No start row at all means a phone whose taps arrived before its start
     did. Falling back to the last row's run keeps that morning on screen
     instead of blanking it while the start catches up. */
  let want = "";
  for (const r of live) {
    if (String(r.event || "").toLowerCase() === "start" && r.trip) want = String(r.trip);
  }
  if (!want && live.length) want = String(live[live.length - 1].trip || "");

  let none = false, legNow = 0;
  if (leg || which !== "latest") {
    let split = null;
    try { split = await splitActive(env, key, route); } catch (e) {}
    if (split) {
      const runs = splitRuns(live);
      if (leg === 1) { want = runs.t1; none = !runs.t1; legNow = 1; }
      else if (leg === 2) { want = runs.t2; none = !runs.t2; legNow = 2; }
      else if (runs.t1Ended && !runs.t2) { none = true; legNow = 2; }
      else legNow = (runs.t2 && want === runs.t2) ? 2 : 1;
    }
  }

  const state = { trip: "", driver: "", reg: "", started: 0, ended: 0,
                  lastAt: 0, lastStop: "", lastStopId: "",
                  offset: null, served: {}, skipped: {}, endAuto: false, endServer: false, leg: legNow };

  for (const r of live) {
    if (none) break;
    if (want && String(r.trip || "") !== want) continue;

    const at = Number(r.happened) || 0;
    const ev = String(r.event || "").toLowerCase();

    state.trip = r.trip || state.trip;
    state.driver = r.driver || state.driver;
    state.reg = r.reg || state.reg;

    if (ev === "start") {
      state.started = at;
      state.reg0 = r.reg || state.reg0 || "";
      /* A departure row gives the run an offset before a single stop has been
         marked. Guarded on the offset actually being a number: a route with
         no Depart row writes nothing there, and nothing must not read as
         "exactly on time".

         lastStop is deliberately NOT set. It means "the last stop the bus was
         seen at", and leaving church is not that — nobody was collected. */
      if (r.off_min !== null && r.off_min !== undefined && at >= state.lastAt) {
        state.lastAt = at;
        state.offset = Number(r.off_min);
      }
      /* How early or late it left Church, kept for tripProjectable's early
         check (w2.162.0). */
      if (r.off_min !== null && r.off_min !== undefined) state.startOff = Number(r.off_min);
      continue;
    }
    /* endAuto, from w2.68.0: the driver app closed it back inside the church
       fence, so its time is when the bus came back (Asim, 17 Oct 2026). */
    if (ev === "end") {
      state.ended = at;
      state.endAuto = String(r.status || "").toLowerCase().indexOf("(auto)") !== -1;
      /* The server's own close (last stop + 30 min) is no arrival time
         (w2.149.0); the fence and a coordinator's End it are. */
      state.endServer = String(r.status || "").toLowerCase().indexOf("(server)") !== -1;
      continue;
    }

    /* SKIPPED, from w2.116.0 (Asim, 29 Nov 2026: Fountains Road phoned the
       driver to say skip us). The stop goes to the end of the run, before
       Church, and "tochurch" is the driver's Go to Church at the end. Not a
       place the bus has been, so neither moves lastStop or the offset. */
    if (SKIP_EVENTS.indexOf(ev) !== -1) {
      if (r.stop_id) {
        const k = state.skipped[r.stop_id] || (state.skipped[r.stop_id] = { at, gone: 0 });
        if (ev === "skip") k.at = at; else if (ev === "skipgo") k.cont = at; else k.gone = at;
      }
      continue;
    }
    if (r.stop_id) state.served[r.stop_id] = { at, event: ev,
      late: String(r.fix_note || "").indexOf(CHURCH_LATE_NOTE) !== -1 };

    /* The freshest stop event is what the offset comes from. Not an average:
       traffic is local, and smoothing would lag at the moment it matters. */
    if (at >= state.lastAt) {
      state.lastAt = at;
      state.lastStop = r.stop || "";
      /* THE ID AS WELL AS THE NAME, and they are not interchangeable.

         lastStop is the stop's NAME because that is what gets read out to a
         passenger: "it has just left Kirkdale". The estimate needs to find
         that stop in the ordered timetable, and two stops on two routes can
         be called the same thing — both routes end at "Church" — so it needs
         the id. Passing the name where an id was wanted fails silently: the
         lookup misses, the walk starts from the departure row, and every
         stop the bus has ALREADY passed is counted as a saving. The estimate
         comes out minutes early and nothing anywhere says why. */
      state.lastStopId = r.stop_id || "";
      state.offset = (r.off_min === null || r.off_min === undefined) ? null : Number(r.off_min);
    }
  }
  /* Handed over (w2.76.0): the run is the new driver's from then on. */
  if (state.trip) {
    const h = await handoverOf(env, state.trip);
    if (h) { state.driver = h.to; state.handed = h; }
    /* A replacement bus (w2.79.0): the run's reg from then on. reg0 stays the
       bus the run started with, which is the one its parked mileage is for. */
    const b = await busSwapOf(env, state.trip);
    if (b) { state.reg = b.reg; state.hired = b.hired; state.busSeats = b.seats; }
  }
  if (!state.reg0) state.reg0 = state.reg;
  return state;
}

/* Whether the offset may be used to project a time, and why not when it
   cannot. Every refusal ends with the page saying the last thing it actually
   knows instead of a number it has invented. */
function tripProjectable(state, set) {
  if (!state.started) return { ok: false, why: "notstarted" };
  if (state.ended) return { ok: false, why: "ended" };

  /* It set off and has not been heard from since.

     Tested on lastStop, NOT lastAt: the departure stamps lastAt with the time
     the bus pulled out, so lastAt is never empty on a run that has started
     and a test on it would never fire. What is empty is lastStop — no kerb
     has been marked — and that is the truth of a run that has just left.

     It stops being the truth after a while. Without this, a run where the
     driver never tapped anything said "on its way, left church at 10:05" at
     half past twelve with the bus back and the service half over. */
  /* NO LONGER DROPPED FOR SILENCE, from w2.69.0 (Asim, 18 Oct 2026). A leg
     that ran long, Westbrook Road to Ottley Street, left the estimate a
     minute away and the page saying "No update yet" because nothing had been
     tapped for 15 minutes. While a run is open the estimate stays; the
     server's own close (last stop plus 30 minutes, 30 quiet) ends it. */
  if (!state.lastAt) return { ok: false, why: "noevents" };
  if (state.offset === null) return { ok: false, why: "noevents" };
  /* A late bus is still a bus. The cap is a setting from w2.16.0 and off by
     default: see maxBehindMinutes in ETA_FALLBACK. */
  const behind = Number(set && set.maxBehindMinutes) || 0;
  if (behind > 0 && state.offset > behind) return { ok: false, why: "wild" };
  /* Far tighter on the early side, and deliberately. A bus can honestly be
     three quarters of an hour late. It cannot be half an hour early on a
     route timetabled to take an hour, because the road does not shrink — a
     large negative offset means a stop was marked the bus had not reached. */
  /* FROM THE ACTUAL DEPARTURE, from w2.162.0 (Asim, 27 Dec 2026). South
     left Church 12 minutes early on a quiet, dry morning, reached its first
     stop 14 minutes ahead of plan, and the right estimate was thrown away.
     A bus that left early is measured from when it left; a stop tapped
     before the bus got there is still more than 12 minutes ahead of that. */
  const leftEarly = (typeof state.startOff === "number" && state.startOff < 0) ? state.startOff : 0;
  if (state.offset - leftEarly < -TRIP_MAX_EARLY) return { ok: false, why: "wild" };
  return { ok: true };
}

/* AN EARLY BUS THAT IS BEING HEARD FROM (w2.182.0, Asim, 28 Dec 2026). He
   drove South on 27 Dec well ahead of the timetable and passengers had no
   minutes. The early limit above guards against a stop tapped before the bus
   reached it; while the driving phone's live location is answering, the
   estimate comes from where the bus really is, so it is kept however early. */
async function tripProjectableNow(env, key, route, all, state, set, booked) {
  const can = tripProjectable(state, set);
  if (can.ok || can.why !== "wild" || !(Number(state.offset) < 0)) return can;
  try {
    const bk = booked || await bookedStopIds(env, key, route);
    const m = await liveEtaMap(env, key, route, all, state, bk, set);
    if (m && Object.keys(m).length) return { ok: true, live: true };
  } catch (e) {}
  return can;
}

async function routeOver(env, key, route, stops) {
  const t = await tripState(env, key, route);
  if (t.ended) return true;
  if (!t.started) return false;            /* never left: the backstop's job */

  let last = null;
  for (const s of stops) {
    if (s.route !== route) continue;
    const m = londonMoment(key, s.time);
    if (m && (!last || m.getTime() > last)) last = m.getTime();
  }
  if (!last) return false;

  const now = Date.now();
  if (now < last + RUN_DONE_MARGIN_MIN * 60000) return false;
  const heard = t.lastAt || t.started;
  return now - heard >= RUN_DONE_QUIET_MIN * 60000;
}

/* A RUN NOBODY CLOSED, CLOSED. From w2.53.0 (Asim, 11 Oct 2026).

   The driver app has no End trip any more: on 11 October North was ended
   four minutes after Start, still in the churchyard, by the one button left
   on the screen. The app ends a run itself back inside the church fence
   (tripAutoEnd in index.html), but only while it is open with location on.
   Anything else is closed here, on the clock, by the rule that already said
   the route was over (routeOver): the last stop half an hour behind and
   nothing heard for half an hour. The coordinator app's End it is still
   there for one that should go sooner.

   Filed through handleTrip, in the driver's name, so the end row is shaped
   like every other; its Status says the server closed it. */
async function closeFinishedRuns(env) {
  const key = runDay();
  const stops = pickupsAndArrivals(await getStops(env));
  let n = 0;
  for (const route of routeNames(stops)) {
    let t = null;
    try { t = await tripState(env, key, route); } catch (e) { continue; }
    if (!t || !t.started || t.ended || !t.trip) continue;
    if (!(await routeOver(env, key, route, stops))) continue;
    const res = await handleTrip(env, {
      trip: t.trip, route: route, driver: t.driver, reg: t.reg, sunday: key,
      events: [{ event: "end", stopId: "", at: Date.now(), auto: "server" }]
    });
    let out = null;
    try { out = JSON.parse(await res.text()); } catch (e) {}
    if (out && out.ok) n++;
  }
  /* A special event's run still open at 00:00 is ended then (w2.171.0). */
  const at = Date.now();
  for (const sp of specialList()) {
    const end = sp && sp.key ? specialEnd(sp) : null;
    if (!end || at < end.getTime() || at - end.getTime() > 86400000) continue;
    for (const route of routeNames(stops)) {
      let t = null;
      try { t = await tripState(env, sp.key, route); } catch (e) { continue; }
      if (!t || !t.started || t.ended || !t.trip) continue;
      const res = await handleTrip(env, {
        trip: t.trip, route: route, driver: t.driver, reg: t.reg, sunday: sp.key,
        events: [{ event: "end", stopId: "", at: end.getTime(), auto: "server" }]
      });
      let out = null;
      try { out = JSON.parse(await res.text()); } catch (e) {}
      if (out && out.ok) n++;
    }
  }
  return n;
}

/* What a driver's phone is told once the run he drove today has ended, or
   null: none ended today, or one of his is still going. */
async function runEndedToday(env, key, driver, stops) {
  const now = new Date();
  if (!driver || key !== londonKey(now)) return null;
  let last = null, lastRoute = "";
  for (const rt of routeNames(stops)) {
    let t = null;
    try { t = await tripState(env, key, rt, "latest"); } catch (e) { continue; }
    if (!t || !t.trip || !t.started || !sameName(t.driver, driver)) continue;
    if (!t.ended) return null;
    if (!last || Number(t.ended) > Number(last.ended)) { last = t; lastRoute = rt; }
  }
  if (!last) return null;
  /* Trip 1 of a split route (w2.106.0): Trip 2 is next, so no parked line. */
  let split = null;
  try { split = await splitActive(env, key, lastRoute); } catch (e) {}
  if (split) {
    const runs = await splitPhase(env, key, lastRoute);
    if (runs.t1 === String(last.trip) && !runs.t2) {
      /* Booked stops only (w2.198.0, failure test): it listed every stop
         after the cut, where 07:00 and "Time for Trip 2" name the booked. */
      let counts = null;
      try { counts = bookingCounts(await liveBookings(env, key)); } catch (e) { counts = null; }
      const names = stopsOnRoute(await getStops(env, key, { noSplit: true }), lastRoute)
        .filter((s) => (split.t2 || []).indexOf(s.id) !== -1 && !s.depart && !s.arrival &&
                       (!counts || Number(counts[s.id]) > 0)).map((s) => s.stop);
      return { ok: true, tag: "ended", url: "./#stops", title: "Trip 1 ended",
               body: lastRoute + " Trip 1 ended at " + londonHHMM(new Date(Number(last.ended))) + ". Trip 2: " +
                     (names.join(", ") || "none") + "." };
    }
  }
  let owed = false;
  try {
    owed = (await parkedOpen(env)).some((o) => o.reg === String(last.reg0 || last.reg || "").trim().toUpperCase() &&
                                               !o.parked && sameName(o.driver, driver));
  } catch (e) {}
  return { ok: true, tag: "ended", url: "./", title: "Trip ended",
           body: lastRoute + " ended at " + londonHHMM(new Date(Number(last.ended))) + "." +
                 (owed ? " Record the bus parked mileage when you return from the afternoon run." : "") };
}

/* ARE YOU AT CHURCH, from w2.75.0 (Asim, 2 Nov 2026). On 1 Nov one driver
   went to WhatsApp after his last pickup and never came back to the app, and
   the other left his last booked stop unmarked; neither run ended at Church.

   Five minutes after the run is due at Church (the later of the Arrival time
   and the estimate), and again ten minutes after that, the driver of a run
   still open is woken, unless the driving phone is still talking: then the
   app is on screen and its own fence and ask see to it. Opening it brings up
   the ask (index.html, churchAskDue). Each once per run; skipped when more
   than ten minutes late, so a Worker that was down does not wake him later. */
const CHURCH_ASK_AFTER_MIN = [5, 15];
const CHURCH_ASK_QUIET_MS = 2 * 60000;
const CHURCH_LATE_NOTE = "Marked at Church.";
const ALERT_MARK = "🔴 ";

/* When the run is due at Church, in ms, or 0. */
async function churchDueMs(env, key, route, all, state) {
  const arr = pickupsAndArrivals(all).find((s) => s.route === route && s.arrival);
  const m = arr && arr.time ? londonMoment(key, arr.time) : null;
  if (!m) return 0;
  let due = m.getTime();
  try {
    const eta = await stopEtaMs(env, key, route, all, state, arr.id,
                                await bookedStopIds(env, key, route), await etaSettings(env));
    if (eta && eta > due) due = eta;
  } catch (e) {}
  return due;
}

/* The booked stops on the route not yet answered, in run order. */
async function churchUnanswered(env, key, route, all, state) {
  const booked = await bookedStopIds(env, key, route);
  return stopsOnRoute(all, route).filter((s) =>
    !s.arrival && !s.depart && booked.has(String(s.id)) && !state.served[s.id] &&
    !(state.skipped && state.skipped[s.id] && state.skipped[s.id].gone));
}

async function wakeChurchAsk(env) {
  const now = Date.now();
  if (!serviceDay(now)) return 0;
  const key = runDay();
  const all = await getStops(env);
  let n = 0;
  for (const route of routeNames(pickupsAndArrivals(all))) {
    let t = null;
    try { t = await tripState(env, key, route); } catch (e) { continue; }
    if (!t || !t.trip || !t.started || t.ended || !t.driver) continue;
    const due = await churchDueMs(env, key, route, all, t);
    if (!due) continue;
    let ask = -1;
    CHURCH_ASK_AFTER_MIN.forEach((mins, i) => {
      const at = due + mins * 60000;
      if (now >= at && now - at < 10 * 60000) ask = i;
    });
    if (ask < 0) continue;
    try {
      await ensureRunPhones(env);
      const row = await env.DB.prepare("SELECT seen FROM run_phones WHERE trip=?").bind(t.trip).first();
      if (row && now - Number(row.seen) < CHURCH_ASK_QUIET_MS) continue;
    } catch (e) {}
    const ok = "churchask:" + key + ":" + route + ":" + t.trip + ":" + ask;
    const once = await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
      .bind(ok, JSON.stringify({ at: now })).run();
    if (once && once.meta && typeof once.meta.changes === "number" && once.meta.changes === 0) continue;
    const r = await wakeOnce(env, ok, await driverWakeSubs(env, t.driver),
                             "church|" + key + "|" + route + "|" + t.trip + "|" + ask);
    n += r;
    await trail(env, { once: "d|church|" + key + "|" + route + "|" + t.trip + "|" + ask,
                       title: route + ": Are you at Church?",
                       body: "To " + t.driver + ": " + trailPhones(r) + ".", not: [t.driver] });
  }
  return n;
}

/* OPEN THE DRIVER APP, from w2.119.0 (Asim, 30 Nov 2026: drivers switch to
   WhatsApp mid-run and never come back, and live location stops with the
   page). A run still open whose driving phone has said nothing for two
   minutes (the board poll stops when the app is off screen or the phone is
   locked): its driver is woken, once per run. Two minutes is when the
   estimate stops using the bus's location (LIVE_FRESH_MS). No email: an
   email cannot bring the app back. Not more than half an hour after the
   phone went quiet, so a Worker that was down does not wake him later. */
const APP_HIDDEN_MS = 2 * 60000;
const APP_HIDDEN_LATE_MS = 30 * 60000;
const APP_HIDDEN_MAX = 3;

async function wakeAppHidden(env) {
  const now = Date.now();
  if (!serviceDay(now)) return 0;
  const key = runDay();
  const all = await getStops(env);
  let n = 0;
  for (const route of routeNames(pickupsAndArrivals(all))) {
    let t = null;
    try { t = await tripState(env, key, route); } catch (e) { continue; }
    if (!t || !t.trip || !t.started || t.ended || !t.driver) continue;
    let since = Number(t.started) || 0;
    try {
      await ensureRunPhones(env);
      const row = await env.DB.prepare("SELECT seen FROM run_phones WHERE trip=?").bind(t.trip).first();
      if (row && Number(row.seen) > since) since = Number(row.seen);
    } catch (e) { continue; }
    if (!since || now - since < APP_HIDDEN_MS || now - since > APP_HIDDEN_LATE_MS) continue;
    /* Each time the app goes quiet, up to APP_HIDDEN_MAX a run (w2.120.0,
       audit 30 Nov 2026): a driver who came back and then switched away
       again is told again. The spell is named by when the phone was last
       heard, so one spell is one alert. */
    const pre = "apphidden:" + key + ":" + route + ":" + t.trip + ":";
    try {
      const c = await env.DB.prepare("SELECT COUNT(*) AS n FROM settings WHERE k LIKE ?").bind(pre + "%").first();
      if (c && Number(c.n) >= APP_HIDDEN_MAX) continue;
    } catch (e) { continue; }
    const ok = pre + since;
    const once = await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
      .bind(ok, JSON.stringify({ at: now })).run();
    if (once && once.meta && typeof once.meta.changes === "number" && once.meta.changes === 0) continue;
    /* The tag carries the spell too: wake sends a phone each tag once. */
    n += await wakeOnce(env, ok, await driverWakeSubs(env, t.driver),
                        "hidden|" + key + "|" + route + "|" + t.trip + "|" + since);
  }
  return n;
}

/* What the driver's phone reads for that wake: null once the run has ended
   or is not his. */
async function appHiddenWords(env, key, route, driver) {
  if (!route || !driver) return null;
  const t = await tripState(env, key, route);
  if (!t || !t.started || t.ended || !sameName(t.driver, driver)) return null;
  return { ok: true, tag: "hidden", url: "./#stops",
           title: route + ": Open the Driver App", body: "Live location stopped." };
}

/* What the driver's phone reads for that wake, from the record: null once
   the run has ended or is not his. */
async function churchAskWords(env, key, route, driver, all) {
  if (!route || !driver) return null;
  const t = await tripState(env, key, route);
  if (!t || !t.started || t.ended || !sameName(t.driver, driver)) return null;
  const arr = pickupsAndArrivals(all).find((s) => s.route === route && s.arrival);
  const left = await churchUnanswered(env, key, route, all, t);
  return { ok: true, tag: "church", url: "./#stops",
           title: ALERT_MARK + route + ": Church" + (arr && arr.time ? " " + arr.time : ""),
           body: left.length ? "Did you pick up at " + left[0].stop + "?" : "Are you at Church?" };
}

/* HANDED TO YOU, from w2.77.0 (Asim, 2 Nov 2026): the push to the driver a
   coordinator handed a run to. Mid-run, the next stop not yet marked; after
   the run, the parked mileage line. Nothing once the run is not his. */
async function handedWords(env, key, route, driver, all) {
  if (!route || !driver) return null;
  const t = await tripState(env, key, route);
  if (!t || !t.started || !t.handed || !sameName(t.driver, driver)) return null;
  const title = route + " run handed to you";
  if (t.ended && specialList().some((x) => x && x.key === key)) {
    return { ok: true, tag: "handed", url: "./", title, body: "Record the bus parked mileage after drop-offs." };
  }
  if (t.ended) {
    return { ok: true, tag: "handed", url: "./", title,
             body: "Record the bus parked mileage when you return from the afternoon run." };
  }
  const next = pickupsAndArrivals(all)
    .filter((s) => s.route === route && !s.arrival && !s.depart && !(t.served || {})[s.id])
    .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))[0];
  const bus = t.reg && t.reg !== t.reg0 ? "Bus " + t.reg + ". " : "";
  return { ok: true, tag: "handed", url: "./#stops", title,
           body: bus + (next ? "Next stop " + next.stop + "." : "Next stop Church.") };
}

/* THE RUN HAS ENDED, told to its driver, from w2.65.0. Asim, 16 Oct 2026:
   "when trip is ended, which is now automatic, the driver can get trip
   ended notification, reminding him also in that same notification to
   record bus parked mileage when he returns from the afternoon run."

   However the run ended: back inside the church fence, closed here on the
   clock, or by a coordinator. Once a run, and only within half an hour of
   its end, so a Worker that was down at the time does not wake him in the
   evening. The words are pushWhat's, from the record. */
const RUN_ENDED_TELL_MS = 30 * 60000;
async function wakeRunEnded(env) {
  const now = new Date();
  if (!serviceDay(now.getTime())) return 0;
  const key = londonParts(now).dow === 0 ? londonKey(now) : runDay();
  const stops = pickupsAndArrivals(await getStops(env));
  let n = 0;
  for (const route of routeNames(stops)) {
    let t = null;
    try { t = await tripState(env, key, route, "latest"); } catch (e) { continue; }
    if (!t || !t.trip || !t.started || !t.ended || !t.driver) continue;
    if (now.getTime() - Number(t.ended) > RUN_ENDED_TELL_MS) continue;
    /* Each end once, by its run and its time: a second run on the route, or
       a run reopened after an early end, is told when it ends again. */
    const end = String(t.trip) + ":" + Number(t.ended);
    const ok = "endtold:" + key + ":" + route + ":" + end;
    const once = await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
      .bind(ok, JSON.stringify({ trip: t.trip, at: now.getTime() })).run();
    if (once && once.meta && typeof once.meta.changes === "number" && once.meta.changes === 0) continue;
    const r = await wakeOnce(env, ok, await driverWakeSubs(env, t.driver), "ended|" + key + "|" + route + "|" + Number(t.ended));
    n += r;
    await trail(env, { once: "d|ended|" + key + "|" + route + "|" + end, title: route + ": Trip ended",
                       body: "To " + t.driver + ": " + trailPhones(r) + ".", not: [t.driver] });
  }
  return n;
}

/* Has this Sunday's service finished, so next week may be booked?

   Before the cutoff, no. After the backstop, yes whatever anybody tapped.
   Between the two, yes only once every route WITH SOMEBODY BOOKED ON IT has
   started and ended.

   Counting only the routes that began was the fault of 16 August: North did
   its checks and never started, South ran and tapped End, and South's last
   tap rolled the page for North's passengers, some still at a kerb. */
/* THE SUNDAY IT IS ASKED ABOUT (w2.227.0, Asim, 31 Dec 2026): it read
   runDay(), which on an event's night is the event. At 22:03 on the
   Crossover the runs had reached Church, so "is this Sunday over?" was
   answered yes for 3 January, and Church Bus and the Coordinator App moved
   on to 10 January. Always the Sunday's own key now. */
async function runComplete(env, stops, rows, sundayKey) {
  const key = sundayKey || runSunday();
  if (!bookingsClosed(key)) return false;

  const backstop = londonMoment(key, p2(RUN_BACKSTOP_HOUR) + ":" + p2(RUN_BACKSTOP_MIN));
  if (backstop && Date.now() >= backstop.getTime()) return true;

  const counts = bookingCounts(rows);
  const routes = [];
  for (const s of stops) {
    if (s.arrival || s.depart) continue;
    if (!(Number(counts[s.id]) > 0)) continue;
    if (routes.indexOf(s.route) < 0) routes.push(s.route);
  }
  if (!routes.length) return true;
  for (const r of routes) if (!(await routeOver(env, key, r, stops))) return false;
  return true;
}

/* Which Sunday the booking page is offering: today's until the service is
   over, then next week's. */
async function busCurrentSunday(env, stops) {
  const sunday = sundayKeyOf(new Date());
  if (sundayOverNow()) return keyAddWeeks(sunday, 1);
  const rows = await liveBookings(env, sunday);
  return (await runComplete(env, stops, rows, sunday)) ? keyAddWeeks(sunday, 1) : sunday;
}

/* SUNDAY OVER AT 16:00 (w2.153.0, Asim, 21 Dec 2026): what used to move on
   at midnight moves on at 16:00 London on the Sunday, when the parked
   mileage reminders are over and the run reports are out. From then the
   Sunday after next can be booked too. */
const SUNDAY_OVER_AT = 16 * 60;
function sundayOverNow(now) {
  const p = londonParts(now || new Date());
  return p.dow === 0 && p.hh * 60 + p.mi >= SUNDAY_OVER_AT;
}

/* A SPECIAL EVENT (w2.163.0, Asim, 27 Dec 2026): one night that runs
   like a Sunday at another day and time, booked ahead beside the Sunday.
   The Sunday routes and stops, every time moved so the bus is at Church at
   the service's own Church time, plus any stops made for that night alone.
   Bookings close at its own date and time.

   MADE IN THE COORDINATOR APP from w2.165.0 (Asim, 27 Dec 2026): settings
   "special_services", a list of { id, name, key, church, closeDate, close,
   openAt (0 = at once), north, south, stops: [{ id, route, after, stop,
   where, time }], by, at }. Until one is saved, the Crossover below stands.
   Read once per request into SPECIALS, because the date tests that use it
   (busDateAllowed, bookingsClosed) are not async. One open at a time: the
   soonest that is open and not over. Over at 00:00 the night after (w2.171.0). */
const SPECIAL_KEY = "special_services";
const SPECIAL_DEFAULT = [
  { id: "sp1", name: "Crossover", key: "2026-12-31", church: "21:25", closeDate: "2026-12-31", close: "18:00",
    openAt: Date.UTC(2026, 11, 27), north: "", south: "", stops: [] }
];
let SPECIALS = null;
async function loadSpecials(env) {
  try {
    let v = await cacheGet(env, SPECIAL_KEY);
    /* THE CROSSOVER AT 21:25 (w2.168.0, Asim, 27 Dec 2026: the service is at
       21:30, buses at Church five minutes before, as on Sundays). A saved
       Crossover still at 21:55 is moved once; any other time stands. */
    if (Array.isArray(v) && !(await cacheGet(env, "fix_w2168_crossover"))) {
      const x = v.find((y) => y && y.id === "sp1" && y.key === "2026-12-31" && y.church === "21:55");
      if (x) { x.church = "21:25"; await cachePut(env, SPECIAL_KEY, v).run(); }
      await cachePut(env, "fix_w2168_crossover", { at: Date.now() }).run();
    }
    SPECIALS = Array.isArray(v) ? v : SPECIAL_DEFAULT;
  } catch (e) { SPECIALS = SPECIAL_DEFAULT; }
  return SPECIALS;
}
function specialList() { return SPECIALS || SPECIAL_DEFAULT; }
/* Everything ends at 00:00 (w2.171.0, Asim, 27 Dec 2026: "since we don't
   know when the drop-offs will happen and when they will end"). */
function specialEnd(s) {
  /* ITS OWN END (w2.190.0, Asim, 28 Dec 2026: a Tarry night runs 21:00 to
     01:00). "Event ends" on its page; at or before its Church time it is
     the next day. None saved: 00:00, as before. */
  const e = /^\d{2}:\d{2}$/.test(String((s && s.ends) || "")) ? String(s.ends) : "";
  if (e) {
    const next = hhmmMin(e) <= hhmmMin(s.church || "00:00");
    return londonMoment(next ? shiftDays(s.key, 1) : s.key, e);
  }
  return londonMoment(shiftDays(s.key, 1), "00:00");
}
/* When its day starts for the runs (w2.190.0): 12:00, or four hours before
   its Church time when that is earlier (a morning event). */
function specialStart(s) {
  const noon = londonMoment(s.key, "12:00");
  const m = hhmmMin(s.church);
  if (isNaN(m) || m - 240 >= 720) return noon;
  return londonMoment(s.key, minHHMM(Math.max(0, m - 240)));
}
/* "today" for a daytime event, "tonight" for one at Church from 17:00. */
function spDayWord(key) {
  const s = specialList().find((x) => x && x.key === key);
  const m = s ? hhmmMin(s.church) : NaN;
  return !isNaN(m) && m < 17 * 60 ? "today" : "tonight";
}
/* The night's stops and times (w2.172.0, audit 27 Dec 2026): the Bus Stops
   tab as it stands, with no Sunday's moves, splits or plan laid over it. */
async function nightStops(env, sp, opt) {
  if (isJourney(sp)) return journeyStops(sp);
  const list = specialTimes(await getStopsRaw(env), sp);
  /* Its own plan from booked stops (w2.209.0, Asim 29 Dec 2026: the driver
     should know when to depart Church), once bookings have closed. */
  if (opt && opt.noPlan) return list;
  try { return await applyDayPlansFor(env, sp.key, list); } catch (e) { return list; }
}
function specialOver(s, t) { const e = specialEnd(s); return !e || t >= e.getTime(); }
function specialsOpen(now) {
  const t = (now || new Date()).getTime();
  return specialList().filter((s) => s && s.key && !specialOver(s, t) && t >= (Number(s.openAt) || 0))
    .sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
}
function specialService(now) { return specialsOpen(now)[0] || null; }
function specialFor(key, now) {
  return specialsOpen(now).find((s) => s.key === key) || null;
}
function specialCloseAt(s) { return londonMoment(s.closeDate || s.key, s.close || "18:00"); }
/* BUS HOME TOO? (w2.167.0, Asim, 27 Dec 2026): each booking on a special
   service says yes or no, so the Pastorate has numbers for a bus home.
   settings "sphome|<date>" = { bookingId: true|false }. */
async function specialHomes(env, key) {
  const v = await cacheGet(env, "sphome|" + key);
  return v && typeof v === "object" ? v : {};
}
async function specialHomeSet(env, key, id, yes) {
  if (!id || typeof yes !== "boolean") return;
  const v = await specialHomes(env, key);
  v[String(id)] = yes;
  await cachePut(env, "sphome|" + key, v).run();
}
/* Minutes after midnight, or NaN. */
function hhmmMin(t) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || "").trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
}
/* Every time on each route moved by the same amount, so that route's
   Church time lands on the service's. Stops are untouched otherwise. */
function specialTimes(list, sp) {
  const want = hhmmMin(sp.church);
  if (isNaN(want)) return list;
  const shift = {};
  for (const s of list) {
    if (s.arrival && shift[s.route] === undefined && !isNaN(hhmmMin(s.time))) shift[s.route] = want - hhmmMin(s.time);
  }
  const out = list.map((s) => {
    const by = shift[s.route], m = hhmmMin(s.time);
    if (by === undefined || isNaN(m)) return s;
    const x = ((m + by) % 1440 + 1440) % 1440;
    return Object.assign({}, s, { time: p2(Math.floor(x / 60)) + ":" + p2(x % 60) });
  });
  return specialStopsIn(out, sp);
}
const minHHMM = (m) => { const x = ((Math.round(m) % 1440) + 1440) % 1440; return p2(Math.floor(x / 60)) + ":" + p2(x % 60); };
/* That night's own stops (w2.165.0, Asim: temporary pickups for the
   occasion), each after its chosen stop on its route (first after leaving
   Church when none). No time typed: halfway between the stops either side. */
function specialStopsIn(list, sp) {
  const out = list.slice();
  for (const t of (sp.stops || [])) {
    if (!t || !t.id || !t.route || !t.stop) continue;
    let at = t.after ? out.findIndex((s) => s.id === t.after && s.route === t.route && !s.arrival) : -1;
    if (at === -1) at = out.findIndex((s) => s.route === t.route && s.depart);
    if (at === -1) continue;
    const prev = out[at];
    const next = out.slice(at + 1).find((s) => s.route === t.route) || null;
    let time = t.time;
    if (!/^\d{2}:\d{2}$/.test(String(time || ""))) {
      const a = hhmmMin(prev.time), b = next ? hhmmMin(next.time) : NaN;
      time = !isNaN(a) && !isNaN(b) ? minHHMM(a + (b - a) / 2) : !isNaN(a) ? minHHMM(a + 3) : "";
    }
    out.splice(at + 1, 0, { id: t.id, route: t.route, time: time, stop: t.stop, postcode: t.postcode || "",
                            where: t.where || "", kind: "pickup", arrival: false, depart: false,
                            lat: numOrNull(t.lat), lng: numOrNull(t.lng), temp: true });
  }
  return out;
}
/* What the pages are told about it: the date, its name, when bookings close. */
function specialPublic(now) {
  const s = specialService(now);
  return s ? specialOne(s) : null;
}
/* THE BUSES ARE BACK (w2.188.0, Asim, 28 Dec 2026: "so that the next
   actual Sunday or the next actual event can go live ASAP"). As a Sunday
   does: on its own night, after bookings close, once every route with
   somebody booked has a run that has ended (Church fence, End it, or the
   server's close), Church Bus moves on to the next event; else 00:00. Church Bus only: bookings, runs
   and the coordinator's card keep their own times. */
/* NOTHING STILL TO COME (w2.227.0, Asim, 31 Dec 2026: "Church bus can
   roll over provided the two buses are back and no other trip is pending").
   At 22:03 on the Crossover the runs had reached Church and Church Bus left
   the event with the drop-off still to come. Now it moves on early only
   when every booked route's run has ended, no second trip is waiting and
   nobody booked a drop-off (a journey: nobody booked a return). Otherwise
   the event stays until its own end (Event ends, else 00:00), when
   specialsOpen lets it go. Where it goes is the coming Sunday: see
   runComplete. */
async function specialBusesBack(env, sp, now) {
  const t = now || new Date();
  if (!sp || londonKey(t) !== sp.key || !bookingsClosed(sp.key)) return false;
  const rows = await liveBookings(env, sp.key);
  const homes = await specialHomes(env, sp.key);
  /* A drop-off or return booked: a trip is still to come. */
  if (rows.some((b) => b.seats > 0 && homes[String(b.row)] === true)) return false;
  if (isJourney(sp)) { const dep = londonMoment(sp.key, sp.church); return !!(dep && t.getTime() >= dep.getTime()); }
  const night = await nightStops(env, sp);
  const counts = bookingCounts(rows);
  const routes = [];
  for (const s of night) {
    if (s.arrival || s.depart || !(Number(counts[s.id]) > 0)) continue;
    if (routeCancelled({ status: sp.status || "" }, s.route)) continue;
    const rt = baseRoute(s.route);
    if (routes.indexOf(rt) < 0) routes.push(rt);
  }
  for (const rt of routes) {
    let tr = null;
    try { tr = await tripState(env, sp.key, rt); } catch (e) { return false; }
    if (!tr || !tr.started || !tr.ended) return false;
    /* A second trip planned and not yet driven back. */
    try {
      const rec = await splitActive(env, sp.key, rt);
      if (rec) { const ph = await splitPhase(env, sp.key, rt); if (!ph.t2Ended) return false; }
    } catch (e) { return false; }
  }
  return true;
}
async function specialsForPassengers(env, now) {
  const out = [];
  for (const s of specialsOpen(now)) if (!(await specialBusesBack(env, s, now))) out.push(s);
  return out;
}
function specialOne(s) {
  return { date: s.key, name: s.name, church: s.church, close: s.close, closeDate: s.closeDate || s.key,
           closed: bookingsClosed(s.key), kind: isJourney(s) ? "journey" : "", ends: String(s.ends || ""),
           /* Both buses off (w2.204.0): the date list says so. */
           off: String(s.status || "") === "Cancelled/declined" };
}

function busDateAllowed(key) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(key || ""))) return false;
  if (specialFor(key)) return true;
  const thisSunday = sundayKeyOf(new Date());
  return key === thisSunday || key === keyAddWeeks(thisSunday, 1) ||
         (sundayOverNow() && key === keyAddWeeks(thisSunday, 2));
}

/* ==========================================================================
   PAYLOADS — shapes identical to Code.gs
   ========================================================================== */

async function busPayload(env, keyIn, ref, pid) {
  /* The specials Church Bus shows: open, and buses not yet back (w2.188.0). */
  let passengerSp = [];
  try { passengerSp = await specialsForPassengers(env); } catch (e) { passengerSp = specialsOpen(); }
  let all = await getStops(env);
  let stops = pickupsAndArrivals(all);

  let key = keyIn, rolled = false;
  if (!key) {
    const today = sundayKeyOf(new Date());
    key = await busCurrentSunday(env, stops);
    rolled = key !== today;
    /* The first date that comes (w2.165.0, Asim 27 Dec 2026): a special
       service before the Sunday is the page a phone opens on. */
    const sp = passengerSp[0] || null;
    if (sp && sp.key < key) { key = sp.key; rolled = false; }
  }
  /* That Sunday's own timetable: a stop moved for one Sunday is moved on
     that Sunday's page alone. */
  if (key !== runDay()) { all = await getStops(env, key); stops = pickupsAndArrivals(all); }
  if (!busDateAllowed(key)) {
    return { ok: false, error: "That link is out of date." };
  }

  const rows = await liveBookings(env, key);
  let mine = bookingFor(rows, pid, ref);

  /* A seat at a stop that is no longer on the timetable. It can only happen
     when a stop is withdrawn or renumbered after somebody has booked, and
     left alone it is the worst kind of quiet failure: the page says "Booked",
     no stop is ticked because none matches, the driver never sees the seat,
     and the passenger stands at a kerb no bus is coming to. */
  let stopGone = "";
  if (mine && mine.stopId) {
    if (!stops.some((s) => s.id === mine.stopId) && !(isJourney(specialFor(key)) && mine.stopId === JOURNEY_BUS3)) { stopGone = mine.stopId; mine = null; }
  }

  const buses = await getBuses(env);
  const rotaRow = await getRotaRow(env, key);
  const seats = {};
  for (const rt of routeNames(stops)) {
    seats[rt] = await seatsFor(env, key, rt, stops, buses, rotaRow, rows);
  }
  /* TRIP 2's CHURCH TIME (w2.140.0, Asim, 20 Dec 2026): Church Bus lists
     the second trip after Trip 1's Church, then Church again at this time.
     Only while Trip 2's stops sit on "North~2" (Trip 1 not ended). */
  const trip2 = {};
  for (const rt of routeNames(stops)) {
    try {
      const rec = await splitActive(env, key, rt);
      if (!rec || !rec.arr) continue;
      const phase = await splitPhase(env, key, rt);
      if (!phase.t1Ended) trip2[rt] = { arr: rec.arr };
      /* Once Trip 1 has ended, the time it came in, for its Church row
         (w2.149.0). */
      else trip2[rt] = { arr: rec.arr, t1: londonHHMM(new Date(phase.t1Ended)) };
    } catch (e) {}
  }

  const out = {
    ok: true,
    date: key,
    closed: bookingsClosed(key),
    rolled,
    cutoff: cutoffWordsFor(key),
    stops: publicStops(stops.filter((s) => !s.arrival)),
    arrivals: publicStops(stops.filter((s) => s.arrival)),
    /* Routes that are off today. The page greys their stops and refuses to
       take a seat on one, and the refusal below is what makes that binding
       rather than cosmetic. */
    off: cancelledRoutes(await getRotaRow(env, key).catch(() => null), stops),
    counts: bookingCounts(rows),
    /* Who is driving this phone's route, with a WhatsApp number, for the
       Message button. From w2.28.0; null for everybody else, which is most
       phones most of the week. See driverForPassenger. */
    driver: await driverForPassenger(env, key, stops, mine),
    phone: mine && mine.phone ? mine.phone : "",
    mine: mine ? { stopId: mine.stopId, seats: mine.seats,
                   home: specialFor(key) ? (await specialHomes(env, key))[String(mine.row)] : undefined } : null,
    homeAsk: !!specialFor(key),
    runDay: runDay(),
    stopGone,
    seats,
    trip2,
    /* A special event bookable beside the Sunday (w2.163.0): the page
       offers both in its date line. */
    special: ((x) => x ? specialOne(x) : null)(passengerSp[0]),
    specials: passengerSp.map(specialOne),
    sunday: specialFor(key) ? await busCurrentSunday(env, pickupsAndArrivals(await getStops(env))) : key,
    /* THE SUNDAYS A PASSENGER MAY BOOK (w2.193.0, Asim, 28 Dec 2026: "just
       matching up against what the coordinator can do on their behalf"):
       the coming Sunday and the one after, as busDateAllowed lets a
       coordinator, earliest first. */
    sundays: await busSundays(env),
    /* A Sunday with both buses off (w2.206.0, audit PR 310): the date list
       says "Called off", as it does an event. */
    sundaysOff: await busSundaysOff(env)
  };
  const jy = specialFor(key);
  if (isJourney(jy)) journeyPublic(out, jy, rows, mine, rotaRow);
  return out;
}
async function busSundaysOff(env) {
  const out = [];
  for (const k of await busSundays(env)) {
    try { if (String(((await getRotaRow(env, k)) || {}).status || "").trim().toLowerCase() === "cancelled/declined") out.push(k); } catch (e) {}
  }
  return out;
}
async function busSundays(env) {
  let cur = sundayKeyOf(new Date());
  try { cur = await busCurrentSunday(env, pickupsAndArrivals(await getStops(env))); } catch (e) {}
  return [cur, keyAddWeeks(cur, 1)].filter((k) => busDateAllowed(k));
}
/* A journey on Church Bus (w2.191.0): one Church to book at, the bus named
   on the booking, no route split and no Sunday bus-full words. */
function journeyPublic(out, sp, rows, mine, rotaRow) {
  const st = journeyStops(sp);
  /* CALLED OFF (w2.203.0): the page says so, as it does a route that is
     off, not only the alert. */
  const allOff = journeyOff(sp, rotaRow);
  out.stops = publicStops([Object.assign({}, st[0], { id: JOURNEY_ONE })]);
  out.arrivals = publicStops([st[1]]);
  out.counts = { [JOURNEY_ONE]: rows.reduce((n, r) => n + (Number(r.seats) || 0), 0) };
  out.off = allOff ? [st[0].route] : [];
  out.journeyOff = allOff;
  out.seats = {};
  out.trip2 = {};
  out.driver = null;
  if (out.mine && mine) {
    const rt = mine.stopId === JOURNEY_BUS3 ? "Hired" : mine.stopId === JOURNEY_PICK.South ? "South" : "North";
    out.mine.stopId = JOURNEY_ONE;
    out.mine.bus = journeyBusName(rt);
    /* Its own bus off, the journey still on: a party with no room on
       another bus stays where it was. */
    out.mine.busOff = allOff || (rt !== "Hired" && routeCancelled(rotaRow, rt));
  }
  out.journey = true;
  return out;
}

/* THE DRIVER A BOOKED PASSENGER MAY MESSAGE. From w2.28.0.

   Handed to one phone only: one with a seat on this Sunday, once bookings
   have closed, for the route that seat is on, with the route running. The
   name is the rota's for that route, cover first, as every phone sees the
   rota now, so a cover the coordinator has just typed is the man the
   passenger reaches. His number comes from the Drivers tab by way of the
   sync; no number, no button. Any fault here is no button, never a broken
   page: this is a convenience, and it must not be able to take Sunday
   morning down with it. */
async function driverForPassenger(env, key, stops, mine) {
  try {
    if (!mine || !bookingsClosed(key)) return null;
    const st = stops.find((s) => s.id === mine.stopId);
    if (!st || !st.route) return null;
    const row = await currentRota(env, key);
    if (!row || routeCancelled(row, st.route)) return null;
    const who = st.route === "South" ? (row.southCover || row.south) : (row.northCover || row.north);
    if (!who) return null;
    const book = await cacheGet(env, "driver_wa");
    if (!book || typeof book !== "object") return null;
    const flat = (x) => String(x || "").trim().toLowerCase().replace(/\s+/g, " ");
    for (const name of Object.keys(book)) {
      if (flat(name) === flat(who) && book[name]) return { name: name, wa: String(book[name]), route: st.route };
    }
    return null;
  } catch (e) {
    return null;
  }
}

async function tripPayload(env, ref, want, askedStop, pid, viewRoute) {
  const key = runDay();
  const all = await getStops(env);
  const stops = pickupsAndArrivals(all);

  const stopById = {};
  for (const s of stops) stopById[s.id] = s;

  /* A CANCELLED MORNING IS READ BEFORE THE GATE, NOT AFTER IT.

     This was the worst fault in the app and it hid for months, because it only
     appears when two things are true at once: a route is called off, AND the
     phone is looked at before bookings close (06:00 now) on the Sunday.

     wakeCancelled runs on every five minute sync, any day of the week, so
     calling a route off on the Friday pushes every booked passenger there and
     then. The words, though, are computed when the phone asks — and the gate
     below used to return "open" before anything had looked at the Rota. So the
     cancellation push arrived wearing the booking message:

         You are booked for Sunday
         Scarisbrick Dr, 10:03.

     The exact opposite of what it was sent to say. And the tag burns on that
     send: by the Sunday the sweep considers this phone told, so the correct
     message never arrives at all. The ONLY notification he ever got said his
     seat was fine, on a morning that was not running. Twelve people at a kerb
     in the rain, each holding a phone that had reassured them.

     It came right only if the route was called off AFTER 09:30 on the day.

     The gate exists to keep the live TRACKING view hidden until bookings close
     — it was never meant to hide the Rota, and a bus that is not coming is not
     tracking. So the Rota is asked first, and the gate keeps its real job.

     The later cancellation check stays where it is. It covers what this one
     cannot: a phone with no booking that has named a kerb. Two checks, and the one that matters runs first.

     THE ROTA IS ASKED FIRST, AND THE SEATS ONLY IF IT SAYS SOMETHING.

     The obvious way round costs a full read of the Sunday's bookings on every
     tap, and the path this sits on — bookings still open — is the busy one:
     it runs all week, for every passenger opening the page and every phone
     asking what a notification should say. The first version of this fix did
     exactly that, to answer a question whose answer is no in forty-nine weeks
     out of fifty.

     One indexed row first. Nothing cancelled and it stops there, which is the
     ordinary week. Something cancelled and the seats are worth reading. */
  {
    let rotaNow = null;
    try { rotaNow = await getRotaRow(env, key); } catch (e) {}
    const off = cancelledRoutes(rotaNow, stops);
    if (off.length) {
      const seats = await liveBookings(env, key);
      const seat = bookingFor(seats, String(pid || "").trim(), String(ref || "").trim());
      const at = seat && seat.stopId ? stopById[seat.stopId] : null;
      if (at && off.indexOf(baseRoute(at.route)) !== -1) {
        return { ok: true, live: false, why: "cancelled", date: key,
                 route: baseRoute(at.route), stop: at.stop, stopId: at.id, scheduled: at.time };
      }
    }
  }

  /* The gate: tracking is visible only once bookings have closed. */
  if (!bookingsClosed(key)) {
    return { ok: true, live: false, why: "open", date: key, cutoff: cutoffWordsFor(key) };
  }

  const rows = await liveBookings(env, key);

  let mine = bookingFor(rows, String(pid || "").trim(), String(ref || "").trim());
  if (mine && !mine.stopId) mine = null;

  /* No booking on this phone, but the passenger has said which kerb they are
     standing at. Everything below is a fact about the STOP — when the bus is
     due, how far off it is running, whether it has been. Three households
     booked at one kerb already get one identical answer, because the driver
     taps the stop and never the people. */
  let watching = false;
  if (!mine) {
    const wantStop = String(askedStop || "").trim();
    if (wantStop && stopById[wantStop] && !stopById[wantStop].arrival) {
      mine = { stopId: wantStop, seats: 0, device: "" };
      watching = true;
    }
  }
  /* No booking and no stop tapped: the bus on the route on screen
     (w2.123.0, Asim 6 Dec 2026). */
  if (!mine) {
    const rv = String(viewRoute || "").trim();
    if (rv && stops.some((s) => baseRoute(s.route) === rv && !s.arrival)) {
      return await routeView(env, key, all, stops, rv);
    }
    return { ok: true, live: false, why: "nobooking", date: key };
  }

  const myStop = stopById[mine.stopId] || null;
  if (!myStop) return { ok: true, live: false, why: "nobooking", date: key };

  /* THE BUS THAT IS NOT COMING.

     Said here, before a single fact about a run, because everything below
     this line describes a bus on the road and there is no bus on the road.
     A passenger who reads "not started yet" at ten past ten on a morning that
     was called off an hour earlier will stand at that kerb until somebody
     rings him. */
  {
    let rotaRow = null;
    try { rotaRow = await getRotaRow(env, key); } catch (e) {}
    if (routeCancelled(rotaRow, myStop.route)) {
      return { ok: true, live: false, why: "cancelled", date: key,
               route: baseRoute(myStop.route), stop: myStop.stop, stopId: myStop.id,
               scheduled: myStop.time };
    }
  }

  const state = await tripState(env, key, myStop.route);
  /* A split route (w2.106.0): which trip, once passengers have been told. */
  let trip = 0, shown = myStop.time;
  if (myStop.leg) {
    let rec = null;
    try { rec = await splitActive(env, key, myStop.route); } catch (e) {}
    if (rec && rec.told) trip = myStop.leg;
    else if (myStop.leg === 2) shown = myStop.homeTime || myStop.time;
  }
  const out = {
    ok: true, live: true, date: key, now: Date.now(), route: baseRoute(myStop.route),
    watching, trip,
    stop: myStop.stop, stopId: myStop.id, scheduled: shown,
    started: !!state.started, ended: !!state.ended,
    startedAtWords: state.started ? londonHHMM(new Date(state.started)) : "",
    lastStop: state.lastStop,
    lastAgo: state.lastAt ? Math.round((Date.now() - state.lastAt) / 60000) : null,
    lastAtWords: state.lastAt ? londonHHMM(new Date(state.lastAt)) : ""
  };

  /* Already collected. Said plainly and before anything else, because a
     projected time for a stop the bus has left is nonsense. */
  const servedHere = state.served[myStop.id];
  /* Skipped, then Go to Church (w2.116.0): "The bus is on its way to Church." */
  const skipHere = !servedHere && state.skipped && state.skipped[myStop.id];
  /* Skipped and the bus may come back (w2.187.0): Church Bus shows it. */
  out.skipped = !!(skipHere && !skipHere.gone);
  if (skipHere && skipHere.gone) {
    out.mine = "church";
    return out;
  }
  if (servedHere) {
    out.mine = "served";
    /* No time for a stop answered at Church (w2.75.0): that was not when. */
    out.servedAt = servedHere.late ? "" : londonHHMM(new Date(servedHere.at));
    /* "Nobody there" and "picked up" are different facts. Collapsing them
       told a family thirty seconds up the road they were on a bus they were
       not on. */
    const said = String(servedHere.event || "").toLowerCase();
    out.servedEvent = TAP_EMPTY.indexOf(said) !== -1 ? "empty" : said;
    if (out.servedEvent !== "empty") {
      try { out.church = await churchLine(env, key, all, myStop.route, state); } catch (e) {}
    }
    return out;
  }

  /* The bus has gone by without this stop being marked. The proof is a LATER
     stop being marked, and nothing else is proof: a bus merely running late
     has marked nothing beyond this stop. Deliberately after the served test,
     so a late out-of-order tap corrects this screen on the next poll. */
  const mineOrder = stops.filter((s) => s.route === myStop.route);
  const at = mineOrder.findIndex((s) => s.id === myStop.id);
  /* Not for a skipped stop: the bus comes back to it (w2.116.0). */
  if (at >= 0 && !skipHere) {
    for (let i = at + 1; i < mineOrder.length; i++) {
      const beyond = state.served[mineOrder[i].id];
      if (!beyond) continue;
      out.mine = "passed";
      out.passedStop = mineOrder[i].stop;
      out.passedAtWords = londonHHMM(new Date(beyond.at));
      return out;
    }
  }

  const set = await etaSettings(env);
  const can = await tripProjectableNow(env, key, myStop.route, all, state, set);
  if (!can.ok) { out.mine = can.why; return out; }

  const sched = londonMoment(key, myStop.time);
  if (!sched) { out.mine = "noevents"; return out; }

  /* THE ESTIMATE LEADS FROM HERE.

     The timetabled time plus the run's offset is where it starts, and then
     everything the bus is not going to stop for between its last marked kerb
     and this one comes off. See THE ESTIMATE above for why the saving is
     dwell-led rather than distance-led, and why it leans early. */
  /* From w2.72.0 from where the bus is, when the driving phone has said
     (THE ESTIMATE FROM WHERE THE BUS IS). */
  const booked = await bookedStopIds(env, key, myStop.route);
  const eta = new Date(await stopEtaMs(env, key, myStop.route, all, state, myStop.id, booked, set));
  const mins = Math.round((eta.getTime() - Date.now()) / 60000);

  /* AN ESTIMATE WHOSE TIME HAS PASSED, WITH THE STOP STILL UNMARKED.

     It used to be dropped two minutes after its time, and the page went back
     to the timetable and "No update yet" while the bus was plainly still on
     its way to that kerb. It now stays for keepMinutes, a setting, and the
     page goes on telling him to be at his stop. The quiet rule above still
     ends it if the bus stops being heard from. */
  /* From w2.69.0 it is not dropped at all: once its time has come with the
     stop still unmarked, the page says "Be at your stop" with the time it
     was due. keepMinutes is no longer read. */

  out.mine = "eta";
  /* Skipped and other booked stops still first (w2.184.0): "The bus will
     come back to (stop)" until the bus is on its way back. */
  if (skipHere && !skipHere.gone) {
    const sv = state.served || {}, sk = state.skipped || {};
    out.skipLater = stopsOnRoute(all, myStop.route).some((s) =>
      String(s.id) !== String(myStop.id) && booked.has(String(s.id)) && !sv[s.id] && !sk[s.id] &&
      !s.arrival && !s.depart && String(s.kind || "pickup") === "pickup");
  }
  out.offset = state.offset;
  try { out.ahead = await liveAhead(env, key, myStop.route, all, state, booked, set); } catch (e) {}
  out.etaWords = londonHHMM(eta);
  out.minutes = mins;
  out.imminent = mins <= TRIP_IMMINENT_MINUTES;
  return out;
}

/* THE BUS ON A ROUTE, for a phone with no booking and no stop tapped
   (w2.123.0, Asim 6 Dec 2026: he watches the runs and kept forgetting to tap
   a stop first). Facts about the run only: where it was last marked, the next
   BOOKED stop it is going to, and Church. Stops nobody booked are not "next",
   because the bus does not go to them. No seats, no driver.
     bus "notstarted"  departWords
         "running"     startedAtWords, lastStop/lastAtWords, next {stop, words}
         "church"      every booked stop done: church {state, words}
         "ended"       church {state:"at"|"done", words} */
/* EVERY STOP AHEAD CARRIES ITS LIVE TIME (w2.145.0, Asim, 20 Dec 2026:
   South left 10:10 and Church Bus showed Ottley 10:32 under Westbrook's live
   10:36). Once the bus has left, each booked stop not yet marked, and
   Church, gets the same estimate the Driver App shows. { id: "HH:MM" }. */
async function liveAhead(env, key, rt, all, state, booked, set) {
  const out = {};
  if (!state || !state.started || state.ended || !(await tripProjectableNow(env, key, rt, all, state, set, booked)).ok) return out;
  let live = null;
  try { live = await liveEtaMap(env, key, rt, all, state, booked, set); } catch (e) {}
  /* Every stop not yet marked, booked or not, then Church (Asim, 20 Dec
     2026: "everybody down the line"). As the Driver App: an empty stop is
     never later than the stop after it, since the bus passes it first. */
  const line = stopsOnRoute(all, rt).filter((s) => !s.depart && (s.arrival || !(state.served && state.served[s.id])));
  const ms = {};
  for (const s of line) {
    try {
      const m = await stopEtaMs(env, key, rt, all, state, s.id, booked, set, live);
      if (m > 0) ms[s.id] = Math.round(m / 60000) * 60000;
    } catch (e) {}
  }
  const later = {};
  for (const p of skipsPending(state, line)) later[p.id] = 1;
  let next = null;
  for (let i = line.length - 1; i >= 0; i--) {
    const id = line[i].id;
    if (!(id in ms) || later[id]) continue;
    if (next !== null && ms[id] > next && !booked.has(String(id)) && !line[i].arrival) ms[id] = next;
    next = ms[id];
  }
  for (const id of Object.keys(ms)) out[id] = londonHHMM(new Date(ms[id]));
  return out;
}

/* Stops already marked on the running trip, with the time they were
   marked (w2.147.0, Asim, 20 Dec 2026): a passed stop shows what happened,
   never its old planned time. */
async function withDoneTimes(env, out) {
  try {
    if (!out || !out.ok || out.live === false || !out.route || !out.date || !out.started) return out;
    const state = await tripState(env, out.date, out.route);
    if (!state || !state.started) return out;
    const done = {};
    for (const id of Object.keys(state.served || {})) {
      const v = state.served[id];
      if (v && v.at) done[id] = londonHHMM(new Date(v.at));
    }
    /* Trip 1's stops too, once Trip 2 is the route's run (w2.149.0). */
    try {
      const rt = baseRoute(out.route);
      if (await splitActive(env, out.date, rt)) {
        const t1 = await tripState(env, out.date, rt + "~1");
        for (const id of Object.keys((t1 && t1.served) || {})) {
          const v = t1.served[id];
          if (v && v.at && !done[id]) done[id] = londonHHMM(new Date(v.at));
        }
      }
    } catch (e) {}
    out.done = done;
  } catch (e) {}
  return out;
}

async function routeView(env, key, all, stops, rt) {
  let rotaRow = null;
  try { rotaRow = await getRotaRow(env, key); } catch (e) {}
  if (routeCancelled(rotaRow, rt)) return { ok: true, live: false, why: "off", date: key, route: rt };

  const state = await tripState(env, key, rt);
  const d = departStopFor(all, rt);
  const out = {
    ok: true, live: true, view: "route", date: key, now: Date.now(), route: rt,
    started: !!state.started, ended: !!state.ended,
    departWords: d ? d.time : "",
    startedAtWords: state.started ? londonHHMM(new Date(state.started)) : "",
    lastStop: state.lastStop || "",
    lastAtWords: state.lastStop && state.lastAt ? londonHHMM(new Date(state.lastAt)) : ""
  };
  if (!state.started) { out.bus = "notstarted"; return out; }
  if (state.ended) {
    out.bus = "ended";
    try { out.church = await churchLine(env, key, all, rt, state); } catch (e) {}
    return out;
  }

  const booked = await bookedStopIds(env, key, rt);
  const order = stops.filter((s) => baseRoute(s.route) === rt && !s.arrival &&
    (!state.leg || !s.leg || s.leg === state.leg));
  const lastIdx = order.findIndex((s) => s.id === state.lastStopId);
  const due = (s) => booked.has(String(s.id)) && !state.served[s.id] &&
    !(state.skipped && state.skipped[s.id] && state.skipped[s.id].gone);
  /* Ahead of the last marked stop first; then a skipped one the bus goes
     back to. */
  let next = order.find((s, i) => i > lastIdx && due(s)) || order.find(due) || null;

  if (!next) {
    out.bus = "church";
    try { out.church = await churchLine(env, key, all, rt, state); } catch (e) {}
    return out;
  }
  out.bus = "running";
  out.next = { stop: next.stop, id: next.id, words: "" };
  const set = await etaSettings(env);
  if ((await tripProjectableNow(env, key, rt, all, state, set, booked)).ok) {
    try {
      const eta = await stopEtaMs(env, key, rt, all, state, next.id, booked, set);
      out.next.words = londonHHMM(new Date(Math.round(eta / 60000) * 60000));
    } catch (e) {}
    try { out.ahead = await liveAhead(env, key, rt, all, state, booked, set); } catch (e) {}
  }
  return out;
}

/* THE CHURCH LINE, from w2.68.0 (Asim, 17 Oct 2026), for somebody already
   picked up. One of:
     { state: "eta",  words }  the estimate for the Arrival row, still ahead
     { state: "due",  words }  that estimate has passed, nothing recorded
     { state: "at",   words }  back inside the church fence at this time
     { state: "done" }         ended some other way: no time
   The estimate is the board's, rounded to the minute the same way, so the
   driver's pop-up and this line give one time. null when there is none. */
async function churchLine(env, key, all, route, state) {
  if (state.ended) {
    /* Arrived at Church however it ended, but by the server's own close
       (w2.149.0, audit 20 Dec 2026). */
    return !state.endServer ? { state: "at", words: londonHHMM(new Date(state.ended)) }
                            : { state: "done" };
  }
  if (!state.started || state.offset === null || state.offset === undefined) return null;
  const arr = all.find((s) => s.arrival && s.route === route && s.time) || null;
  const sched = arr ? londonMoment(key, arr.time) : null;
  if (!sched) return null;
  const set = await etaSettings(env);
  const booked = await bookedStopIds(env, key, route);
  const eta = Math.round((await stopEtaMs(env, key, route, all, state, arr.id, booked, set)) / 60000) * 60000;
  return { state: Date.now() >= eta + 60000 ? "due" : "eta", words: londonHHMM(new Date(eta)) };
}

/* `mode` as for tripState. The driver's board leaves it out; the driver's
   reminders ask for the real run, because a test run is nobody's to be
   reminded about. */
async function tripDriverPayload(env, route) {
  const key = runDay();
  const rt = String(route || "").trim() || "North";
  const all = await getStops(env);
  const state = await tripState(env, key, rt);
  const d = departStopFor(all, rt);
  return {
    ok: true, date: key, route: rt, now: Date.now(),
    closed: bookingsClosed(key), cutoff: cutoffWordsFor(key),
    trip: state.trip, driver: state.driver, reg: state.reg,
    started: state.started || 0, ended: state.ended || 0, endAuto: !!state.endAuto, endServer: !!state.endServer,
    lastAt: state.lastAt || 0, lastStop: state.lastStop,
    lastStopId: state.lastStopId || "",
    offset: state.offset, served: state.served, skipped: state.skipped || {},
    departWords: d ? d.time : "",
    handed: state.handed ? { from: state.handed.from, to: state.handed.to, at: state.handed.at } : null
  };
}

/* ONE PHONE PER RUN, from w2.59.0 (Asim, 12 Oct 2026).

   A driver signed in on two phones could drive one run from both: either
   could mark stops, Undo or end it. Now the run belongs to the phone that
   started it. Another phone signed in under his name is refused at sign-in
   and its taps are refused here, until the run's phone has said nothing for
   RUN_PHONE_QUIET_MS. Then the next phone of his to ask takes the run over
   and carries on from where it stopped.

   The phone is a random handle the driver app makes once and keeps. A phone
   on an app from before v1.114.0 sends none and is judged the old way.

   run_phones: trip  the run's id
               phone the handle of the phone that holds it
               seen  ms, when that phone was last heard from */
const RUN_PHONE_QUIET_MS = 5 * 60000;
/* A heard-from stamp is written at most this often from the board poll. */
const RUN_PHONE_SEEN_EVERY = 15000;

const phoneOf = (v) => String(v || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);

let runPhonesReady = false;
async function ensureRunPhones(env) {
  if (runPhonesReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS run_phones (" +
    "  trip  TEXT PRIMARY KEY," +
    "  phone TEXT NOT NULL," +
    "  seen  INTEGER NOT NULL)").run();
  runPhonesReady = true;
}

/* HAND OVER, from w2.76.0 (Asim, 2 Nov 2026). A coordinator hands a route's
   run to another driver from the coordinator app: mid-run, he carries on from
   the next stop under his own name; after the run, the parked mileage is his
   to key. The latest row for a trip names who holds it now. Trip Events keeps
   each tap under the name of whoever made it, and the start row's note says
   when the run changed hands. */
let handoversReady = false;
async function ensureHandovers(env) {
  if (handoversReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS handovers (" +
    "  id    INTEGER PRIMARY KEY AUTOINCREMENT," +
    "  trip  TEXT NOT NULL," +
    "  sunday TEXT NOT NULL," +
    "  route TEXT NOT NULL," +
    "  from_driver TEXT NOT NULL," +
    "  to_driver TEXT NOT NULL," +
    "  by_name TEXT NOT NULL," +
    "  at    INTEGER NOT NULL)").run();
  /* w2.79.0: the replacement bus, when the hand over carried one. */
  for (const c of ["reg TEXT NOT NULL DEFAULT ''", "seats INTEGER NOT NULL DEFAULT 0", "hired INTEGER NOT NULL DEFAULT 0"]) {
    try { await env.DB.prepare("ALTER TABLE handovers ADD COLUMN " + c).run(); } catch (e) {}
  }
  handoversReady = true;
}
/* The latest replacement bus on a run, or null. */
async function busSwapOf(env, trip) {
  if (!trip) return null;
  try {
    await ensureHandovers(env);
    const b = await env.DB.prepare(
      "SELECT reg, seats, hired FROM handovers WHERE trip=? AND reg<>'' ORDER BY at DESC, id DESC LIMIT 1")
      .bind(String(trip)).first();
    return b ? { reg: String(b.reg), seats: Number(b.seats) || 0, hired: !!Number(b.hired) } : null;
  } catch (e) { return null; }
}
/* Today's replacement bus on a route, for its seats. */
async function busSwapOn(env, key, route) {
  try {
    await ensureHandovers(env);
    const b = await env.DB.prepare(
      "SELECT reg, seats, hired FROM handovers WHERE sunday=? AND route=? AND reg<>'' ORDER BY at DESC, id DESC LIMIT 1")
      .bind(String(key), String(route)).first();
    return b ? { reg: String(b.reg), seats: Number(b.seats) || 0, hired: !!Number(b.hired) } : null;
  } catch (e) { return null; }
}
async function handoverOf(env, trip) {
  if (!trip) return null;
  try {
    await ensureHandovers(env);
    const h = await env.DB.prepare(
      "SELECT from_driver, to_driver, by_name, at FROM handovers WHERE trip=? ORDER BY at DESC, id DESC LIMIT 1")
      .bind(String(trip)).first();
    return h ? { from: String(h.from_driver), to: String(h.to_driver), by: String(h.by_name), at: Number(h.at) } : null;
  } catch (e) { return null; }
}

/* A DRIVER ASKS, from w2.77.0 (Asim, 2 Nov 2026): the driver holding a run
   asks to hand it to a driver he names; any coordinator approves (the hand
   over itself, as above) or turns it down. One ask per run stands at a time. */
let handAsksReady = false;
async function ensureHandAsks(env) {
  if (handAsksReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS handasks (" +
    "  id     TEXT PRIMARY KEY," +
    "  sunday TEXT NOT NULL," +
    "  route  TEXT NOT NULL," +
    "  trip   TEXT NOT NULL," +
    "  from_driver TEXT NOT NULL," +
    "  to_driver   TEXT NOT NULL," +
    "  made   INTEGER NOT NULL," +
    "  status TEXT NOT NULL DEFAULT 'pending'," +
    "  by_name TEXT NOT NULL DEFAULT ''," +
    "  done_at INTEGER NOT NULL DEFAULT 0)").run();
  handAsksReady = true;
}
const askOf = (r) => r ? { id: String(r.id), sunday: String(r.sunday), route: String(r.route), trip: String(r.trip),
  from: String(r.from_driver), to: String(r.to_driver), made: Number(r.made), status: String(r.status),
  by: String(r.by_name || ""), at: Number(r.done_at) || 0 } : null;
const askAnswered = () => "That hand over has already been answered.";

/* NOT ANSWERED, from w2.78.0 (Asim, 3 Nov 2026): an ask stays until a
   coordinator answers it, and the coordinators are reminded at 5, 10 and 15
   minutes. Each reminder once, by its alert id. */
const HAND_ASK_REMIND_MIN = [5, 10, 15];
async function wakeHandAsks(env) {
  const now = Date.now();
  if (londonParts(new Date(now)).dow !== 0) return 0;
  await ensureHandAsks(env);
  const q = await env.DB.prepare("SELECT * FROM handasks WHERE status='pending' AND sunday=?")
    .bind(londonKey(new Date(now))).all();
  let n = 0;
  for (const r of (q.results || [])) {
    const a = askOf(r);
    const t = await tripState(env, a.sunday, a.route);
    if (!t || t.trip !== a.trip || !sameName(t.driver, a.from)) continue;
    let due = -1;
    HAND_ASK_REMIND_MIN.forEach((m, i) => { if (now - a.made >= m * 60000) due = i; });
    if (due < 0) continue;
    await handleCoordAlert(env, { alert: { id: "handask|" + a.id + "|r" + due, kind: "handask", urgent: true,
      title: "Reminder: " + a.route + ": hand over asked",
      body: a.from + " asks to hand the " + a.route + " run to " + a.to + "." } });
    n++;
  }
  return n;
}
/* MORNING ONLY, from w2.85.0 (Asim, 8 Nov 2026): a cover the rostered driver
   asked for the morning only, approved with the driver he named. Once the run
   is over, with its parked mileage still to key, the run is handed back to
   him, as a coordinator's Hand over would, in the name of whoever approved
   it. Once per request, by its action id. */
async function wakeMorningCover(env) {
  const now = new Date();
  if (londonParts(now).dow !== 0) return 0;
  const key = londonKey(now);
  if (key !== runSunday()) return 0;
  const asks = (await coverAsks(env, key)).filter((c) => c.sunday === key && c.morning);
  if (!asks.length) return 0;
  const cur = await currentRota(env, key);
  if (!cur) return 0;
  const view = await coordRequestsView(env, { noCandidates: true });
  let n = 0;
  for (const c of asks) {
    const v = view.find((r) => r.id === c.id);
    if (!v || v.status !== "Approved") continue;
    const route = sameName(cur.north, c.driver) ? "North" : sameName(cur.south, c.driver) ? "South" : "";
    if (!route) continue;
    const t = await tripState(env, key, route);
    if (!t || !t.trip || !t.started || !t.ended || sameName(t.driver, c.driver)) continue;
    const reg = String(t.reg0 || t.reg || "").toUpperCase();
    const open = (await parkedOpen(env)).filter((o) => o.reg === reg)[0];
    if (!open || open.parked) continue;
    const by = v.decidedBy || (await deciderOf(env, c.id)) || "Morning only";
    const r = await coordAct(env, { name: by }, {
      id: ("mo-" + c.id).slice(0, 64), kind: "rota", sunday: key,
      set: { [route === "South" ? "southCover" : "northCover"]: c.driver }, handover: route });
    if (r && r.ok && !r.duplicate) n++;
  }
  return n;
}
/* Who approved a request: the coordinator app's answer, else an email link's. */
async function deciderOf(env, id) {
  const esc = String(id).replace(/[\\%_]/g, (ch) => "\\" + ch);
  try {
    const a = await env.DB.prepare(
      "SELECT by_name FROM coord_actions WHERE kind='decide' AND body LIKE ? ESCAPE '\\' ORDER BY made DESC LIMIT 1")
      .bind('%"requestId":"' + esc + '"%').first();
    if (a && a.by_name) return String(a.by_name);
  } catch (e) {}
  try {
    await ensureLinks(env);
    const l = await env.DB.prepare(
      "SELECT used_by FROM links WHERE kind='rota' AND used=1 AND subject LIKE ? ESCAPE '\\' ORDER BY used_at DESC LIMIT 1")
      .bind('%"id":"' + esc + '"%').first();
    if (l && l.used_by) return String(l.used_by);
  } catch (e) {}
  return "";
}

/* The latest ask on a run. */
async function handAskOn(env, trip) {
  await ensureHandAsks(env);
  return askOf(await env.DB.prepare(
    "SELECT * FROM handasks WHERE trip=? ORDER BY made DESC LIMIT 1").bind(String(trip)).first());
}

/* The run a driver holds today that may still be handed over: open, or over
   with its parked mileage still to key. */
async function handableRun(env, key, who, all) {
  /* Or a special event's night while it runs (w2.223.0, Asim 31 Dec 2026:
     "The app must always work the same way"), over until its parked mileage is in. */
  const night = !!(who && evHandSp(key));
  if (!who || (!night && (key !== londonKey(new Date()) || londonParts(new Date()).dow !== 0))) return null;
  for (const rt of routeNames(pickupsAndArrivals(all))) {
    const t = await tripState(env, key, rt);
    if (!t || !t.trip || !t.started || !sameName(t.driver, who)) continue;
    if (t.ended && night) {
      const o = (await parkedOpenEvents(env, Date.now())).filter((x) => x.day === key && x.reg === String(t.reg0 || t.reg || "").toUpperCase())[0];
      if (!o || o.parked) continue;
    } else if (t.ended) {
      const o = (await parkedOpen(env)).filter((x) => x.reg === String(t.reg0 || t.reg || "").toUpperCase())[0];
      if (!o || o.parked) continue;
    }
    return { route: rt, trip: t.trip, ended: t.ended || 0 };
  }
  return null;
}

async function handleHandAsk(env, body) {
  const who = String((body && body.driver) || "").trim();
  const sure = await driverSureOf(env, who, body && body.key, false);
  if (!sure) return { ok: false, error: "pin" };
  let key = runDay();
  const all = await getStops(env);
  let run = await handableRun(env, key, who, all);
  /* An event's run after its end, past midnight (w2.223.0). */
  for (const k of evHandKeys()) { if (run) break; key = k; run = await handableRun(env, k, who, all); }
  if (!run || run.route !== String((body && body.route) || "")) return { ok: false, error: "Nothing to hand over." };
  const d = await env.DB.prepare("SELECT name FROM drivers WHERE active=1 AND lower(name)=lower(?)")
    .bind(String((body && body.to) || "").trim()).first();
  if (!d) return { ok: false, error: "Pick a driver from the list." };
  const to = String(d.name);
  const spN = evHandSp(key);
  const cur = spN ? { north: spN.north || "", south: spN.south || "" } : await currentRota(env, key);
  if (!cur) return { ok: false, error: "Nothing to hand over." };
  const set = { [run.route === "South" ? "southCover" : "northCover"]: to };
  const plan = await handoverPlan(env, { name: who }, key, cur, { handover: run.route }, set);
  if (plan.error) return { ok: false, error: plan.error };
  await ensureHandAsks(env);
  /* THE SAME ASK AGAIN (w2.201.0, grid test part two): a second tap, or a
     send retried on a weak signal, is the ask already waiting. Nothing new
     is written and the coordinators are not told it twice. */
  const had = askOf(await env.DB.prepare("SELECT * FROM handasks WHERE trip=? AND status='pending' ORDER BY made DESC LIMIT 1")
    .bind(run.trip).first());
  if (had && sameName(had.from, who) && sameName(had.to, to)) return { ok: true, ask: await handAskOn(env, run.trip) };
  const id = "h" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  await env.DB.batch([
    env.DB.prepare("UPDATE handasks SET status='replaced', done_at=? WHERE trip=? AND status='pending'").bind(Date.now(), run.trip),
    env.DB.prepare("INSERT INTO handasks (id, sunday, route, trip, from_driver, to_driver, made) VALUES (?,?,?,?,?,?,?)")
      .bind(id, key, run.route, run.trip, who, to, Date.now())
  ]);
  try {
    await handleCoordAlert(env, { alert: { id: "handask|" + id, kind: "handask", urgent: true,
      title: run.route + ": hand over asked",
      body: who + " asks to hand the " + run.route + " run to " + to + "." } });
  } catch (e) {}
  return { ok: true, ask: await handAskOn(env, run.trip) };
}

/* Whether this phone may act for the run, and the run's record brought up to
   date: taken when nobody holds it, kept fresh when this phone does, taken
   over when the holder has gone quiet. Answers true or false. */
async function runPhoneTake(env, trip, phone, now, mayTake) {
  /* mayTake false (w2.82.0, audit): the board, asked without the driver's
     key, keeps the run fresh for the phone that holds it and never takes it.
     A stranger naming the driver could otherwise take the run in a dead
     spot, have his taps refused and feed the estimates. */
  const take = mayTake !== false;
  await ensureRunPhones(env);
  const row = await env.DB.prepare(
    "SELECT phone, seen FROM run_phones WHERE trip=?").bind(trip).first();
  if (!row) {
    if (!take) return false;
    await env.DB.prepare(
      "INSERT OR IGNORE INTO run_phones (trip, phone, seen) VALUES (?,?,?)").bind(trip, phone, now).run();
    const won = await env.DB.prepare("SELECT phone FROM run_phones WHERE trip=?").bind(trip).first();
    return !won || won.phone === phone;
  }
  if (row.phone === phone) {
    if (now - Number(row.seen) >= RUN_PHONE_SEEN_EVERY) {
      await env.DB.prepare("UPDATE run_phones SET seen=? WHERE trip=? AND phone=?")
        .bind(now, trip, phone).run();
    }
    return true;
  }
  if (now - Number(row.seen) < RUN_PHONE_QUIET_MS) return false;
  if (!take) return false;
  /* Taken over. Only if nobody else took it in the meantime. */
  const res = await env.DB.prepare(
    "UPDATE run_phones SET phone=?, seen=? WHERE trip=? AND phone=? AND seen=?")
    .bind(phone, now, trip, row.phone, row.seen).run();
  return !!(res && res.meta && res.meta.changes);
}

/* Whether a live real run in this driver's name is held by another phone
   that is still talking. For the sign-in. */
async function runOnOtherPhone(env, name, phone) {
  if (!phone) return false;
  const key = runDay();
  const stops = pickupsAndArrivals(await getStops(env));
  for (const rt of routeNames(stops)) {
    const s = await tripState(env, key, rt);
    if (!s.started || s.ended || !s.trip || !sameName(s.driver, name)) continue;
    await ensureRunPhones(env);
    const row = await env.DB.prepare(
      "SELECT phone, seen FROM run_phones WHERE trip=?").bind(s.trip).first();
    if (row && row.phone !== phone && Date.now() - Number(row.seen) < RUN_PHONE_QUIET_MS) return true;
  }
  return false;
}

/* Which bus every OTHER route currently has out. Runs in progress only: a
   route that has finished tells you nothing about which bus is standing free. */
async function runningRegs(env, exceptRoute, stops) {
  const key = runDay();
  const out = {};
  for (const rt of routeNames(stops)) {
    if (rt === exceptRoute) continue;
    const t = await tripState(env, key, rt);
    if (t.started && !t.ended && t.reg) out[rt] = t.reg;
  }
  return out;
}

/* An authorisation is stored beside the check rather than inside it.

   checks_today has one row per registration and it is overwritten by every
   sync, so a column on it would be wiped by the next push from Apps Script.
   The settings table is where small facts that must outlive a request already
   live, and putting it there also means no ALTER on a database the
   coordinator deploys to from a dashboard. */
const authKey = (day, reg) => "auth:" + day + ":" + String(reg || "").trim().toUpperCase();

async function authsToday(env, day) {
  const { results } = await env.DB.prepare(
    "SELECT k, v FROM settings WHERE k LIKE ?").bind("auth:" + day + ":%").all();
  const out = {};
  for (const r of results || []) {
    let v = null;
    try { v = JSON.parse(r.v); } catch (e) { continue; }
    if (v && v.reg) out[String(v.reg).trim().toUpperCase()] = v;
  }
  return out;
}

async function checksToday(env) {
  const day = londonKey(new Date());
  /* SELECT * rather than naming check_id: a database the Worker has not yet
     added that column to must still answer the board. */
  const { results } = await env.DB.prepare(
    "SELECT * FROM checks_today WHERE day = ?").bind(day).all();

  /* Fenced: a fault reading authorisations must not cost the caller the
     checks, because "I could not tell you" and "nobody has checked it" look
     the same on a phone and only one of them is true. */
  let auths = {};
  try { auths = await authsToday(env, day); } catch (e) {}

  const out = {};
  for (const r of results || []) {
    const at = Number(r.at);
    const cid = String(r.check_id || "");
    const a = auths[String(r.reg || "").trim().toUpperCase()];
    /* AN AUTHORISATION LIFTS THE CHECK IT NAMES, AND NO OTHER.

       Otherwise a second walkaround that stops the bus again would be waved
       through by this morning's earlier signature, which is the one direction
       this must never get wrong. By name where both sides have one, which no
       clock can get wrong; by time only for a record from before check ids,
       where time is all there is. */
    const names = !!(a && a.checkId && cid);
    const lifted = !!(r.state === "stopped" && a &&
      (names ? String(a.checkId) === cid : (Number(a.at) || 0) >= at));
    out[r.reg] = {
      state: lifted ? "authorised" : r.state,
      at: lifted ? Number(a.at) : at,
      driver: r.driver || "",
      /* Which walkaround this is, so a phone holding its own copy of the same
         check can tell "the same check, since changed" from "a different
         check" without comparing its clock with this one. */
      id: cid
    };
    if (lifted) out[r.reg].by = String(a.by || "");
  }
  return out;
}

/* Everything the driver's Stops and bookings screen needs, in one answer.
   Each part is fenced off: a part that fails is ABSENT, and absent is the one
   thing the phone can safely tell from a fact. An empty object would be
   indistinguishable from "nobody booked anywhere" and would wipe good
   numbers off a driver's screen. */
async function boardPayload(env, route, phone, driver, fix, ctx, keyIn, dateIn) {
  const r = String(route || "").trim() || "North";
  const out = { ok: true };
  const key = runDay();
  /* THE DAY SHOWN (w2.179.0, Asim, 28 Dec 2026): Stops and bookings shows the
     earliest day that comes, so the Driver App may ask for a special event
     before the coming Sunday. Only its counts, stops and seats; the run and
     everything about it stay on the run day. */
  const want = String(dateIn || "");
  /* BEFORE ITS BOOKINGS OPEN TOO (w2.219.0, audit PR 1-324, Asim 31 Dec
     2026: "All"). The Driver App lists every coming event and its card opens
     Stops on any date; an event whose bookings open later showed the
     Sunday's stop times. Its own times now, with nobody booked. */
  const ahead = (want && want !== key && !specialFor(want) && want >= londonKey(new Date()))
    ? specialList().find((s) => s && s.key === want && !isJourney(s) && !specialOver(s, Date.now())) || null : null;
  const view = (want && want !== key && (specialFor(want) || ahead) && want >= londonKey(new Date())) ? want : key;

  const all = ahead ? await nightStops(env, ahead) : await getStops(env, view);
  const stops = pickupsAndArrivals(all);
  /* The run's own stops, for the live parts below. */
  const runAll = view === key ? all : await getStops(env);
  const rows = await liveBookings(env, view);

  try { out.date = view; out.counts = bookingCounts(rows); }
  catch (e) { out.countsError = String(e); }

  /* The timetable as the server runs it today, a stop moved for the day
     included (w2.103.2): the Driver App polls this while its list is open
     and during a run, so a move reaches the driver within the poll. */
  try {
    out.stops = all.filter((s) => !s.depart).map((s) => ({
      route: s.route, id: s.id, time: s.time, stop: s.stop, postcode: s.postcode, where: s.where,
      arrival: !!s.arrival, depart: false, lat: s.lat, lng: s.lng }));
  } catch (e) {}

  try { out.checks = await checksToday(env); }
  catch (e) { out.checksError = String(e); }

  try { out.others = await runningRegs(env, r, stops); }
  catch (e) { out.othersError = String(e); }

  /* From w2.36.0: today's MOT runs, by registration. */
  try { out.motRuns = await motRunsToday(env, londonKey(new Date())); }
  catch (e) { out.motRunsError = String(e); }

  try {
    const buses = await getBuses(env);
    const rotaRow = await getRotaRow(env, view);
    const seats = {};
    for (const rt of routeNames(stops)) {
      seats[rt] = await seatsFor(env, view, rt, stops, buses, rotaRow, rows);
    }
    out.seats = seats;
    out.buses = buses.map((b) => ({ reg: b.reg, seats: b.seats, dates: b.dates || {} }));
  } catch (e) { out.seatsError = String(e); }
  try { if (out.buses) withBookings(out.buses, await busBookings(env)); }
  catch (e) { /* the due dates alone, as before */ }

  try { out.trip = await tripDriverPayload(env, r); }
  catch (e) { out.tripError = String(e); }

  /* Routes called off on the run day (w2.197.0, audit PR 1-302): the Driver
     App shows Cover and Start on neither, for any driver, not only the one
     whose own duty card says so. */
  try { out.off = cancelledRoutes(await getRotaRow(env, key), pickupsAndArrivals(runAll)); out.offDay = key; }
  catch (e) {}

  /* A second trip for overflow on this route today (w2.106.0). */
  try {
    const sv = await splitView(env, key, r, await getStops(env, key, { noSplit: true }));
    if (sv && sv.on) out.split = sv;
    /* Called off after the driver heard of it (w2.149.0, Asim, 20 Dec
       2026): the Driver App says so above Start trip. */
    else if (sv && sv.stopped && sv.told && !sv.t1Started) out.splitOff = true;
  } catch (e) {}

  /* ONE PHONE PER RUN (w2.59.0). A phone signed in as the run's driver says
     who it is with every poll: the run's phone is heard from, and another of
     his phones takes the run over once that one has gone quiet. here says
     whether the asking phone holds it. */
  try {
    const t = out.trip, ph = phoneOf(phone);
    if (ph && t && t.trip && t.started && !t.ended &&
        String(driver || "").trim() && sameName(t.driver, driver)) {
      const keyed = !!keyIn && (await driverSureOf(env, driver, keyIn, false)) === "key";
      t.phone = { here: await runPhoneTake(env, t.trip, ph, Date.now(), keyed) };
    }
  } catch (e) { /* the board as before */ }

  /* HIS OPEN RUN, on whichever route (w2.76.0): a run handed to him need not
     be on the route the rota puts him on, so his phone is told which. */
  try {
    const me = String(driver || "").trim();
    if (me) {
      for (const rt of routeNames(stops)) {
        const t = rt === r && out.trip ? out.trip : await tripState(env, key, rt);
        if (t && t.trip && t.started && !t.ended && sameName(t.driver, me)) { out.myRun = rt; break; }
      }
    }
  } catch (e) {}

  /* WHERE THE BUS IS, from w2.72.0: only from the phone driving the run. The route is
     asked for after the answer has gone, so the poll is never slowed; its
     estimates arrive on the next one. */
  try {
    const t = out.trip;
    const driving = t && t.trip && t.started && !t.ended && t.phone && t.phone.here;
    const hasFix = !!(fix && fix.lat !== undefined && fix.lat !== null && fix.lat !== "");
    /* Counted for the run report (w2.105.0). */
    if (hasFix && t && t.trip && t.started && !t.ended && t.phone && !t.phone.here) {
      await runLocNote(env, t.trip, "other", Date.now());
    }
    if (driving && hasFix) {
      const now = Date.now();
      await runLocNote(env, t.trip,
        (Number(fix.acc) || 0) > LIVE_MAX_ACC_M || Number(fix.age) > LIVE_FRESH_MS ? "vague" : "got", now);
      /* How long it stands at each stop, from w2.98.0. Before liveFix, so the
         fix before this one is still on record. */
      try {
        const prev = await liveGet(env, t.trip);
        await dwellFix(env, t.trip, stopsOnRoute(runAll, r), fix, prev ? Number(prev.fix_at) || 0 : 0, now);
      } catch (e) {}
      if (await liveFix(env, t.trip, fix, now)) {
        const go = (async () => {
          try {
            const set = await etaSettings(env);
            const booked = await bookedStopIds(env, key, r);
            await liveRoute(env, key, r, runAll, t, booked, set, Date.now());
            /* Be at your stop, from where the bus is (w2.182.0). */
            await wakeNear(env, key, r, runAll, t, booked, set);
          } catch (e) {}
        })();
        if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(go); else await go;
      }
    }
  } catch (e) { /* the board as before */ }

  /* THE ESTIMATE, PER STOP, FOR THE DRIVER'S OWN LIST.

     Worked out HERE and not in the page, for the same reason the push wording
     is: the driver's screen and the passenger's phone must not be able to
     give two answers about the same bus. One function, one set of settings,
     one answer, and the page's only job is to draw it.

     Fenced like every other part of this payload. A failure here costs the
     estimate and nothing else — the stop list, the counts and the checks all
     still arrive, because a driver with no estimate has the morning he had
     last week and a driver with no stop list has nothing. */
  try {
    const st = out.trip;
    if (st && st.started && !st.ended && st.offset !== null && st.offset !== undefined) {
      const set = await etaSettings(env);
      const ordered = stopsOnRoute(runAll, r);
      const counts = out.counts || {};
      const booked = new Set(Object.keys(counts).filter((id) => Number(counts[id]) > 0));
      const etas = {};
      const live = await liveEtaMap(env, key, r, runAll, st, booked, set);
      for (const stop of ordered) {
        /* From w2.44.0 the church arrival too, so a late run does not show
           11:00 under a pickup at 11:04. */
        const kind = String(stop.kind || "pickup");
        if (kind !== "pickup" && kind !== "arrival") continue;
        const sched = londonMoment(key, stop.time);
        if (!sched) continue;
        etas[stop.id] = Math.round(
          (await stopEtaMs(env, key, r, runAll, st, stop.id, booked, set, live)) / 60000) * 60000;
      }
      /* From w2.44.0: never later than the stop after it. A stop nobody
         booked was timed as if the bus pulls in there, but the stop after
         it is timed with that one skipped, so on 4 Oct 2026 North showed
         Pym Street 10:59 above Wilburn Street 10:58. The bus passes an
         empty stop before it reaches the next one. Booked stops are never
         changed by this, so the passenger's estimate stays the same. */
      let next = null;
      /* A skipped stop is driven to after the others (w2.116.0): not held
         under the stop after it in the timetable. */
      const later = {};
      for (const p of skipsPending(st, ordered)) later[p.id] = 1;
      for (let i = ordered.length - 1; i >= 0; i--) {
        const id = ordered[i].id;
        if (!(id in etas) || later[id]) continue;
        if (next !== null && etas[id] > next) etas[id] = next;
        next = etas[id];
      }
      out.etas = etas;
      out.etaAt = Date.now();
      /* Whether these came from where the bus is, for the driver app. */
      out.etaLive = !!live;
    }
  } catch (e) { out.etaError = String(e); }

  return out;
}

/* ==========================================================================
   WRITES
   ========================================================================== */

async function handleBooking(env, b) {
  spSeatsDrop(env);
  if (!b) return json({ ok: false, error: "empty booking" });

  let all = await getStops(env);
  let stops = pickupsAndArrivals(all);
  const key = String(b.date || "") || (await busCurrentSunday(env, stops));
  if (!busDateAllowed(key)) {
    return json({ ok: false, error: "That link is out of date." });
  }
  if (key !== runDay()) { all = await getStops(env, key); stops = pickupsAndArrivals(all); }

  const ref = String(b.ref || "").replace(/[^A-Za-z0-9]/g, "").substring(0, 32);
  const phone = normalisePhone(b.phone);
  const pid = phone ? await passengerId(env, phone)
                    : String(b.pid || "").replace(/[^a-f0-9]/g, "").substring(0, 24);
  if (!ref && !pid) return json({ ok: false, error: "no device handle" });

  const seats = Math.max(0, Math.min(12, Number(b.seats) || 0));
  const stopId = String(b.stopId || "").trim();

  /* ONE CONNECTION'S BOOKINGS, from w2.81.0 (audit, 4 Nov). A booking needs
     no password, so a script could fill the list with made-up numbers. One
     connection has BOOK_CALLER_HOUR writes an hour, which a church's wifi
     after the service never reaches; past that it is refused and the
     coordinators are told once a day. */
  const flood = await bookingFlood(env);
  if (flood) return json({ ok: false, error: flood });

  /* Closed, and exactly one thing is still allowed: withdrawing. A seat
     cannot be taken, moved or resized once the driver is reading the list at
     the kerb. But somebody who is no longer coming is worth hearing at any
     hour, because the alternative is a driver waiting at a stop for nobody. */
  let late = false;
  const special = specialFor(key);
  if (bookingsClosed(key) && special) {
    if (seats > 0) return json({ ok: false, error: "Bookings for " + special.name + " have closed." });
    late = true;
  } else if (bookingsClosed(key)) {
    if (seats > 0) {
      return json({ ok: false, error: "Bookings for that Sunday have closed. Reopen the page for the next one." });
    }
    const rowsNow = await liveBookings(env, key);
    if (key !== runDay() || (await runComplete(env, stops, rowsNow, key))) {
      return json({ ok: false, error: "That Sunday is over. Reopen the page for the next one." });
    }
    late = true;
  }

  let stop = stops.find((s) => s.id === stopId && !s.arrival) || null;
  /* FEWER SEATS ON A BUS THAT IS OFF (w2.206.0, audit PR 310): the same as
     the Coordinator App's Edit. The same stop, fewer seats, still goes, so
     the list is right if it is put back on; more, or another stop, are
     refused as before. */
  let ownNow = null;
  if (seats > 0 && (pid || ref)) { try { ownNow = bookingFor(await liveBookings(env, key), pid, ref); } catch (e) {} }
  const fewerAt = (id) => !!(ownNow && ownNow.stopId === id && seats < (Number(ownNow.seats) || 0));
  /* A journey (w2.191.0): one Church, the bus chosen here, first come first served. */
  if (seats > 0 && isJourney(special)) {
    let jRow = null;
    try { jRow = await getRotaRow(env, key); } catch (e) {}
    const ownStop = ownNow ? { id: ownNow.stopId, route: ownNow.route, stop: "Church", time: special.church } : null;
    if (journeyOff(special, jRow)) {
      if (!(ownStop && fewerAt(ownStop.id))) return json({ ok: false, error: journeyOffWords(special) });
      stop = ownStop;
    } else {
      const pick = await journeyPick(env, special, seats, pid, ref);
      /* Left on a bus that is off with no room elsewhere: fewer still go. */
      if (!pick && !(ownStop && fewerAt(ownStop.id))) return json({ ok: false, error: "Bus full." });
      stop = pick || ownStop;
    }
  }
  if (seats > 0 && !stop) return json({ ok: false, error: "unknown stop" });

  /* A seat on a bus that is not running.

     Only ever refused for seats > 0. Withdrawing stays open on a cancelled
     route exactly as it stays open after the cutoff, because somebody taking
     their name off a list is worth hearing at any hour and refusing it would
     be refusing the one message that costs nothing to accept. */
  if (seats > 0 && stop) {
    let rotaRow = null;
    try { rotaRow = await getRotaRow(env, key); } catch (e) {}
    if (routeCancelled(rotaRow, stop.route) && !fewerAt(stop.id)) {
      const sp = specialFor(key);
      return json({ ok: false, error: "The " + stop.route +
                    (sp ? " bus is not running for " + String(sp.name || "") + "." : " bus is not running this Sunday.") });
    }
  }

  const rows = await liveBookings(env, key);
  const existing = bookingFor(rows, pid, ref);

  /* Changing or cancelling one that already exists is allowed on the handle
     alone, so a page cached before numbers existed can still take a seat OFF
     the driver's list. Refusing that would be refusing the one message that
     is always worth hearing. */
  if (seats > 0 && !existing && !pid) {
    return json({ ok: false, needPhone: true,
                  error: "This page is out of date. Reload it and book again." });
  }

  if (!seats) {
    if (existing) {
      /* Exactly "Cancelled", never a status of its own: liveBookings drops
         that one word and counts everything else as booked, so a tidy-looking
         "Cancelled late" would leave the seat on the driver's screen — the
         precise opposite of what the passenger just asked for. The lateness
         goes in a note, which no code reads. */
      const note = late
        ? "Withdrew at " + londonHHMM(new Date()) +
          ", after bookings closed. The driver may already have been on the road."
        : "";
      await env.DB.prepare(
        "UPDATE bookings SET status='Cancelled', note=?, received=?, synced=0 WHERE id=?"
      ).bind(note, Date.now(), existing.row).run();
      /* The number's other phones are told (w2.81.0, audit): anybody who
         knows a number can take its seat off, and this is how its owner
         hears of it. */
      try { await tellSeatGone(env, existing, key, ref); } catch (e) {}
      try { await tellRunDriverGone(env, key, existing, ""); } catch (e) {}
    }
    const after = await liveBookings(env, key);
    return json({ ok: true, cancelled: true, late, mine: null, counts: bookingCounts(after) });
  }

  if (existing) {
    await env.DB.prepare(
      "UPDATE bookings SET route=?, stop_id=?, stop=?, seats=?, status='Booked', " +
      "received=?, device=COALESCE(NULLIF(?,''), device), " +
      /* A booking made before numbers existed, being changed by somebody who
         has now given one. Put the owner on the row so the next device finds
         it by the number rather than by the handle. */
      "pid=CASE WHEN pid='' THEN ? ELSE pid END, " +
      "phone=CASE WHEN pid='' THEN ? ELSE phone END, synced=0 WHERE id=?"
    ).bind(stop.route, stop.id, stop.stop, seats, Date.now(), ref, pid, phone, existing.row).run();
    await stampBooked(env, existing.row, stop.time, existing.stopId !== stop.id);
    if (special) await specialHomeSet(env, key, existing.row, b.home);
  } else {
    const res = await env.DB.prepare(
      "INSERT INTO bookings (sunday, route, stop_id, stop, seats, device, pid, phone, status, received, synced) " +
      "VALUES (?,?,?,?,?,?,?,?,'Booked',?,0)"
    ).bind(key, stop.route, stop.id, stop.stop, seats, ref, pid, phone, Date.now()).run();
    await stampBooked(env, Number(res && res.meta && res.meta.last_row_id) || 0, stop.time, true);
    if (special) await specialHomeSet(env, key, Number(res && res.meta && res.meta.last_row_id) || 0, b.home);
  }

  await subsFollow(env, ref, pid);

  if (isJourney(special)) {
    try {
      const { list } = await journeyBuses(env, special, "", "");
      if (list.length && list.every((x) => x.booked >= x.seats)) await journeyFull(env, special, list);
    } catch (e) {}
  }

  const after = await liveBookings(env, key);
  let homeNow;
  if (special) { const mineNow = bookingFor(after, pid, ref); homeNow = mineNow ? (await specialHomes(env, key))[String(mineNow.row)] : undefined; }
  if (isJourney(special)) {
    return json({ ok: true, stopId: JOURNEY_ONE, seats,
                  mine: { stopId: JOURNEY_ONE, seats, home: homeNow, bus: journeyBusName(stop.route) },
                  counts: { [JOURNEY_ONE]: after.reduce((n, r) => n + (Number(r.seats) || 0), 0) } });
  }
  return json({ ok: true, stopId: stop.id, seats,
                mine: { stopId: stop.id, seats, home: homeNow },
                counts: bookingCounts(after) });
}

const BOOK_CALLER_HOUR = 60;
async function bookingFlood(env) {
  const caller = String((env && env.CALLER) || "");
  if (!caller) return "";
  const k = "bookcall:" + caller, now = Date.now();
  const had = await cacheGet(env, k);
  let n = 0, since = now;
  if (had && now - (Number(had.at) || 0) < 3600000) { n = Number(had.n) || 0; since = Number(had.at); }
  if (n >= BOOK_CALLER_HOUR) {
    const day = londonKey(new Date());
    try {
      if (!(await cacheGet(env, "bookflood:" + day))) {
        await cachePut(env, "bookflood:" + day, { at: now }).run();
        await handleCoordAlert(env, { alert: { id: "bookflood|" + day, kind: "bookings", urgent: true,
          title: "Bookings refused",
          body: BOOK_CALLER_HOUR + " bookings in an hour from one connection." } });
      }
    } catch (e) {}
    return "Too many tries. Wait " + Math.max(1, Math.ceil((3600000 - (now - since)) / 60000)) + " minutes.";
  }
  try { await cachePut(env, k, { n: n + 1, at: since }).run(); } catch (e) {}
  return "";
}

/* "Seat cancelled" into each phone signed in with the booking's number,
   but the one that cancelled it. */
/* A SEAT GIVEN UP MID-RUN (w2.164.0, Asim, 27 Dec 2026): Westminster Road
   cancelled while North was on the road and the driver only saw it drop off
   his list. The driver on that run now gets one line, "<stop>: cancelled",
   for a stop the bus has not yet reached. A Trip 2 stop is left to the split
   sweep, which already says "Trip 2: <stop> cancelled". */
async function tellRunDriverGone(env, key, b, byName) {
  const route = baseRoute(String((b && b.route) || ""));
  const stopId = String((b && b.stopId) || "");
  if (!route || !stopId) return 0;
  const t = await tripState(env, key, route);
  if (!t || !t.started || t.ended || !t.driver) return 0;
  /* A skipped stop the bus may still go back to is told too (w2.186.0,
     Asim, 28 Dec 2026); only one answered by Go to Church is not. */
  if ((t.served && t.served[stopId]) || (t.skipped && t.skipped[stopId] && t.skipped[stopId].gone)) return 0;
  const sp = await splitDay(env, key);
  const rec = sp && sp[route];
  if (rec && rec.on !== false && (rec.t2 || []).indexOf(stopId) !== -1) return 0;
  const left = Number(bookingCounts(await liveBookings(env, key))[stopId]) || 0;
  let stop = String((b && b.stop) || "");
  try { const x = (await getStops(env, key)).find((y) => y.id === stopId); if (x && x.stop) stop = x.stop; } catch (e) {}
  if (!stop) stop = stopId;
  /* THE STOP IN THE TITLE, WHAT HAPPENED IN THE TEXT (w2.226.0, Asim, 31 Dec
     2026). On the Crossover an iPhone cut "Hannan Road by Molyneux Road (The
     Molly Cafe): cancelled" before its last word, and he read only "Nobody
     booked there now." with a passenger's car parked at the stop. A long stop
     name pushes the end of a title off the screen; the text is never cut. */
  const gone = Number(b.seats) || 0;
  const msg = left
    ? { title: stop, body: seatWord(gone) + " cancelled. " + left + " still booked." }
    : { title: stop, body: (gone > 1 ? seatWord(gone) + " cancelled" : "Seat cancelled") + ". No pickup here." };
  try {
    await tellDriversEach(env, { name: byName || "" }, [Object.assign({ name: t.driver }, msg)], "gone", true, true);
  } catch (e) { return 0; }
  return 1;
}

/* A SEAT ADDED AFTER CLOSE (w2.197.0, audit PR 1-302, Asim: "Do all"). A
   coordinator's seat after bookings close was told to the passenger and not
   to the driver, whose "You are driving tonight" (a special, at close) or
   "You are driving today" (Sunday, 07:00) had already said how many were
   booked. Now that route's driver gets one line: the run's driver while the
   bus is out, else the one named for the night or on the Sunday's rota. Not
   before his line has gone (it counts the seat), not to the coordinator who
   added it, not for a stop already done or on Trip 2 (the split sweep says
   those). */
/* WHAT CHANGED, NOT THE WHOLE BOOKING (w2.198.0, audit of PR 303, Asim:
   "Go"). A seat added for a number already booked replaces that booking:
   b.prev is it as it stood. Same stop: only the extra seats are told, and
   nothing when there are none (a retried tap included). Another stop on the
   same route: "<stop>: 2 seats, moved from <old stop>". Another route: told
   as added here; the old route's driver hears "cancelled" if he is out. */
async function tellRunDriverAdded(env, key, b, byName) {
  const route = baseRoute(String((b && b.route) || ""));
  const stopId = String((b && b.stopId) || "");
  if (!route || !stopId || !bookingsClosed(key)) return 0;
  const prev = b && b.prev && Number(b.prev.seats) > 0 ? b.prev : null;
  const prevRoute = prev ? baseRoute(String(prev.route || "")) : "";
  const sameStop = !!prev && String(prev.stopId || "") === stopId;
  const moved = !!prev && !sameStop && prevRoute === route;
  const told = sameStop ? (Number(b.seats) || 0) - (Number(prev.seats) || 0) : (Number(b.seats) || 0);
  if (told <= 0) return 0;
  const sp = specialFor(key);
  if (sp && isJourney(sp)) return 0;
  if (!sp) {
    const seven = londonMoment(key, "07:00");
    if (!seven || Date.now() < seven.getTime()) return 0;
  }
  let who = "";
  const t = await tripState(env, key, route);
  if (t && t.started && t.ended) return 0;
  if (t && t.started && t.driver) {
    if ((t.served && t.served[stopId]) || (t.skipped && t.skipped[stopId] && t.skipped[stopId].gone)) return 0;
    who = String(t.driver);
  } else {
    let row = null;
    try { row = await getRotaRow(env, key); } catch (e) {}
    if (routeCancelled(row, route)) return 0;
    who = sp ? String((route === "South" ? sp.south : sp.north) || "") : rotaDriverFor(row, route);
  }
  who = who.trim();
  if (!who || sameName(who, byName)) return 0;
  const split = await splitDay(env, key);
  const rec = split && split[route];
  if (rec && rec.on !== false && (rec.t2 || []).indexOf(stopId) !== -1) return 0;
  const counts = bookingCounts(await liveBookings(env, key));
  let stop = String((b && b.stop) || ""), total = 0;
  try {
    const all = await getStops(env, key);
    const x = all.find((y) => y.id === stopId); if (x && x.stop) stop = x.stop;
    for (const y of pickupsAndArrivals(all)) if (baseRoute(y.route) === route) total += Number(counts[y.id]) || 0;
  } catch (e) {}
  if (!stop) stop = stopId;
  let from = "";
  if (moved) {
    from = String(prev.stop || "") || String(prev.stopId || "");
    try { const all = await getStops(env, key); const x = all.find((y) => y.id === String(prev.stopId)); if (x && x.stop) from = x.stop; } catch (e) {}
  }
  /* The stop in the title, what happened in the text (w2.226.0), as "cancelled". */
  const msg = { title: stop,
                body: seatWord(told) + (moved ? " moved here from " + from : " added") + ". " +
                      route + ": " + total + " booked." };
  try {
    /* Driver App, else email, as "Bus changed" (w2.198.0, audit of PR 303). */
    await tellDriversEach(env, { name: byName || "" }, [Object.assign({ name: who }, msg)], "added", false, true);
  } catch (e) { return 0; }
  return 1;
}

/* SKIP MY STOP, FROM CHURCH BUS (w2.187.0, Asim, 28 Dec 2026: "please
   skip me"). A booked passenger who will not be at the kerb in time asks
   from the app instead of ringing a driver at the wheel. The stop goes to the
   end of the run exactly as the driver's own Skip does (the same trip event,
   so its people hear "The bus will come back" and the Driver App asks
   Continue to / Go to Church at the end); the running driver gets one line.
   Only while the run is on the road and the stop is still to come. */
async function handleSkipMe(env, body) {
  const ref = String((body && body.ref) || ""), pid = String((body && body.pid) || "");
  if (!ref && !pid) return { ok: false, error: "No booking on this phone." };
  let p = null;
  try { p = await tripPayload(env, ref, "", "", pid); } catch (e) {}
  if (!p || !p.stopId || p.watching || p.view === "route") return { ok: false, error: "No booking on this phone." };
  if (!p.started || p.ended) return { ok: false, error: "The bus is not on its way." };
  if (["served", "passed", "church"].indexOf(p.mine) !== -1) return { ok: false, error: "Too late to skip." };
  if (p.skipped) return { ok: true, already: true };
  const key = runDay(), route = baseRoute(p.route);
  const t = await tripState(env, key, route);
  if (!t || !t.trip || !t.started || t.ended) return { ok: false, error: "The bus is not on its way." };
  let out = null;
  try {
    const r = await handleTrip(env, { trip: t.trip, route, driver: t.driver || "", reg: t.reg || "", sunday: key, phone: "",
                                      events: [{ event: "skip", stopId: p.stopId, at: Date.now() }] });
    out = JSON.parse(await r.text());
  } catch (e) { out = null; }
  if (!out || out.ok !== true) return { ok: false, error: "Not sent. Try again." };
  if (t.driver) {
    try {
      await tellDriversEach(env, { name: "" }, [{ name: t.driver, title: p.stop + ": skipped",
                                                body: "Asked from Church Bus." }], "skipme", true, true);
    } catch (e) {}
  }
  return { ok: true };
}

async function tellSeatGone(env, b, key, ref, by) {
  return tellBookingPhones(env, b && b.pid, "gone-" + ((b && b.row) || ""),
                           "Seat cancelled" + (by ? " by " + by : ""),
                           shortDay(key) + ": " + String((b && b.stop) || "") + ".", ref);
}

/* One alert into each phone signed in with a booking's number, but the one
   (ref) that made the change. From w2.83.0 a coordinator's Edit and Cancel
   use it too (Asim, 8 Nov 2026): the passenger did not make that change. */
async function tellBookingPhones(env, pidIn, tag, title, body, ref) {
  const pid = String(pidIn || "");
  if (!pid) return 0;
  const subs = (await subsWhere(env, "role='passenger' AND pid=?", [pid]))
    .filter((x) => !ref || String(x.ref || "") !== ref);
  if (!subs.length) return 0;
  const msg = coordAlertOf({ id: tag + "-" + Date.now(), kind: "message", title: title, body: body });
  if (!msg) return 0;
  const keys = await vapidKeys(env);
  const m = Object.assign({}, msg, { url: "./" });
  let phones = 0;
  for (const sub of subs) {
    const box = ((await cacheGet(env, coordBoxKey(sub.endpoint))) || [])
      .filter((x) => x && Date.now() - (Number(x.at) || 0) < COORD_ALERT_MAX_AGE_MS);
    box.push(m);
    while (box.length > COORD_BOX_MAX) box.shift();
    await cachePut(env, coordBoxKey(sub.endpoint), box).run();
    if (await pushOne(env, sub, keys)) phones++;
  }
  /* On the coordinators' Alerts list, from w2.84.0 (Asim, 8 Nov 2026). */
  try { await sentNote(env, { g: "book|" + msg.id, title: title + ": " + body, phones: phones }); } catch (e) {}
  return phones;
}

/* The passenger gives their number once, on whichever device is in their
   hand, and this answers with everything the booking page loads plus the
   fingerprint to use from then on. Deliberately the SAME SHAPE as ?bus=1, so
   identifying on a second device and loading the page for the first time run
   through exactly one piece of code on the page. */
async function handleIdentify(env, body) {
  const phone = normalisePhone(body && body.phone);
  if (!phone) return json({ ok: false, error: "Eleven digits, starting with 0." });

  const ref = String((body && body.ref) || "").replace(/[^A-Za-z0-9]/g, "").substring(0, 32);

  /* Somebody sitting there trying numbers to see whose booking they can find.
     Not a wall — a handle is whatever the asker says it is — and not
     pretending to be one. Enough to make the idle version tedious, and
     nowhere near tight enough to trouble a family sharing one phone. */
  if (ref) {
    const k = "idtry_" + ref;
    const row = await env.DB.prepare("SELECT v FROM settings WHERE k=?").bind(k).first();
    let tries = 0, since = Date.now();
    if (row) { try { const s = JSON.parse(row.v); tries = s.n || 0; since = s.t || Date.now(); } catch {} }
    if (Date.now() - since > IDENTIFY_WINDOW_MINUTES * 60000) { tries = 0; since = Date.now(); }
    if (tries >= IDENTIFY_MAX_TRIES) {
      return json({ ok: false, error: "Too many tries. Wait " + IDENTIFY_WINDOW_MINUTES + " minutes." });
    }
    await env.DB.prepare("INSERT INTO settings (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
      .bind(k, JSON.stringify({ n: tries + 1, t: since })).run();
  }

  /* And per connection, from w2.81.0 (audit, 4 Nov): the handle above is
     whatever the asker says, so one connection trying number after number
     only had to change it. Wider than the handle's, for a church's wifi. */
  const caller = String((env && env.CALLER) || "");
  if (caller) {
    const k = "idcall:" + caller, now = Date.now();
    const had = await cacheGet(env, k);
    let n = 0, since = now;
    if (had && now - (Number(had.at) || 0) < IDENTIFY_WINDOW_MINUTES * 60000) { n = Number(had.n) || 0; since = Number(had.at); }
    if (n >= IDENTIFY_CALLER_MAX) {
      return json({ ok: false, error: "Too many tries. Wait " + IDENTIFY_WINDOW_MINUTES + " minutes." });
    }
    try { await cachePut(env, k, { n: n + 1, at: since }).run(); } catch (e) {}
  }

  const pid = await passengerId(env, phone);
  const all = await getStops(env);
  const stops = pickupsAndArrivals(all);
  const want = String((body && body.date) || "");
  const key = want && busDateAllowed(want) ? want : await busCurrentSunday(env, stops);

  /* Adopting a booking made before this person had given a number. */
  const rows = await liveBookings(env, key);
  const owned = rows.find((b) => b.pid && b.pid === pid);
  const orphan = rows.find((b) => !b.pid && ref && b.device === ref);
  if (!owned && orphan) {
    await env.DB.prepare("UPDATE bookings SET pid=?, phone=?, synced=0 WHERE id=?")
      .bind(pid, phone, orphan.row).run();
  }

  await subsFollow(env, ref, pid);

  const out = await busPayload(env, key, ref, pid);
  out.pid = pid;
  out.phone = phone;
  return json(out);
}

/* ALERTS FOLLOW THE NUMBER.

   A phone's alerts are matched to a booking by its device handle or by the
   fingerprint of the number it holds. The fingerprint was written once, when
   Turn on was tapped, and never again. So a phone that turned alerts on
   before it had given a number, or that has since been told a different one,
   heard nothing about a booking made for that number on any other phone.

   Now, whenever a phone gives a number or books with one, every alert
   subscription on that handset is moved to that number. Book on the laptop,
   and the phone in your pocket that has the same number is told when the bus
   is coming. */
async function subsFollow(env, ref, pid) {
  if (!ref || !pid) return;
  try {
    await env.DB.prepare(
      "UPDATE push_subs SET pid=? WHERE role<>'driver' AND ref=? AND pid<>?").bind(pid, ref, pid).run();
  } catch (e) { /* the booking or the answer is what matters here */ }
}

/* Taps arriving from a driver's phone, one or many. Many, because a phone in
   a blackspot queues them and sends the lot on reconnect. Each carries the
   time it was MADE and that is what goes in happened; the server writes
   logged itself and never touches happened, or every time downstream of a
   blackspot drifts by however long the phone was out of touch.

   No lock. The unique index on (trip, event, stop_id) is what makes a retry
   free, and SQLite gives us that for nothing — which is the whole reason the
   ten-second script lock that every other driver used to queue behind is
   gone rather than reimplemented. */
async function handleTrip(env, payload) {
  if (!payload) return json({ ok: false, error: "no trip data" });

  const key = anyToKey(payload.sunday) || runDay();
  /* Never a "~" route (w2.139.0, Asim, 20 Dec 2026): the Driver App showed
     "North~2" as a tab with Start trip on it, which would have opened a run
     no alert or Trip 1/Trip 2 test ever reads. A run is always the route's. */
  const route = baseRoute(String(payload.route || "").trim()) || "North";
  const trip = String(payload.trip || "").trim();
  const who = String(payload.driver || "").trim();
  if (!trip) return json({ ok: false, error: "no trip id" });

  const events = (payload.events || []).slice()
    .sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
  if (!events.length) return json({ ok: true, written: 0 });

  let reg = String(payload.reg || "").trim();
  if (!reg) for (const ev of events) {
    if (!reg && String(ev.event || "").toLowerCase() === "start") reg = String(ev.reg || "").trim();
  }
  if (!reg) {
    const had = await env.DB.prepare(
      "SELECT reg FROM trip_events WHERE trip=? AND reg<>'' LIMIT 1").bind(trip).first();
    if (had) reg = had.reg;
  }

  const all = await getStops(env, key);
  const stops = pickupsAndArrivals(all);
  const byId = {}; for (const s of stops) byId[s.id] = s;
  const depart = departStopFor(all, route);

  const buses = await getBuses(env);
  const rotaRow = await getRotaRow(env, key);

  /* TWO BUSES ON ONE ROUTE AT ONCE IS NOT A THING THAT HAPPENS.

     The second hard refusal in the system, and the only one that lives on
     the server. The app refuses it too, instantly, off the board it already
     holds — but the board is a cached answer a few seconds old, and two
     drivers pressing Start within that window would both be told yes. One
     route would then have two open runs, two sets of stop taps, and a
     passenger page flicking between them.

     Judged on the trip id, not the name: a driver whose phone retries its own
     start must never be refused his own run. */
  const startsHere = events.some(
    (e) => String(e.event || "").trim().toLowerCase() === "start");
  /* A JOURNEY HAS NO RUN (w2.192.0, Asim, 28 Dec 2026): it is a Bus used
     event; its bookings are a list. */
  if (startsHere && isJourney(specialList().find((x) => x && x.key === key) || null)) {
    return json({ ok: false, error: "A journey has no run." });
  }
  /* NOT ON A ROUTE CALLED OFF (w2.196.0, audit PR 1-301, Asim: yes). Its
     passengers were told "No bus", and a start there told them again. A
     route with a run started cannot be called off, so only a start is refused. */
  if (startsHere && routeCancelled(rotaRow, route)) {
    let open = null;
    try { open = await tripState(env, key, route); } catch (e) {}
    if (!(open && open.started && open.trip === trip)) {
      return json({ ok: false, error: "called off", route: route });
    }
  }
  if (startsHere) {
    let open = null;
    try { open = await tripState(env, key, route); } catch (e) {}
    if (open && open.started && !open.ended && open.trip && open.trip !== trip) {
      return json({ ok: false, error: "route busy", busy: {
        driver: String(open.driver || ""), reg: String(open.reg || ""),
        route: route
      } });
    }
  }

  /* A run started on a bus its papers have stopped. The app refuses it; a
     phone with an old copy of the dates may not, and refusing the start here
     would hold every tap behind it. So the run is taken and the coordinators
     are told at once. From w2.36.0. */
  if (startsHere && reg) {
    try {
      const bus = buses.find((b) => String(b.reg).toUpperCase() === reg.toUpperCase());
      const ps = bus && papersStop(bus.dates, londonKey(new Date()));
      if (ps) {
        await handleCoordAlert(env, { alert: {
          id: "papersrun|" + trip, kind: "stopped", urgent: true, reg: bus.reg,
          title: "BUS STOPPED: " + bus.reg + " went out",
          body: ps.label + " expired " + rnUk(ps.date) + ". " + (who || "A driver") + " started the " + route + " run." } });
      }
    } catch (e) {}
  }

  /* HANDED OVER (w2.76.0): only the driver it was handed to acts for it. */
  const handed = await handoverOf(env, trip);
  if (handed && who && !sameName(handed.to, who)) {
    return json({ ok: false, error: "handed over", run: { driver: handed.to, route: route } });
  }

  /* ONE PHONE PER RUN (w2.59.0). Taps from a phone other than the one that
     holds the run are refused while that phone is still talking. */
  const phone = phoneOf(payload.phone);
  if (phone) {
    if (!(await runPhoneTake(env, trip, phone, Date.now()))) {
      return json({ ok: false, error: "other phone", run: { driver: who, route: route } });
    }
    if (startsHere) {
      try {
        await env.DB.prepare("DELETE FROM run_phones WHERE seen < ?")
          .bind(Date.now() - 7 * 86400000).run();
      } catch (e) {}
    }
  }

  /* WHOSE RUN IS THIS TO END?

     On 20 September a driver's run was ended from another driver's phone.
     The phone was not misbehaving: it had ADOPTED the run off the board,
     because at that point a phone with no run of its own took whatever the
     board reported as its own — and once it held the run, every test that
     asked "is this yours" answered yes. The app half of that is fixed in
     index.html. This is the other half, and it is the half that matters,
     because the app can be wrong about who is holding it and the record
     cannot.

     A run is ended by the man who started it. Nobody else, not even a
     coordinator, reaches this path: his way in is the endrun action below,
     which asks for his PIN and signs the row with his name. Refusing here and
     nowhere else would leave the record's only protection in a page that can
     be a version behind.

     Judged on the START ROW for this trip id, not on the route's state: two
     runs can reach one route the slow way, and the question is about THIS
     run. A batch that carries its own start is its own owner, which is what
     keeps a wholly offline morning — start and end arriving together — from
     being refused on arrival. */
  const endsHere = events.some(
    (e) => String(e.event || "").trim().toLowerCase() === "end");
  let endIgnored = 0;

  if (endsHere) {
    await ensureTripCols(env);

    const startRow = await env.DB.prepare(
      "SELECT driver FROM trip_events WHERE trip=? AND event='start' AND status<>'Undone' LIMIT 1"
    ).bind(trip).first();

    const ownStart = events.some(
      (e) => String(e.event || "").trim().toLowerCase() === "start");
    const owner = String((handed && handed.to) || (startRow && startRow.driver) || (ownStart ? who : "")).trim();

    if (owner && who && !sameName(owner, who)) {
      return json({ ok: false, error: "not your run", run: { driver: owner, route: route } });
    }

    /* A SECOND END IS IGNORED, NOT WRITTEN TWICE.

       The unique index already stops a second row appearing, and the upsert
       below only revives a row somebody took back, so this changes no data.
       What it changes is the ANSWER: a phone retrying an end it already sent
       is told the run is closed rather than told it wrote something, and the
       arrival time on the record stays the one the driver actually tapped
       instead of creeping forward with every retry. */
    const already = await env.DB.prepare(
      "SELECT id FROM trip_events WHERE trip=? AND event='end' AND status<>'Undone' LIMIT 1"
    ).bind(trip).first();
    if (already) {
      const before = events.length;
      for (let i = events.length - 1; i >= 0; i--) {
        if (String(events[i].event || "").trim().toLowerCase() === "end") events.splice(i, 1);
      }
      endIgnored = before - events.length;
      if (!events.length) return json({ ok: true, written: 0, endIgnored, ended: true });
    }
  }

  /* Who the rota says is on this route, cover first. Used only to mark a run
     as cover on the record, never to refuse one: a man standing at the bus
     with the keys is driving it whatever the spreadsheet says, and the useful
     thing is that Monday can see the column was never filled. */
  const rotaWho = String(
    (route === "South" ? (rotaRow && (rotaRow.south_cover || rotaRow.south))
                       : (rotaRow && (rotaRow.north_cover || rotaRow.north))) || ""
  ).trim();
  /* A blank rota line counts as cover too: nobody was rostered, so whoever
     drove was covering for a gap. Guarded on the row EXISTING, because a rota
     copy that has not synced yet would otherwise stamp every run on a quiet
     morning as cover and teach you to ignore the word. */
  const isCover = !!(who && rotaRow &&
                     (!rotaWho || who.toLowerCase() !== rotaWho.toLowerCase()));
  let wantBus = "";
  try { wantBus = (await busFor(env, key, route, buses, rotaRow)).reg || ""; } catch {}

  /* The times passengers were given at the stops they booked. */
  const promised = await bookedTimes(env, key, route);

  const stmts = [];
  let written = 0, undone = 0, offRoute = 0;

  for (const ev of events) {
    const kind = String(ev.event || "").trim().toLowerCase();
    let stopId = String(ev.stopId || "").trim();
    const at = Number(ev.at) || 0;
    if (!at) continue;

    /* An undo names the event it takes back. The row stays and is marked,
       because a driver who taps and untaps four times should leave a trace. */
    if (kind === "undo") {
      const target = String(ev.undoes || "").trim().toLowerCase();
      /* When, as well (w2.49.0, Asim): the 4 Oct South run had two stops
         taken back and nothing said at what time. Written as a note on the
         Happened cell, added to rather than replaced, so a stop taken back
         twice says so twice. */
      const when = "Undone at " + londonHHMM(new Date(at)) + ".";
      if (!(await ensureFixCol(env))) {
        stmts.push(env.DB.prepare(
          "UPDATE trip_events SET status='Undone', synced=0 WHERE trip=? AND event=? AND stop_id=?"
        ).bind(trip, target, stopId));
        undone++;
        continue;
      }
      stmts.push(env.DB.prepare(
        "UPDATE trip_events SET status='Undone', " +
        "fix_note=CASE WHEN fix_note='' THEN ? ELSE fix_note || ' ' || ? END, synced=0 " +
        "WHERE trip=? AND event=? AND stop_id=? AND status<>'Undone'"
      ).bind(when, when, trip, target, stopId));
      undone++;
      continue;
    }

    let stop = byId[stopId] || null;
    /* A stop tap from a run whose route the stop is not on today is not
       recorded (w2.103.3, Asim, 22 Nov 2026): a stop moved to the other
       route for the day, tapped from a Driver App still holding the old
       list, marked the North run and told its passengers "Nobody there"
       after South had picked them up. Answered as taken, so the phone's
       queue still empties. */
    /* On a split day the stop's route is "North~1" or "North~2" (w2.109.0,
       audit 22 Nov 2026): a Trip 1 tap that reaches here after Trip 1 has
       ended, from a phone that had no signal, is still recorded. */
    if ((isStopTap(kind) || SKIP_EVENTS.indexOf(kind) !== -1) && stop && baseRoute(stop.route) !== route) { offRoute++; continue; }
    /* Leaving church is a timing point like any other. Filled in here rather
       than asked of the phone, so a handset on an older build still lands a
       proper departure row and the times come from the tab the coordinator
       edits. */
    if (!stop && kind === "start" && depart) { stop = depart; stopId = depart.id; }

    /* Early or late is from the time the passenger was given when they
       booked, where somebody booked; otherwise from the timetable now. */
    /* Trip 2 of a split route (w2.106.0) from Trip 2's own time. */
    /* A stop on the day's plan (w2.127.0) from its planned time: 13 Dec 2026
       measured Scarisbrick from its booked 10:07 and read 34 min late. */
    const anchor = stop ? ((stop.leg === 2 || stop.planned ? "" : promised[stopId]) || stop.time) : "";
    const sched = anchor ? londonMoment(key, anchor) : null;
    const off = sched ? Math.round((at - sched.getTime()) / 60000) : null;

    /* Built from parts, because a run can be two things at once. A cover
       driver who also had no walkaround on record used to land as whichever
       of the two the ladder reached first, and the other fact was simply
       gone. */
    let status;
    if (kind === "start") {
      /* More than one fact at a time. A run can be unchecked AND driven by
         cover, and the ladder this replaced would record whichever it reached
         first and lose the other.

         The order here is readability and nothing more. Apps Script reads this
         column with a CONTAINS test (Code.gs v1.56.0 onward), so putting Cover
         first would change nothing. That was not true of v1.55.0 and earlier,
         which used a prefix test: on those, anything in front of the word made
         an unchecked run stop counting as unchecked, silently, in the one
         report that exists to count them. If the Apps Script side is ever
         rolled back past v1.56.0, this line has to lead with Unchecked again. */
      const bits = [];
      if (Number(ev.unchecked) === 2) bits.push("Unchecked (offline)");
      else if (ev.unchecked) bits.push("Unchecked");
      if (isCover) bits.push("Cover");
      status = bits.length ? bits.join(", ") : "Logged";
    } else if (kind === "end" && ev.auto) {
      /* The app closed this one itself, back inside the church fence. Worth
         saying on the record: an arrival time nobody typed is a different
         fact from one somebody did, and a week of them is how you find out
         whether the fence is in the right place. */
      status = ev.auto === "server" ? "Logged (server)" : "Logged (auto)";
    } else {
      status = "Logged";
    }

    /* Only the start row carries a bus assignment and a position. Every other
       row would be repeating the first or tracking the bus, and neither is
       wanted — this app says it does not track between checks and it does not. */
    let geo = "", acc = null, away = null;
    if (kind === "start") {
      const g = ev.geo || null;
      if (g && typeof g.lat === "number" && typeof g.lng === "number") {
        geo = g.lat.toFixed(6) + ", " + g.lng.toFixed(6);
        acc = typeof g.acc === "number" ? g.acc : null;
        away = typeof g.away === "number" ? g.away : null;
      } else if (g && g.why) {
        /* Why there is no fix, where the fix would have been. A blank cell
           and a refused one are different facts. */
        geo = String(g.why);
      }
    }

    stmts.push(env.DB.prepare(
      "INSERT INTO trip_events (trip, sunday, route, driver, reg, rota_bus, event, stop_id, stop, " +
      "scheduled, happened, off_min, status, geo, acc, away, logged, synced) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0) " +
      /* The retry, handled by the index rather than by a lock.

         DO NOTHING was not quite enough, and the hole only shows after an
         Undo. Undo does not delete the row, it marks it Undone, which is
         right: a driver who taps and untaps four times should leave a trace.
         But the row is still there, so the NEXT tap on that same stop
         conflicted with it and was quietly dropped. The phone showed the stop
         marked, because it marks it locally, and the record showed it Undone
         for ever. Undo then re-mark is not a rare sequence: it is what a man
         does the moment he realises he tapped the wrong kerb.

         The WHERE is what keeps the retry behaviour exactly as it was. A live
         row is still left alone, so a phone resending the same tap five times
         changes nothing. Only a row somebody has taken back can be revived,
         and reviving it is the whole point. */
      "ON CONFLICT(trip, event, stop_id) DO UPDATE SET " +
      "happened=excluded.happened, scheduled=excluded.scheduled, off_min=excluded.off_min, " +
      "status=excluded.status, " +
      "logged=excluded.logged, geo=excluded.geo, acc=excluded.acc, " +
      "away=excluded.away, synced=0 " +
      "WHERE trip_events.status='Undone'"
    ).bind(trip, key, route, who, reg, kind === "start" ? wantBus : "", kind, stopId,
           stop ? stop.stop : "", anchor, at, off, status,
           geo, acc, away, Date.now()));
    written++;
  }

  /* WHAT AN UNDO MAY HAVE TOLD PEOPLE, read before the record changes
     (w2.57.0). Each stop's verdict as a phone would read it, and when the
     tap being taken back went on the record: a phone woken since then may
     have been told something the Undo makes untrue. See wakeAfterUndo. */
  let undoBefore = null, undoSince = 0, undoAt = 0;
  const undos = events.filter((e) =>
    String(e.event || "").trim().toLowerCase() === "undo" && isStopTap(e.undoes) && Number(e.at));
  if (undos.length) {
    try {
      for (const u of undos) {
        const r = await env.DB.prepare(
          "SELECT logged FROM trip_events WHERE trip=? AND event=? AND stop_id=? AND status<>'Undone'")
          .bind(trip, String(u.undoes).trim().toLowerCase(), String(u.stopId || "").trim()).first();
        const t = r ? Number(r.logged) || 0 : 0;
        if (t && (!undoSince || t < undoSince)) undoSince = t;
      }
      if (undoSince) {
        undoBefore = stopVerdicts(await tripState(env, key, route), stops, route);
        undoAt = Number(undos[0].at) || 0;
      }
    } catch (e) { undoBefore = null; }
  }

  if (stmts.length) await env.DB.batch(stmts);

  /* WHO ENDED IT, on the end row itself.

     Written separately rather than as another column on the insert above, so
     a database that has not been given the column yet still files every tap
     of the morning. The name is the whole point of the column: for an
     ordinary end it is the driver's own and says nothing new, and for a run
     closed by a coordinator it is the only place the record says so. */
  /* ANSWERED AT CHURCH, from w2.75.0 (Asim, 2 Nov 2026): a stop marked from
     the Church ask after the run. Noted on the record, and nobody is told. */
  const lateTaps = events.filter((e) => e.late && isStopTap(e.event) && String(e.stopId || "").trim());
  if (lateTaps.length && (await ensureFixCol(env))) {
    for (const e of lateTaps) {
      try {
        await env.DB.prepare(
          "UPDATE trip_events SET fix_note=CASE WHEN fix_note='' THEN ?1 ELSE fix_note || ' ' || ?1 END, synced=0 " +
          "WHERE trip=?2 AND event=?3 AND stop_id=?4 AND status<>'Undone' AND instr(fix_note, ?1)=0")
          .bind(CHURCH_LATE_NOTE, trip, String(e.event).trim().toLowerCase(), String(e.stopId).trim()).run();
      } catch (err) {}
    }
  }
  if (endsHere && events.some((e) => String(e.event || "").trim().toLowerCase() === "end")) {
    const by = String(payload.endedBy || who || "").trim();
    if (by) {
      try {
        await ensureTripCols(env);
        await env.DB.prepare(
          "UPDATE trip_events SET ended_by=?, synced=0 WHERE trip=? AND event='end' AND ended_by=''"
        ).bind(by, trip).run();
      } catch (e) { /* an older database; the row itself is safely filed */ }
    }
  }

  /* MILEAGE WHEN TAKEN, HELD BY THE SERVER (w2.221.0, Asim, 31 Dec 2026:
     "let the server hold it"). Keyed at Start trip on an event with no
     check; Bus used fills it in on any phone. settings sptaken|<day> =
     { reg: { miles, driver, at } }. */
  try {
    const st0 = events.find((e) => String(e.event || "").trim().toLowerCase() === "start" && Number(e.taken) > 0);
    if (st0 && reg && specialList().some((x) => x && x.key === key)) {
      const held = (await cacheGet(env, "sptaken|" + key)) || {};
      held[reg] = { miles: Math.round(Number(st0.taken)), driver: who, at: Number(st0.at) || Date.now() };
      await cachePut(env, "sptaken|" + key, held).run();
    }
  } catch (e) { /* the run itself is filed; the phone keeps its own copy */ }

  /* WOKEN AFTER THE RECORD IS SAFE, NEVER BEFORE.

     Everything above this line is the morning being written down. Everything
     below is a courtesy on top of it, and it is wrapped so that a push service
     having a bad minute cannot cost a driver his stop tap. A tap recorded and
     not announced is a small problem; a tap announced and not recorded is the
     kind that loses a Sunday. */
  try {
    const fixes = undoBefore ? await undoFixes(env, key, route, stops, undoBefore, undoSince) : [];
    const marked = {}, liveTap = {};
    const done = await env.DB.prepare(
      "SELECT stop_id, event FROM trip_events WHERE trip=? AND status<>'Undone'").bind(trip).all();
    for (const r of (done.results || [])) {
      marked[r.stop_id] = 1;
      if (isStopTap(r.event)) liveTap[r.stop_id + "|" + String(r.event).trim().toLowerCase()] = 1;
    }

    for (const ev of events) {
      const kind = String(ev.event || "").trim().toLowerCase();
      const stopId = String(ev.stopId || "").trim();
      if (kind === "start") {
        await wakeDeparture(env, key, route, stops, null);
      } else if (isStopTap(kind) && liveTap[stopId + "|" + kind] && !ev.late) {
        /* Only a tap still on the record (w2.57.0): one taken back in the
           same send, by a phone that was out of signal, tells nobody. */
        await wakeAfterTap(env, key, route, all, stops, stopId, marked, kind);
      } else if (kind === "skip" && stopId) {
        /* SKIPPED: TOLD ONCE (w2.184.0, Asim, 28 Dec 2026, chose "told at
           skip + 2-min alert"). Its people hear "The bus will come back to
           (stop)" with the new time; what they were told is noted so the
           taps after and the 2-min alert follow on from it. */
        const subs = await subsAtStop(env, key, stopId);
        if (subs.length) {
          let mins = null;
          try { mins = await minutesToStop(env, key, route, all, await tripState(env, key, route), stopId); } catch (e) {}
          await wake(env, subs, "skip|" + key + "|" + stopId, { route, stop: (byId[stopId] || {}).stop || "" });
          if (mins !== null && mins !== undefined) {
            for (const sub of subs) {
              try { await env.DB.prepare("UPDATE push_subs SET last_eta=? WHERE id=?").bind(Math.round(mins), sub.id).run(); } catch (e) {}
            }
          }
        }
      } else if (kind === "tochurch" && stopId) {
        /* Go to Church on a skipped stop (w2.116.0): its people are told
           "The bus is on its way to Church." A Skip tells nobody. */
        await wake(env, await subsAtStop(env, key, stopId), "tochurch|" + key + "|" + stopId,
                   { route, stop: (byId[stopId] || {}).stop || "" });
        /* LEFT BEHIND, told to coordinators once (w2.185.0, Asim, 28 Dec
           2026: yes). Only when the driver chooses Go to Church with seats
           still booked there; a coordinator may want to ring them. */
        try {
          let seats = 0;
          for (const b of await liveBookings(env, key)) if (String(b.stopId) === stopId) seats += Number(b.seats) || 0;
          if (seats > 0) {
            const spNight = specialFor(key);
            await trail(env, { once: "p|behind|" + key + "|" + stopId, plain: true, kind: "trip", not: who ? [who] : [],
                               go: spNight ? "special/" + spNight.id : "sunday/" + key,
                               title: baseRoute(route) + ": " + ((byId[stopId] || {}).stop || stopId) + " left behind",
                               body: seats + " booked." });
          }
        } catch (e) {}
      }
    }
    if (fixes.length) await wakeAfterUndo(env, key, route, fixes, undoAt);
  } catch (e) { /* the record is written; this was only the courtesy */ }

  return json({ ok: true, written, undone, endIgnored, offRoute: offRoute || undefined });
}

/* ==========================================================================
   A ROTA REQUEST, TAKEN HERE FIRST
   ==========================================================================

   From w2.17.0 a driver asking for a swap or for cover is answered here, in
   a fraction of a second, and the request reaches the Rota Requests tab a few
   seconds later by the same knock and drain as a booking. Apps Script files
   it with the same function it always has, so the row, the Change requested
   status and the coordinator's email are exactly what they were.

   It was the last thing a phone wrote that went to Apps Script first. The
   driver waited up to ten seconds for a cold start, and a request that the
   phone did not hear back about was checked by asking the sheet again.

   The id is made on the phone, so a retry is the same row, and the sheet
   drops a second copy of an id it already holds. That covers the phone
   falling back to Apps Script after this server had in fact taken it.

   The checks are the sheet's own two: a Sunday and a name, and not a Sunday
   that has passed. Everything else is the coordinator's to judge. */
let requestsReady = false;
async function ensureRequests(env) {
  if (requestsReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS requests (" +
    "  id       TEXT PRIMARY KEY," +
    "  sunday   TEXT NOT NULL," +
    "  driver   TEXT NOT NULL DEFAULT ''," +
    "  type     TEXT NOT NULL DEFAULT ''," +
    "  body     TEXT NOT NULL," +
    "  received INTEGER NOT NULL," +
    "  synced   INTEGER NOT NULL DEFAULT 0)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS requests_sync ON requests(synced)").run();
  requestsReady = true;
}

/* A ROTA REQUEST THE SHEET HAS NOT TOLD (w2.199.0, grid test, audit PR
   1-304, Asim: "anytime, anywhere"). The coordinators hear of a driver's
   cover or swap from the sheet, once it has filed the request. With Google
   down they never would. Ten minutes on, a request whose alert has not gone
   is sent from here, under the sheet's own id, so a sheet that wakes later
   finds it sent and wakes no phone again. Its email still goes (w2.202.0,
   audit PR 306): the id is in calert_fell too, as for a walkaround. */
const REQ_WATCH_MS = 10 * 60000;
async function wakeRequestWatch(env) {
  await ensureRequests(env);
  const t = Date.now();
  const q = await env.DB.prepare("SELECT id, sunday, driver, type FROM requests WHERE received<=? AND received>=?")
    .bind(t - REQ_WATCH_MS, t - 24 * 3600000).all();
  const rows = q.results || [];
  if (!rows.length) return 0;
  let n = 0;
  for (const r of rows) {
    const id = "req|" + String(r.id);
    const seen = (await cacheGet(env, COORD_SEEN_KEY)) || [];
    if (seen.indexOf(id) !== -1) continue;
    if (!(await trailClaim(env, "reqwatch|" + r.id))) continue;
    const msg = coordAlertOf({ id, kind: "request", urgent: true, title: "Rota request from " + r.driver,
                               body: (r.type || "Cover") + " for " + longDay(r.sunday) + ".", not: [r.driver] });
    if (!msg) continue;
    seen.push(id);
    while (seen.length > 200) seen.shift();
    await cachePut(env, COORD_SEEN_KEY, seen).run();
    const fell = ((await cacheGet(env, COORD_FELL_KEY)) || []).filter((x) => x !== id);
    fell.push(id);
    while (fell.length > 100) fell.shift();
    await cachePut(env, COORD_FELL_KEY, fell).run();
    try { await coordLogAdd(env, msg); } catch (e) {}
    await deliverCoordAlert(env, msg);
    n++;
  }
  return n;
}
/* A WALKAROUND THE SHEET HAS NOT TOLD (w2.201.0, grid test part two, Asim:
   "anytime, anywhere"). A check that stops the bus, or finds a defect, an
   advisory or a job, reaches the coordinators from the sheet once it has
   filed it. With Google down they never heard, not even of a stopped bus.
   Five minutes on, one the sheet has not told is sent from here, under the
   sheet's own id and in its words. When the sheet comes back and sends it,
   no phone is woken again, but its email still goes (see handleCoordAlert). */
const CHECK_WATCH_MS = 5 * 60000;
const COORD_FELL_KEY = "calert_fell";
function checkAlertOf(c) {
  const names = (list) => (list || []).map((d) => String((d && d.name) || d || "").split(":")[0].trim())
    .filter((x) => x).slice(0, 3).join(", ");
  const by = c.driver ? " on " + c.driver + "\u2019s check" : "";
  const defs = c.defects || [], advs = c.advisories || [], jobs = c.jobs || [];
  const a = c.level === "stop"
    ? { kind: "stopped", urgent: true, title: "BUS STOPPED: " + c.reg,
        body: "Critical defect" + by + (names(defs) ? ": " + names(defs) : "") + "." +
              (String(c.pinState || "") === "unconfirmed" ? " Not confirmed by PIN." : "") }
    : defs.length
    ? { kind: "defect", title: "Defect reported: " + c.reg, body: names(defs) + ". Safe to drive" + (by ? "," + by : "") + "." }
    : advs.length
    ? { kind: "advisory", title: "Advisory: " + c.reg, body: "To watch: " + names(advs) + "." }
    : jobs.length
    ? { kind: "arrange", title: "To arrange: " + c.reg, body: jobs.slice(0, 3).join(", ") + "." }
    : null;
  if (!a) return null;
  a.id = "check|" + c.id;
  a.reg = c.reg;
  a.not = [c.driver];
  return a;
}
async function wakeCheckWatch(env) {
  await ensureChecksIn(env);
  const t = Date.now();
  const q = await env.DB.prepare("SELECT check_id, reg, driver, level, body FROM checks_in WHERE received<=? AND received>=?")
    .bind(t - CHECK_WATCH_MS, t - 24 * 3600000).all();
  let n = 0;
  for (const r of (q.results || [])) {
    let c = null;
    try { c = JSON.parse(r.body || "{}"); } catch (e) { continue; }
    c = Object.assign({}, c, { id: String(r.check_id), reg: String(c.reg || r.reg || ""), driver: String(c.driver || r.driver || ""),
                               level: String(c.level || r.level || "") });
    const a = checkAlertOf(c);
    if (!a) continue;
    const seen = (await cacheGet(env, COORD_SEEN_KEY)) || [];
    if (seen.indexOf(a.id) !== -1) continue;
    /* Already let out by a coordinator: they know. */
    if (a.kind === "stopped") {
      const au = await cacheGet(env, authKey(londonKey(new Date()), a.reg));
      if (au && String(au.checkId || "") === c.id) continue;
    }
    if (!(await trailClaim(env, "checkwatch|" + c.id))) continue;
    const msg = coordAlertOf(a);
    if (!msg) continue;
    seen.push(a.id);
    while (seen.length > 200) seen.shift();
    await cachePut(env, COORD_SEEN_KEY, seen).run();
    const fell = ((await cacheGet(env, COORD_FELL_KEY)) || []).filter((x) => x !== a.id);
    fell.push(a.id);
    while (fell.length > 100) fell.shift();
    await cachePut(env, COORD_FELL_KEY, fell).run();
    try { await coordLogAdd(env, msg); } catch (e) {}
    await deliverCoordAlert(env, msg);
    n++;
  }
  return n;
}

/* A DRIVER'S REQUEST ANSWERED, THE SHEET SILENT (w2.201.0, grid test part
   two). The driver who asked hears the answer, and a cover named hears he is
   driving, from the sheet once it takes the coordinator's decision. With
   Google down neither ever did. Ten minutes on, a decision the sheet has not
   taken is told from here, in the Driver App, in the sheet's words. Each
   line is remembered for a day, so the sheet's own, when it comes, wakes
   no phone again (see handleDriverTell). */
const DECIDE_WATCH_MS = 10 * 60000;
const DUTY_HORIZON_DAYS = 7;
async function wakeDecideWatch(env) {
  await ensureCoord(env);
  const t = Date.now();
  const q = await env.DB.prepare("SELECT id, body FROM coord_actions WHERE kind='decide' AND synced=0 AND made<=? AND made>=?")
    .bind(t - DECIDE_WATCH_MS, t - 24 * 3600000).all();
  let n = 0;
  for (const r of (q.results || [])) {
    let b = null;
    try { b = JSON.parse(r.body || "{}"); } catch (e) { continue; }
    if (!b || !b.driver || !b.sunday || b.sunday < londonKey(new Date())) continue;
    if (!(await trailClaim(env, "decidewatch|" + r.id))) continue;
    const yes = b.choice === "Approved";
    const day = longDay(b.sunday);
    const list = [{ name: String(b.driver), title: yes ? "Request approved" : "Request not approved",
                    body: "Your request" + (b.type ? " (" + b.type + ")" : "") + " for " + day +
                          (yes ? " has been approved." + (b.type !== "Request a swap" && !b.cover ? " Nobody is covering it yet." : "")
                               : " was not approved.") }];
    if (yes && b.cover && rnAddDays(londonKey(new Date()), DUTY_HORIZON_DAYS) >= b.sunday) {
      const row = await currentRota(env, b.sunday);
      const rt = row && (sameName(row.southCover, b.cover) || sameName(row.south, b.driver)) ? "South" : "North";
      list.push({ name: String(b.cover), title: "You are now driving",
                  body: "On " + day + " (" + rt + "), covering for " + b.driver + "." });
    }
    const out = await tellDriversEach(env, { name: "" }, list, "decide", true, true);
    for (const x of list) {
      if ((out.pushed || []).some((p) => sameName(p, x.name))) {
        await cachePut(env, driverToldKey(x.name, x.title, day), { at: Date.now() }).run();
      }
    }
    n++;
  }
  return n;
}
const driverToldKey = (name, title, day) => "dt|" + String(name || "").trim().toLowerCase() + "|" + title + "|" + day;

async function handleRotaRequest(env, rq) {
  const r = rq || {};
  const date = anyToKey(r.date);
  const driver = String(r.driver || "").trim().slice(0, 80);
  if (!date || !driver) return json({ ok: false, error: "incomplete request" });
  if (date < sundayKeyOf(new Date())) return json({ ok: false, error: "that Sunday has already passed" });

  let id = String(r.id || "").trim();
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id)) id = "rq" + Date.now() + "-" + newToken().slice(0, 6);
  const clean = {
    id: id, date: date, driver: driver,
    type: String(r.type || "").slice(0, 60),
    reason: String(r.reason || "").slice(0, 1000),
    swapWith: String(r.swapWith || "").trim().slice(0, 80),
    swapDate: anyToKey(r.swapDate) || "",
    agreed: !!r.agreed
  };
  /* COVER, from w2.85.0 (Asim, 8 Nov 2026): who covers him, and whether for
     the morning only. Any active driver but him. */
  if (clean.type === "Request cover" && String(r.coverBy || "").trim()) {
    const d = await env.DB.prepare("SELECT name FROM drivers WHERE active=1 AND lower(name)=lower(?)")
      .bind(String(r.coverBy || "").trim()).first();
    if (!d) return json({ ok: false, error: "Choose who covers." });
    if (sameName(String(d.name), driver)) return json({ ok: false, error: "Choose who covers." });
    clean.coverBy = String(d.name);
    clean.morning = !!r.morning;
  }

  await ensureRequests(env);
  const res = await env.DB.prepare(
    "INSERT OR IGNORE INTO requests (id, sunday, driver, type, body, received) VALUES (?,?,?,?,?,?)"
  ).bind(id, date, driver, clean.type, JSON.stringify(clean), Date.now()).run();
  const dup = !!(res && res.meta && typeof res.meta.changes === "number" && res.meta.changes === 0);
  return json(dup ? { ok: true, duplicate: true, id: id } : { ok: true, id: id });
}

/* ==========================================================================
   SYNC — the spreadsheet's half
   ========================================================================== */

/* CLEARING A SUNDAY THAT HAS NOT BEEN DRIVEN YET.

   There was no way to do this, and on 23 September at three in the morning
   there needed to be: test taps had gone in as a REAL run on the real Sunday,
   and the only way out was a SQL console.

   TWO GUARDS, AND THEY ARE THE WHOLE SAFETY OF IT.

   A SUNDAY IN THE PAST IS HISTORY AND IS NEVER TOUCHED. Not by a mistyped
   date, not by a stale menu, not by anything. A morning that has been driven
   is the record of people who were actually carried, and nothing in this file
   may delete that.

   AND IT REFUSES WHILE A RUN IS OPEN. Clearing the morning out from under a
   driver who is between two stops would leave him tapping into nothing.

   Asked for by name, one Sunday at a time, and it answers with what it did
   rather than ok:true — the spreadsheet reads those numbers back to whoever
   pressed the button. */
async function handleClearTrips(env, body) {
  const key = String((body && body.sunday) || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return json({ ok: false, error: "no Sunday named" });

  const today = sundayKeyOf(new Date());
  /* Once its cutoff has passed as well. On a Sunday afternoon the Sunday
     "still ahead" is today, and its morning has been driven. */
  if (key < today || bookingsClosed(key)) {
    return json({ ok: false, error: "that Sunday has been and gone, and its record stays" });
  }

  /* A run that started and has not ended. tripState is asked per route
     because that is where the one-run-at-a-time rule lives. */
  for (const route of ["North", "South"]) {
    let t = null;
    try { t = await tripState(env, key, route); } catch (e) {}
    if (t && t.started && !t.ended) {
      return json({ ok: false, error: "the " + route + " run is still open. End it first." });
    }
  }

  const before = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM trip_events WHERE sunday = ?").bind(key).first();
  await env.DB.prepare("DELETE FROM trip_events WHERE sunday = ?").bind(key).run();

  return json({ ok: true, sunday: key, trips: Number(before && before.n) || 0 });
}

async function handleSync(env, body) {
  const stmts = [];

  if (Array.isArray(body.stops)) {
    /* THE COLUMNS FIRST, AND THIS IS THE LINE THAT WAS MISSING.

       22 September 2026, on the deployment itself:

         D1_ERROR: table stops has no column named lat: SQLITE_ERROR

       ensureTripCols adds lat and lng, and every call to it sat inside
       handleTrip, guarded on a run ENDING. On a live database that had never
       run this version, the sync reached these columns FIRST — every five
       minutes, before any driver had ended anything — and there was no path
       by which they could exist yet. The one place that needed the migration
       most was the one place that never asked for it.

       It could not be caught by the suite as it stood, either: every test
       database is built from schema.sql, which already has the columns, so
       the migration had nothing to migrate. There is now a database built
       WITHOUT them, and this exact sync is run against it.

       AND THE TIMETABLE STILL GOES EVEN IF THE COLUMN CANNOT BE ADDED. A
       stop's coordinates are a convenience — they sharpen an estimate. Its
       TIME is not: without it the driver has no list and the passenger has no
       bus. The whole sync is one batch, and a batch that fails writes nothing
       at all, so one refused column would have cost the morning its
       timetable. Asked rather than assumed, and the insert narrows to match.

       Same bargain as writeCheckToday makes for check_id. */
    const pins = await ensureStopPins(env);

    stmts.push(env.DB.prepare("DELETE FROM stops"));
    body.stops.forEach((s, i) => {
      const kind = s.depart ? "depart" : s.arrival ? "arrival" : "pickup";
      const common = [s.id, s.route, s.time, s.stop, s.postcode || "", s.where || "", kind, i];
      stmts.push(pins
        ? env.DB.prepare(
            "INSERT INTO stops (stop_id, route, time, stop, postcode, place, kind, seq, lat, lng) " +
            "VALUES (?,?,?,?,?,?,?,?,?,?)"
          /* Blank stays blank. See the note on stops.lat in schema.sql: zero
             is a real place and it is not this one. */
          ).bind(...common, numOrNull(s.lat), numOrNull(s.lng))
        : env.DB.prepare(
            "INSERT INTO stops (stop_id, route, time, stop, postcode, place, kind, seq) " +
            "VALUES (?,?,?,?,?,?,?,?)"
          ).bind(...common));
    });
  }
  if (Array.isArray(body.buses)) {
    /* The dates and the pairing, when this sheet sends them (v1.87.0 on). */
    if (body.buses.some((b) => b && (b.dates || b.oddRoute !== undefined))) {
      const extra = {};
      for (const b of body.buses) {
        if (!b || !b.reg) continue;
        const d = b.dates || {};
        const day = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : "";
        const r = String(b.oddRoute || "");
        extra[String(b.reg).toUpperCase()] = {
          dates: { mot: day(d.mot), service: day(d.service), insurance: day(d.insurance), permit: day(d.permit) },
          oddRoute: r === "North" || r === "South" ? r : ""
        };
        /* From v1.98.0, for the coordinator's Buses screen. Longer than the
           app takes, they are left to the tab (notesCut), so a save from the
           app cannot write a shortened copy over them. */
        if (typeof b.notes === "string") {
          extra[String(b.reg).toUpperCase()].notes = b.notes.slice(0, 500);
          if (b.notes.length > 500) extra[String(b.reg).toUpperCase()].notesCut = true;
        }
      }
      stmts.push(cachePut(env, "bus_extra", extra));
    }
    stmts.push(env.DB.prepare("DELETE FROM buses"));
    for (const b of body.buses) stmts.push(env.DB.prepare(
      "INSERT INTO buses (reg, seats, active) VALUES (?,?,?)"
    ).bind(b.reg, Number(b.seats) || 0, b.active === false ? 0 : 1));
  }
  if (Array.isArray(body.drivers)) {
    stmts.push(env.DB.prepare("DELETE FROM drivers"));
    for (const d of body.drivers) stmts.push(env.DB.prepare(
      "INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,?,?,?)"
    ).bind(d.name, d.role || "", "", 0,
           d.active === false ? 0 : 1, String(d.pinHash || "")));
  }
  if (Array.isArray(body.rota)) {
    for (const r of body.rota) stmts.push(env.DB.prepare(
      "INSERT INTO rota (sunday, north, north_cover, north_bus, south, south_cover, south_bus, status, notes) " +
      "VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(sunday) DO UPDATE SET " +
      "north=excluded.north, north_cover=excluded.north_cover, north_bus=excluded.north_bus, " +
      "south=excluded.south, south_cover=excluded.south_cover, south_bus=excluded.south_bus, " +
      "status=excluded.status, notes=excluded.notes"
    ).bind(r.date, r.primary || "", r.actual || "", r.northBus || "",
           r.primary2 || "", r.actual2 || "", r.southBus || "", r.status || "", r.notes || ""));
  }
  /* Checks, one at a time and each fenced, BEFORE the batch rather than in
     it: a fault writing one bus's row must not cost the stops, the rota and
     the drivers. A check this server has seen takes the time it was made
     from its own record; the day follows from that time. */
  if (Array.isArray(body.checks)) {
    if (body.checks.length) { try { await ensureChecksIn(env); } catch (e) {} }
    for (const c of body.checks) {
      try {
        const look = await canonicalLookup(env, c.id);
        if (look.failed) continue;
        const at = look.known ? look.at : (Number(c.at) || 0);
        const day = look.known ? londonKey(new Date(at)) : String(c.day || "");
        /* Not confirmed by its driver's key (w2.64.0): it cannot lift a
           stop. The sheet says so from v1.121.0; this server's own record
           says so for any check it took itself, whatever the sheet says. */
        if (c.state === "stopped") await dropUnconfirmedOk(env, c.reg, day, c.id);
        else if ((c.confirmed === false || (look.known && (await checkUnconfirmed(env, c.id)))) &&
                 (await stopHolds(env, c.reg, day))) continue;
        await writeCheckToday(env, c.reg, day, c.state, at, c.driver || "", c.id);
      } catch (e) {}
    }
  }
  /* THE WAY BACK TO THE SPREADSHEET.

     Everything else on this server is downstream of the sheet: it is told
     things and it answers phones. This one setting lets it knock on the door
     it is normally only ever called from, which is what makes a rota decision
     land in seconds instead of somewhere in the next five minutes.

     Only ever overwritten by a sync that carries one. A sheet deployed at a
     new address sends the new one; a sheet that cannot work out its own
     address sends "", and the old one is kept rather than thrown away, since
     a stale address that might still work beats no address at all. Either
     way the drain is underneath it. */
  if (typeof body.sheetUrl === "string" && body.sheetUrl.indexOf("/exec") > -1) {
    stmts.push(cachePut(env, "sheet_url", { url: body.sheetUrl }));
  }

  /* Who may authorise a bus, and whether one pair of hands may do both ends
     of it. Kept on the spreadsheet so the rule lives where the roles do. */
  if (body.authRules) {
    stmts.push(cachePut(env, "auth_rules", {
      roles: Array.isArray(body.authRules.roles) ? body.authRules.roles : [],
      sameHandBothWays: body.authRules.sameHandBothWays !== false
    }));
  }

  /* How the estimate treats a stop the bus is passing. Kept on the
     spreadsheet for the same reason as the rules above: a number the
     passenger sees must not be able to differ from the number the driver
     sees. */
  if (body.passengerRules) {
    stmts.push(cachePut(env, "passenger_rules", {
      resendMinutes:  Number(body.passengerRules.resendMinutes),
      morningMessage: body.passengerRules.morningMessage !== false,
      quietFrom:      Number(body.passengerRules.quietFrom),
      quietTo:        Number(body.passengerRules.quietTo)
    }));
  }
  if (body.bookingRules) {
    stmts.push(cachePut(env, "booking_rules", body.bookingRules));
  }
  if (body.etaRules) {
    /* A field an older sheet does not send stays undefined here, and
       etaSettings falls back to its own default for it rather than to 0. */
    const numOr = (v) => (v === undefined || v === null || v === "") ? undefined : Number(v);
    stmts.push(cachePut(env, "eta_rules", {
      dwellSeconds:   Number(body.etaRules.dwellSeconds),
      skipSaves:      Number(body.etaRules.skipSaves),
      speedMph:       Number(body.etaRules.speedMph),
      maxSkipMinutes: Number(body.etaRules.maxSkipMinutes),
      maxBehindMinutes: numOr(body.etaRules.maxBehindMinutes),
      keepMinutes:    numOr(body.etaRules.keepMinutes)
    }));
  }

  /* Who people ring. Same rule as the version below: an older sheet that does
     not send it leaves the last one alone. A sheet with nobody in the role
     sends a blank name, and that is stored, because it is an answer. */
  let coordSent = null;
  if (body.coordinator && typeof body.coordinator === "object") {
    coordSent = coordinatorOf(body.coordinator);
    stmts.push(cachePut(env, "coordinator", coordSent));
  }

  /* The drivers' WhatsApp numbers, from w2.28.0, for the passenger's Message
     button. Same rule again: an older sheet that does not send them leaves
     the last ones alone, and an empty list is an answer and is stored, so a
     number taken off the Drivers tab stops being handed out. */
  if (body.driverWa && typeof body.driverWa === "object") {
    stmts.push(cachePut(env, "driver_wa", driverWaOf(body.driverWa)));
  }

  /* Told, never guessed. An older Apps Script that does not send it leaves
     whatever was last stored alone, so a partial deploy blanks nothing.

     Only the statement is queued here. The isolate's own copy is not touched
     until the batch has actually committed, below. */
  let sheetSent = "";
  if (body.sheet) {
    sheetSent = String(body.sheet).slice(0, 24);
    stmts.push(env.DB.prepare(
      "INSERT INTO settings (k,v) VALUES ('sheet_version',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v"
    ).bind(sheetSent));
  }


  /* The two answers Apps Script builds and this Worker only hands back.

     Deliberately NOT reimplemented here. The rota is not a table, it is a
     computation: a repeating pattern filled in for every Sunday nobody has
     written down, swaps parsed out of a Notes cell, protected Sundays, open
     defects, the driver register. Porting that would mean two implementations
     of one rota, in two languages, kept in step by hand for ever — and the
     day they disagree, the app and the spreadsheet would each be certain and
     one of them wrong.

     So Apps Script stays the only place that knows how a rota is built, and
     this is a shelf to put the finished answer on. */
  if (body.cache && typeof body.cache === "object") {
    const at = Number(body.cache.builtAt) || Date.now();
    if (body.cache.rota) {
      stmts.push(cachePut(env, "cache_rota", {
        builtAt: at,
        from: String(body.cache.from || ""),
        to:   String(body.cache.to   || ""),
        payload: body.cache.rota
      }));
    }
    if (body.cache.last) {
      stmts.push(cachePut(env, "cache_last", { builtAt: at, payload: body.cache.last }));
    }
  }

  /* WHAT THE COORDINATOR'S APP READS THAT THE PUBLIC ROTA DOES NOT: the
     requests with their reasons, and the open defects with what has been
     done so far. Kept apart from cache_rota because that one is served to
     anybody who asks, and these are only ever handed out under a PIN. */
  if (body.coordShelf && typeof body.coordShelf === "object") {
    stmts.push(cachePut(env, "coord_shelf", {
      builtAt: Date.now(),
      readAt: Number(body.coordShelf.readAt) || Date.now(),
      requests: Array.isArray(body.coordShelf.requests) ? body.coordShelf.requests : [],
      defects: Array.isArray(body.coordShelf.defects) ? body.coordShelf.defects : [],
      /* From v1.97.0: the Drivers tab, with no PIN in it. Missing from an
         older sheet, which leaves the Drivers screen to the drivers table. */
      drivers: Array.isArray(body.coordShelf.drivers) ? body.coordShelf.drivers : null,
      driverRoles: Array.isArray(body.coordShelf.driverRoles) ? body.coordShelf.driverRoles : null,
      /* From v1.98.0: every row on the Bus Stops tab, switched-off ones too. */
      stops: Array.isArray(body.coordShelf.stops) ? body.coordShelf.stops : null,
      vehicles: vehiclesShelfOf(body.coordShelf.vehicles)
    }));
  }

  if (stmts.length) await env.DB.batch(stmts);

  /* THE COORDINATOR'S ACTIONS THIS COPY INCLUDES. The sheet names them,
     read before it read a single tab, so a name here means the copy that
     just landed has it and the overlay can stop. In chunks: D1 takes a
     hundred bound values to a statement. */
  if (Array.isArray(body.coordApplied) && body.coordApplied.length) {
    try {
      await ensureCoord(env);
      const ids = body.coordApplied.map((x) => String(x || "")).filter((x) => /^[A-Za-z0-9_.-]{1,64}$/.test(x));
      for (let i = 0; i < ids.length; i += 90) {
        const part = ids.slice(i, i + 90);
        await env.DB.prepare("UPDATE coord_actions SET seen=1 WHERE seen=0 AND id IN (" +
                             part.map(() => "?").join(",") + ")").bind(...part).run();
      }
    } catch (e) {}
  }
  /* The rota rows just written are the sheet's. Anything the coordinator did
     that they do not include yet goes back over them. */
  if (Array.isArray(body.rota)) {
    try { await reapplyRawRota(env); } catch (e) {}
    try { await reapplyDrivers(env); } catch (e) {}
  }
  if (Array.isArray(body.stops)) {
    try { await reapplyStops(env); } catch (e) {}
  }

  /* AFTER THE BATCH, AND ONLY AFTER IT.

     batch() is one transaction: a duplicate name on the Drivers tab, a
     repeated stop id, a bad minute at D1, and nothing is committed at all.
     Set before the await, this isolate would hold a version the database
     does not have, stamp it on the very reply that says the sync FAILED, and
     go on stamping it on every answer for the next five minutes, because the
     timestamp went with it. The two apps print what they are told, so the
     version line would confirm a deploy that did not land. That line exists
     to be believed.

     Below the await it is only ever set from a batch that committed. */
  if (sheetSent) {
    sheetVersion = sheetSent;
    sheetVersionAt = Date.now();
  }
  if (coordSent) coordinator = coordSent;
  if (body.authRules) {
    const sent = rolesOf(body.authRules.roles);
    if (sent) leadRoles = sent;
  }
  return json({ ok: true, applied: stmts.length });
}

/* ==========================================================================
   THE SHELF
   ==========================================================================

   Two calls used to go to Apps Script on the way in to the driver's app: the
   rota and last week's mileage. Measured on the real project they took
   between five and ten and a half seconds EACH, at three in the morning with
   nothing else running, so it was never load — it is what a cold Apps Script
   container costs before a line of the work begins.

   They are reads. Nothing a driver does depends on them being a second old,
   and the spreadsheet re-publishes them whenever anything changes and hourly
   regardless. So they are built there, kept here, and served from here.

   Two rules make that safe, and both matter more than the speed:

     1. NOTHING IS SERVED THAT IS TOO OLD. A cache that quietly keeps handing
        out last Tuesday's rota because the push started failing is worse than
        a slow app, because it is confident and it is wrong. Past the age
        limit this refuses and says so.

     2. A REFUSAL IS NOT AN ERROR. It answers ok:false with a reason, and the
        app's job on seeing that is to ask Apps Script directly — slow, but
        right. Every path through here ends either in a fresh answer or in a
        clean handover.

   Six hours: comfortably longer than the hourly push, comfortably shorter
   than the gap between a Saturday edit and a Sunday morning. */
const CACHE_MAX_AGE_MS = 6 * 3600 * 1000;

function cachePut(env, k, obj) {
  return env.DB.prepare(
    "INSERT INTO settings (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v"
  ).bind(k, JSON.stringify(obj));
}

async function cacheGet(env, k) {
  const row = await env.DB.prepare("SELECT v FROM settings WHERE k = ?").bind(k).first();
  if (!row || !row.v) return null;
  try { return JSON.parse(row.v); } catch (e) { return null; }
}

/* A date key, n weeks on. Noon UTC on purpose: these are calendar dates, not
   moments, and starting from midnight puts the arithmetic one hour from a
   clocks-change boundary twice a year for no reason at all. */
function keyPlusWeeks(key, n) {
  const d = new Date(String(key) + "T12:00:00Z");
  if (isNaN(d.getTime())) return "";
  d.setUTCDate(d.getUTCDate() + 7 * Number(n || 0));
  return d.toISOString().slice(0, 10);
}

async function cachedRota(env, from, weeks) {
  const c = await cacheGet(env, "cache_rota");
  if (!c || !c.payload) return { ok: false, cache: "none" };

  const age = Date.now() - (Number(c.builtAt) || 0);
  if (age > CACHE_MAX_AGE_MS) {
    return { ok: false, cache: "stale", ageMin: Math.round(age / 60000) };
  }

  const want = String(from || "").trim() || String(c.from || "");
  const n = Math.max(1, Math.min(520, Number(weeks) || 1));
  const wantTo = keyPlusWeeks(want, n);
  if (!want || !wantTo) return { ok: false, cache: "badwindow" };

  /* Asking for something the shelf does not hold — usually somebody scrolling
     further back through the history than the push carries. Handed over
     rather than answered short, because a rota that silently stops in
     February looks like a rota with nothing in it. */
  if (want < String(c.from || "") || wantTo > String(c.to || "")) {
    return { ok: false, cache: "window", has: { from: c.from, to: c.to } };
  }

  const out = Object.assign({}, c.payload);
  out.rows = (c.payload.rows || []).filter((r) => r.date >= want && r.date <= wantTo);

  /* The Driver App's timetable is this one, the sheet's. A stop moved to
     the other route for the run Sunday (w2.103.0) is laid over it here too,
     from w2.103.1, so the driver's list has it where the server does. */
  try {
    const mv = await stopMovesOn(env, runSunday());
    if (mv.length && Array.isArray(out.stops)) out.stops = applyStopMoves(out.stops, mv);
  } catch (e) { /* the shelf as it stands */ }
  /* And the day's plan from booked stops (w2.127.0). */
  try {
    if (Array.isArray(out.stops)) out.stops = await applyDayPlansFor(env, runSunday(), out.stops);
  } catch (e) { /* the shelf as it stands */ }
  /* A special event's night (w2.170.0): the driver's timetable is that
     night's, its times and its own stops, and runDay says which. */
  try {
    const sp = specialRunning();
    if (sp && Array.isArray(out.stops)) {
      const raw = Array.isArray(c.payload.stops) ? c.payload.stops : out.stops;
      out.stops = specialTimes(raw, sp);
      out.runDay = sp.key;
    }
  } catch (e) { /* the shelf as it stands */ }
  out.from = want;
  out.weeks = n;

  /* A driver's own PIN, which the sheet cannot know about, from w2.39.0:
     he is asked for it even with no phone number on the tab. */
  try {
    if (Array.isArray(out.drivers)) {
      const own = await ownPinsAll(env);
      out.drivers = out.drivers.map((d) =>
        hasOwnPin(own[pinKey(d && d.name)]) ? Object.assign({}, d, { hasPin: true }) : d);
    }
  } catch (e) { /* the shelf as it stands */ }

  /* REQUESTS THE SHEET HAS NOT FILED YET, laid onto the shelf's rows.

     A request is taken here first and reaches the Rota Requests tab a few
     seconds later; the shelf is rebuilt after that. In between, a rota read
     from any phone would show the Sunday with no request on it, and the
     driver could ask a second time. So a request still waiting, or filed
     since the shelf was built, is added to its Sunday exactly as the sheet
     will show it: Pending, and the Sunday marked Change requested unless it
     has been called off. */
  try {
    await ensureRequests(env);
    const q = await env.DB.prepare(
      "SELECT sunday, driver, type FROM requests WHERE synced<>1 OR received>?")
      .bind(Number(c.builtAt) || 0).all();
    for (const r of (q.results || [])) {
      const row = out.rows.find((x) => x.date === r.sunday);
      if (!row) continue;
      const list = (row.requests || []).slice();
      if (list.some((x) => sameName(x.driver, r.driver))) continue;
      list.push({ driver: r.driver, type: r.type, status: "Pending" });
      row.requests = list;
      if (!row.request) row.request = list[0];
      if (!/cancel/i.test(String(row.status || ""))) row.status = "Change requested";
    }
  } catch (e) { /* the shelf as it stands */ }

  /* THE COORDINATOR'S CHANGES THE SHEET HAS NOT SENT BACK YET, laid over the
     rows the same way, so a Sunday he has just changed reads changed on
     every phone at once. See THE COORDINATOR'S APP. */
  try { await coordOverlayShelf(env, out); } catch (e) { /* the shelf as it stands */ }

  /* The one part NOT served from the shelf. Bookings live in this database
     now, so the counts can be read live — which makes them fresher here than
     they were on the spreadsheet, where they were as old as the payload. */
  try {
    const key  = runDay();
    const rows = await liveBookings(env, key);
    out.stopCounts = bookingCounts(rows);
    out.stopCountsFor = key;
  } catch (e) { /* keep whatever the payload carried */ }

  out.ok = true;
  out.cache = "worker";
  out.builtAt = c.builtAt;
  return out;
}

/* The two parked mileage fields, from w2.65.0, or nothing if they fail. */
async function parkedFields(env) {
  try { return { parkOpen: await parkedOpen(env), parked: await parkedLatest(env) }; }
  catch (e) { return { parkedError: String(e) }; }
}

async function cachedLast(env) {
  const c = await cacheGet(env, "cache_last");
  /* With a refusal too: the driver app takes these before it asks the sheet
     for the mileage, and only this server has them. */
  if (!c || !c.payload) return Object.assign({ ok: false, cache: "none" }, await parkedFields(env));

  const age = Date.now() - (Number(c.builtAt) || 0);
  if (age > CACHE_MAX_AGE_MS) {
    return Object.assign({ ok: false, cache: "stale", ageMin: Math.round(age / 60000) }, await parkedFields(env));
  }

  const out = Object.assign({}, c.payload);

  /* Mileage comes off the shelf; which bus is on which route, and how full it
     is, are worked out here and now. They ride on this call because it is the
     one the driver app makes at launch, and a driver choosing a vehicle needs
     them before the picker, not after it. */
  try {
    const all    = await getStops(env);
    const stops  = pickupsAndArrivals(all);
    const key    = runDay();
    const rows   = await liveBookings(env, key);
    const buses  = await getBuses(env);
    const rotaRow = await getRotaRow(env, key);
    const seats  = {};
    for (const rt of routeNames(stops)) {
      seats[rt] = await seatsFor(env, key, rt, stops, buses, rotaRow, rows);
    }
    out.seats = seats;
    out.buses = buses.map((b) => ({ reg: b.reg, seats: b.seats, dates: b.dates || {} }));
  } catch (e) { out.seatsError = String(e); }
  try { if (out.buses) withBookings(out.buses, await busBookings(env)); }
  catch (e) { /* the due dates alone, as before */ }
  /* Parked mileage, from w2.65.0: the buses one may be keyed for now, and
     the newest keyed, live from here rather than the sheet's copy, which can
     be an hour behind. */
  Object.assign(out, await parkedFields(env));

  out.ok = true;
  out.cache = "worker";
  out.builtAt = c.builtAt;
  return out;
}

/* ==========================================================================
   THE WALKAROUND, WRITTEN HERE FIRST
   ==========================================================================
   20 September 2026. The check used to be posted straight at Apps Script and
   waited on. It took long enough at a kerb to time out, the driver was shown
   "Held on this phone", and it only went through when he gave up and moved to
   Start trip, which happened to flush the queue.

   So it lands here now, the same way stop taps have since v1.5: written, the
   board updated, an answer in well under a second, and Apps Script picks it
   off the shelf on the five minute drain. THE SPREADSHEET IS STILL THE
   RECORD. It has stopped being the thing a man waits for.

   The whole check goes into one text column rather than twenty five of them.
   Nothing here reads the inside of a check; the only two facts this server
   needs are which bus and whether it stopped, and those are lifted out. The
   tab on the spreadsheet is what a person reads, and Apps Script already
   knows how to write it. A column here per field would be a second schema to
   keep in step with the first, for no reader. */

/* Created on demand rather than by hand in a console. The coordinator deploys
   this file from a dashboard and has never had to paste SQL to get a release
   out; making him start now would be the sort of step that gets skipped on a
   Saturday night. Once per isolate, not once per call. */
/* ONE ROW PER BUS, AND IT IS THE LATEST WALKAROUND. NOTHING ELSE MAY MOVE IT.

   Three things restate checks as a matter of course: the drain filing a
   check on the sheet a few minutes after it arrived, the unawaited call to
   Apps Script, and a phone retrying a send it never saw the answer to. Every
   one of them can arrive after something newer has happened to that bus: a
   coordinator's signature, or a second walkaround from another phone. Told
   with the time it ARRIVED, an old check looked like a new one and either
   put a signed-off bus back in the yard or let a bus out that a later
   walkaround had stopped.

   So a check has one time, the moment a server first saw it (canonicalAt),
   and this statement only lets a check replace the row when it is:
     the same check again   state may change (the Outcome cell), time stays
     at least as new        a genuinely later walkaround
     for a later day        yesterday's row is not a rival to today's
     without an id          an older copy of Apps Script; behaves as before
   A different, older check is ignored, and so is anything for an EARLIER day
   than the row already holds: yesterday's walkaround, flushed this morning
   from a phone that had no signal last night, does not describe today's bus. */
/* The same check told again changes NOTHING about the row: not its time and
   not its state either. Its state may have been corrected on the sheet since
   (STOPPED on a check that said ok, or the reverse), and the phone resending
   its original answer must not put the original back. Only the Outcome
   action changes the state of a check that is already here. */
const SAME_CHECK = "(excluded.check_id <> '' AND checks_today.check_id = excluded.check_id)";
const CHECKS_TODAY_UPSERT =
  "INSERT INTO checks_today (reg, day, state, at, driver, check_id) VALUES (?,?,?,?,?,?) " +
  "ON CONFLICT(reg) DO UPDATE SET day=excluded.day, " +
  "state=CASE WHEN " + SAME_CHECK + " THEN checks_today.state ELSE excluded.state END, " +
  "driver=CASE WHEN " + SAME_CHECK + " THEN checks_today.driver ELSE excluded.driver END, " +
  "at=CASE WHEN " + SAME_CHECK + " THEN checks_today.at ELSE excluded.at END, " +
  "check_id=excluded.check_id " +
  "WHERE excluded.day > checks_today.day " +
  "   OR (excluded.day = checks_today.day AND (excluded.check_id = '' " +
  "       OR checks_today.check_id = excluded.check_id OR excluded.at >= checks_today.at))";

/* When a server first saw this check. The Worker's own receipt if it has
   one, which is the earliest any server knew of it; otherwise the time it
   was offered with. Never a phone's clock. */
async function canonicalAt(env, id, fallback) {
  const r = await canonicalLookup(env, id);
  return r.known ? r.at : fallback;
}

/* The same question, saying whether it could be asked at all. A database
   fault is not "this server never saw it": a drained check carries the age it
   was first sent with, minutes stale by now, and timing it from that would
   let it replace a newer walkaround. The caller that files it again leaves
   the row alone instead. */
async function canonicalLookup(env, id) {
  if (!id) return { known: false, failed: false };
  try {
    const r = await env.DB.prepare("SELECT received FROM checks_in WHERE check_id=?")
      .bind(String(id)).first();
    if (r && Number(r.received)) return { known: true, at: Number(r.received) };
    return { known: false, failed: false };
  } catch (e) {
    return { known: false, failed: true };
  }
}

/* The rule as it stood before, for the one case where the column the new
   rule needs does not exist. writeCheckToday below falls back to it only when
   the database says so. With no column there are no check names to go stale,
   so the old rule is right there, if blunter. */
const CHECKS_TODAY_UPSERT_OLD =
  "INSERT INTO checks_today (reg, day, state, at, driver) VALUES (?,?,?,?,?) " +
  "ON CONFLICT(reg) DO UPDATE SET day=excluded.day, state=excluded.state, " +
  "at=excluded.at, driver=excluded.driver";

/* Written one statement at a time, never inside the sync's batch, so a
   fault here cannot cost the stops, the rota or the drivers.

   The full statement first, always. The old one only when the database
   answers that the column does not exist, which is the one case where it is
   right: with no column there are no names to go stale. Deciding once and
   caching the answer was the fault in the first version: one failed probe
   and an isolate wrote with the old statement for its whole life, leaving a
   row named after a check it no longer held, which a signature for that
   earlier check would then have lifted. */
/* A bus stopped by a check today. A check that is not confirmed by its
   driver's key cannot lift that: a coordinator lets the bus out instead
   (w2.64.0, audit). */
async function stopHolds(env, reg, day) {
  try {
    const r = await env.DB.prepare("SELECT day, state FROM checks_today WHERE reg=?").bind(reg).first();
    return !!(r && r.day === day && r.state === "stopped");
  } catch (e) { return false; }
}

/* Whether this server filed a check as not confirmed, and so, with
   allClear, an all-clear nobody confirmed. The sheet's copy of a check comes
   back on every sync, and a sheet from before v1.121.0 does not say. */
async function checkUnconfirmed(env, id, allClear) {
  if (!id) return false;
  try {
    const r = await env.DB.prepare("SELECT body, level FROM checks_in WHERE check_id=?").bind(String(id)).first();
    if (!r || JSON.parse(r.body).pinState !== "unconfirmed") return false;
    return !allClear || String(r.level || "ok") !== "stop";
  } catch (e) { return false; }
}

/* A stop beats an all-clear nobody confirmed, whichever was made first. A
   stop held on a phone with no signal arrives late; an unconfirmed "ok" that
   got here before it must not keep the bus on the road. Never the stop's own
   row: a coordinator's correction of that stands. */
async function dropUnconfirmedOk(env, reg, day, id) {
  try {
    const r = await env.DB.prepare("SELECT day, state, check_id FROM checks_today WHERE reg=?").bind(reg).first();
    if (!r || r.day !== day || r.state !== "ok" || !r.check_id || r.check_id === String(id || "")) return;
    if (!(await checkUnconfirmed(env, r.check_id, true))) return;
    await env.DB.prepare("DELETE FROM checks_today WHERE reg=? AND check_id=? AND state='ok'")
      .bind(reg, r.check_id).run();
  } catch (e) {}
}

async function writeCheckToday(env, reg, day, state, at, driver, id) {
  try {
    await env.DB.prepare(CHECKS_TODAY_UPSERT)
      .bind(reg, day, state, at, driver, String(id || "")).run();
  } catch (e) {
    if (!/no such column|has no column/i.test(String(e && e.message || e))) throw e;
    await env.DB.prepare(CHECKS_TODAY_UPSERT_OLD).bind(reg, day, state, at, driver).run();
  }
}

/* How long ago the phone says the check was made, by its own clock, which is
   good for a DURATION even when it is wrong about the time of day. Never
   negative, never more than a week. */
function checkAge(check) {
  const a = Number(check && check.age);
  if (!(a > 0)) return 0;
  return Math.min(a, 7 * 86400000);
}

let tripColsReady = false;

/* THE COLUMNS v1.71.0 ADDS, PUT THERE BY THE WORKER ITSELF.

   Same bargain as check_id in v1.70.0: a database built from schema.sql
   already has them, a live database gets them the first time it is asked to
   do something that needs them, and neither case has a console step. The
   isolate is only marked ready once the columns are SEEN to be there, so a
   failure is tried again on the next call rather than remembered as done. */
async function ensureTripCols(env) {
  if (tripColsReady) return;
  for (const sql of [
    "ALTER TABLE trip_events ADD COLUMN ended_by TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE stops ADD COLUMN lat REAL",
    "ALTER TABLE stops ADD COLUMN lng REAL",
    /* WHAT THIS PHONE WAS LAST TOLD, in minutes-to-your-stop.
       The threshold needs a number to compare against, and the tag cannot
       carry one: a tag is matched for equality, so a minute's drift would
       count as a change and the threshold would never hold anything back. */
    "ALTER TABLE push_subs ADD COLUMN last_eta INTEGER"
  ]) {
    try { await env.DB.prepare(sql).run(); } catch (e) { /* already there */ }
  }
  try {
    await env.DB.prepare("SELECT ended_by FROM trip_events LIMIT 1").all();
    await env.DB.prepare("SELECT lat, lng FROM stops LIMIT 1").all();
    await env.DB.prepare("SELECT last_eta FROM push_subs LIMIT 1").all();
    tripColsReady = true;
  } catch (e) { tripColsReady = false; }
}

/* Can this database hold a kerb. Asked rather than assumed, because the
   answer decides whether the timetable syncs at all: see handleSync. */
async function stopsHavePins(env) {
  try {
    await env.DB.prepare("SELECT lat, lng FROM stops LIMIT 1").all();
    return true;
  } catch (e) {
    return false;
  }
}

/* THE COLUMNS, AND THEN WHETHER THEY ARE ACTUALLY THERE.

   Deliberately NOT ensureTripCols. That one remembers, in a module-level
   flag, that it has already done its work — which is right for a Worker,
   where an isolate serves one database for its whole life, and wrong the
   moment it is not: a remembered yes cannot be checked, and the thing that
   went wrong on the day was precisely a column everybody assumed was there.

   Here the DATABASE is asked, every time, and the answer both decides and
   confirms. The ALTERs only run when the answer is no, so this costs one
   cheap read on every sync after the first and nothing else. */
async function ensureStopPins(env) {
  if (await stopsHavePins(env)) return true;
  for (const sql of ["ALTER TABLE stops ADD COLUMN lat REAL",
                     "ALTER TABLE stops ADD COLUMN lng REAL"]) {
    try { await env.DB.prepare(sql).run(); } catch (e) { /* already there, or refused */ }
  }
  return await stopsHavePins(env);
}

let checksInReady = false;
async function ensureChecksIn(env) {
  if (checksInReady) return;
  /* The column the rule above needs, added to a live database on first use.
     It fails harmlessly once it is there, which is every call after the
     first and every database built from schema.sql. The isolate is only
     marked ready once the column is seen to be there, so a failure is tried
     again on the next call rather than remembered. */
  try {
    await env.DB.prepare(
      "ALTER TABLE checks_today ADD COLUMN check_id TEXT NOT NULL DEFAULT ''").run();
  } catch (e) { /* already there */ }
  let hasColumn = false;
  try {
    await env.DB.prepare("SELECT check_id FROM checks_today LIMIT 1").all();
    hasColumn = true;
  } catch (e) { hasColumn = false; }
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS checks_in (" +
    "  id       INTEGER PRIMARY KEY AUTOINCREMENT," +
    "  check_id TEXT NOT NULL UNIQUE," +
    "  reg      TEXT NOT NULL DEFAULT ''," +
    "  day      TEXT NOT NULL DEFAULT ''," +
    "  level    TEXT NOT NULL DEFAULT 'ok'," +
    "  driver   TEXT NOT NULL DEFAULT ''," +
    "  received INTEGER NOT NULL," +
    "  body     TEXT NOT NULL," +
    "  synced   INTEGER NOT NULL DEFAULT 0)").run();
  await env.DB.prepare(
    "CREATE INDEX IF NOT EXISTS checks_in_sync ON checks_in(synced)").run();
  checksInReady = hasColumn;
}

/* ---- PHOTOS ON A REPORT, from w2.50.0 (Asim, 5 October 2026) -------------

   A Defect needs at least one photo and an Advisory may carry up to three,
   taken in the driver app as it reports the item. The phone shrinks each
   one to about 250 KB and a thumbnail of a few KB before it sends them, one
   at a time, after the check itself. They live here and nowhere else: not
   on the sheet, not in Drive, so a coordinator sees them in the coordinator
   app under his PIN and nobody needs the sheet. The sheet's Defects tab
   only counts them.

   Keyed by the check and the item's name, which is what a defect row on
   the sheet is keyed by too, so the coordinator's defect card finds its
   own. Kept while the defect is open, and for 26 weeks after the check
   otherwise, which is when the sheet archives a closed defect row. */
const PHOTO_MAX = 3;
const PHOTO_JPEG = "data:image/jpeg;base64,";
const PHOTO_CHARS = 1400000;
const THUMB_CHARS = 60000;
const PHOTO_KEEP_MS = 26 * 7 * 86400000;
let photosReady = false;
let photosPruned = 0;

async function ensurePhotos(env) {
  if (photosReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS photos (" +
    "id TEXT PRIMARY KEY, check_id TEXT NOT NULL, item TEXT NOT NULL, n INTEGER NOT NULL, " +
    "reg TEXT NOT NULL DEFAULT '', made INTEGER NOT NULL, thumb TEXT NOT NULL, data TEXT NOT NULL, " +
    "UNIQUE (check_id, item, n))").run();
  photosReady = true;
}

function photoOk(pic, max) {
  pic = String(pic || "");
  return pic.indexOf(PHOTO_JPEG) === 0 && pic.length > PHOTO_JPEG.length && pic.length <= max &&
    /^[A-Za-z0-9+/]+=*$/.test(pic.slice(PHOTO_JPEG.length));
}

async function handlePhoto(env, p) {
  if (!p || typeof p !== "object") return json({ ok: false, error: "no photo" });
  const id = String(p.id || "").trim();
  const checkId = String(p.checkId || "").trim();
  const item = String(p.item || "").trim();
  const n = Math.floor(Number(p.n));
  if (!/^[\w.-]{1,80}$/.test(id) || !checkId || checkId.length > 80 || !item || item.length > 80 ||
      !(n >= 1 && n <= PHOTO_MAX)) return json({ ok: false, error: "bad photo" });
  if (!photoOk(p.data, PHOTO_CHARS) || !photoOk(p.thumb, THUMB_CHARS)) {
    return json({ ok: false, error: "bad photo" });
  }
  await ensurePhotos(env);
  /* A ceiling, because the token is in config.js for anyone to read: a
     Sunday brings a handful, so 200 in a day is somebody filling the
     database, not drivers. */
  const day = await env.DB.prepare("SELECT COUNT(*) AS n FROM photos WHERE made > ?")
    .bind(Date.now() - 86400000).first();
  if (day && Number(day.n) >= 200) return json({ ok: false, error: "too many photos" });
  /* OR IGNORE: a phone that never heard the answer sends the same photo
     again, and the first copy stands. */
  await env.DB.prepare(
    "INSERT OR IGNORE INTO photos (id, check_id, item, n, reg, made, thumb, data) VALUES (?,?,?,?,?,?,?,?)"
  ).bind(id, checkId, item, n, String(p.reg || "").trim().slice(0, 12), Date.now(),
         String(p.thumb), String(p.data)).run();
  try { await prunePhotos(env); } catch (e) { /* the photo is in */ }
  return json({ ok: true });
}

function photoKey(checkId, item) {
  return String(checkId || "") + "|" + String(item || "").trim().toLowerCase();
}

/* Once a day at most, on the next photo in. Only with the coordinator's
   list of open defects to hand: without it nothing is cleared. */
async function prunePhotos(env, now) {
  if (!now && Date.now() - photosPruned < 86400000) return;
  const shelf = await cacheGet(env, "coord_shelf");
  if (!shelf || !Array.isArray(shelf.defects)) return;
  photosPruned = Date.now();
  const open = {};
  for (const d of await coordDefectsView(env)) open[photoKey(d.checkId, d.item)] = 1;
  const old = await env.DB.prepare("SELECT id, check_id, item FROM photos WHERE made < ?")
    .bind(Date.now() - PHOTO_KEEP_MS).all();
  const gone = ((old && old.results) || []).filter((r) => !open[photoKey(r.check_id, r.item)]);
  for (const r of gone) await env.DB.prepare("DELETE FROM photos WHERE id=?").bind(r.id).run();
}

/* Each open defect's photos, by id, in the order they were taken. */
async function attachPhotos(env, list) {
  if (!list.length) return;
  await ensurePhotos(env);
  const q = await env.DB.prepare("SELECT id, check_id, item, n FROM photos ORDER BY check_id, item, n").all();
  const by = {};
  for (const r of (q && q.results) || []) (by[photoKey(r.check_id, r.item)] = by[photoKey(r.check_id, r.item)] || []).push(r.id);
  for (const d of list) {
    const ids = by[photoKey(d.checkId, d.item)];
    if (ids) d.photos = ids;
  }
}

/* The coordinator's app asking for pictures: thumbnails for a card, or one
   photo in full. PIN checked by handleCoord before this is reached. */
async function coordPhotos(env, body) {
  const full = !!(body && body.full);
  const ids = (Array.isArray(body && body.ids) ? body.ids : [])
    .map((x) => String(x || "")).filter((x) => /^[\w.-]{1,80}$/.test(x)).slice(0, full ? 1 : 30);
  const photos = {};
  if (!ids.length) return { ok: true, photos };
  await ensurePhotos(env);
  const q = await env.DB.prepare(
    "SELECT id, " + (full ? "data" : "thumb") + " AS pic FROM photos WHERE id IN (" +
    ids.map(() => "?").join(",") + ")").bind(...ids).all();
  for (const r of (q && q.results) || []) photos[r.id] = r.pic;
  return { ok: true, photos };
}

/* sure: the driver's key came with it, or his name needs no PIN (w2.64.0).
   Left out by a caller inside this Worker, which is sure. */
async function handleCheck(env, check, sure) {
  if (!check || !check.id) return json({ ok: false, error: "no check" });
  await ensureChecksIn(env);

  const reg   = String(check.reg || "").trim();
  const level = String(check.level || "ok");
  const who   = String(check.driver || "").trim();
  const day   = londonKey(new Date());
  const now   = Date.now();
  /* WHEN THE WALKAROUND WAS DONE, by this server's clock. The phone says how
     long ago, which it can measure correctly even with its date set wrong,
     and that is taken off the time it arrived. A check held on a phone with
     no signal since last night is last night's check, and a check done
     before another one, and sent after it, is still the earlier of the two. */
  const made  = now - checkAge(check);

  /* OR IGNORE, not OR REPLACE. A phone that retries a send it never saw the
     answer to must not overwrite a row Apps Script is in the middle of
     filing, and the check id is made once on the handset, so the retry and
     the original are the same record by definition. */
  /* received holds the time the walkaround was MADE, as worked out above,
     because that is what every comparison with it needs. */
  await env.DB.prepare(
    "INSERT OR IGNORE INTO checks_in (check_id, reg, day, level, driver, received, body) " +
    "VALUES (?,?,?,?,?,?,?)"
  ).bind(String(check.id), reg, day, level, who, made, JSON.stringify(check)).run();
  try { await parkedFromCheck(env, check, made); } catch (e) {}

  /* The board, straight away. This used to be pushed by Apps Script AFTER it
     had written the tab, which meant a stopped bus was invisible to every
     other phone for as long as that write took.

     With the check's own first-seen time, so a retry of an old walkaround
     that lands after a newer one is refused by the statement rather than
     restating the old answer as today's. */
  /* Only a check made today speaks for today, and "made" is the server's
     reckoning above, never the phone's date. */
  const at = await canonicalAt(env, check.id, made);
  let stopHeld = false;
  if (reg && londonKey(new Date(at)) >= day) {
    const state = level === "stop" ? "stopped" : "ok";
    if (sure === false && state === "ok" && (await stopHolds(env, reg, day))) stopHeld = true;
    else {
      if (state === "stopped") await dropUnconfirmedOk(env, reg, day, check.id);
      await writeCheckToday(env, reg, day, state, at, who, check.id);
    }
  }

  return json({ ok: true, written: 1, unconfirmed: sure === false || undefined, stopHeld: stopHeld || undefined });
}

/* ==========================================================================
   PARKED MILEAGE, from w2.65.0
   ==========================================================================
   Asim, 16 Oct 2026: "the higher authorities have the authority to allow
   anybody use the bus for personal stuff during the week without
   necessarily telling me. So the only way I can eventually know that the
   bus was used is by spotting a difference in mileage."

   Each bus does the morning run, which this app follows, and an afternoon
   return it does not, back at church about half two or three. The walkaround
   reads the dashboard before the morning run, so the gap from one Sunday's
   walkaround to the next mixes the afternoon with the week. One more reading
   when the bus is put away after both runs takes the afternoon out: the next
   walkaround should then read the same, to the mile.

   Optional (his choice on 16 Oct): a 4pm notification finds the driver at
   home. Then, the same day: "it shouldn't be on everybody's page. It should
   be only on the page of the person on duty, the person who drove the bus
   that morning", gone once the Sunday is, and said in the notification that
   his run has ended (wakeRunEnded). So the driver app offers it on its first
   screen to that morning's driver of the bus, from the end of his run to
   the end of the Sunday; with no run recorded for the bus, to whoever did
   its walkaround, from noon. Each reading belongs to the walkaround it
   follows, by Check ID, so the sheet puts it on that walkaround's row; keyed
   again, it replaces the first. The comparison itself is made on the sheet,
   which has the history. */
let parkedReady = false;
async function ensureParked(env) {
  if (parkedReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS parked (" +
    "  id        INTEGER PRIMARY KEY AUTOINCREMENT," +
    "  check_id  TEXT NOT NULL UNIQUE," +
    "  reg       TEXT NOT NULL," +
    "  miles     INTEGER NOT NULL," +
    "  driver    TEXT NOT NULL DEFAULT ''," +
    "  made      INTEGER NOT NULL," +
    "  got       INTEGER NOT NULL DEFAULT 0," +
    "  confirmed INTEGER NOT NULL DEFAULT 0," +
    "  synced    INTEGER NOT NULL DEFAULT 0," +
    "  fuel      TEXT NOT NULL DEFAULT ''," +
    "  src       TEXT NOT NULL DEFAULT '')").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS parked_sync ON parked(synced)").run();
  /* From w2.91.0: the fuel gauge as the bus was put away ("1/2 tank"). */
  try { await env.DB.prepare("ALTER TABLE parked ADD COLUMN fuel TEXT NOT NULL DEFAULT ''").run(); } catch (e) {}
  /* From w2.94.0: who it came from when not the driver. "coord", keyed by a
     coordinator (driver then holds the coordinator's name); "check", taken
     from the bus's next walkaround because nobody keyed it. */
  try { await env.DB.prepare("ALTER TABLE parked ADD COLUMN src TEXT NOT NULL DEFAULT ''").run(); } catch (e) {}
  parkedReady = true;
}

/* The most a bus could do between its walkaround and being put away. The
   same figure the driver app calls a large jump on a walkaround. */
const PARKED_MAX_MILES = 1500;
const PARKED_FROM = "12:00";
/* Keyed with no signal, a reading comes when the phone next has some, with
   the time it was keyed. Taken as at that time for up to a week, while the
   walkaround it follows is still the bus's newest. */
const PARKED_LATE_MS = 7 * 86400000;

/* Today's real runs, by bus: who drove it and when the run ended (0 while
   it is still going). The latest run on a route is the one tripState gives. */
async function runsByBus(env, day) {
  const out = {};
  let routes = [];
  try { routes = routeNames(pickupsAndArrivals(await getStops(env))); } catch (e) { return out; }
  for (const route of routes) {
    let t = null;
    try { t = await tripState(env, day, route); } catch (e) { continue; }
    if (!t || !t.trip || !t.started || !(t.reg0 || t.reg)) continue;
    out[String(t.reg0 || t.reg).trim().toUpperCase()] = { driver: String(t.driver || ""), ended: Number(t.ended) || 0, route };
  }
  return out;
}

/* The buses a parked reading may be keyed for now: each one whose newest
   walkaround was made today, a Sunday, once its morning run has ended (from
   noon when no run was recorded for it), to the end of the day. With the
   walkaround's reading, the one person it is for, and any parked reading
   already keyed after it.
   wide, from w2.94.0, for a coordinator keying it later: also a bus whose
   newest walkaround was made on an earlier Sunday this past week, while it
   is still the newest. */
async function parkedOpen(env, now, wide) {
  const out = await parkedOpenSunday(env, now, wide);
  /* EVERY PLANNED EVENT ENDS AS A SUNDAY DOES (w2.223.0, Asim, 31 Dec 2026):
     parked mileage and fuel, not Bus used. */
  try {
    for (const e of await parkedOpenEvents(env, Number(now) || Date.now())) {
      if (!out.some((o) => o.checkId === e.checkId || (o.reg === e.reg && o.day === e.day))) out.push(e);
    }
  } catch (e) {}
  return out;
}

/* A PLANNED EVENT'S BUSES (w2.223.0, Asim, 31 Dec 2026: "the app must always
   work the same way, whether it is a special event or a regular Sunday").
   Each bus whose run that night has ended (a journey: once it is back at
   Church), from then until six hours after the event ends, for the driver
   holding the run. Kept against that day's walkaround of the bus, as on a
   Sunday; an event with no walkaround against its own mark "ev-<day>-<reg>",
   measured from the mileage keyed at Start trip, and filed on the Vehicle
   Log as Parked mileage. Not once Bus used for that bus and day is in. */
const EV_PARK_KEEP_MS = 6 * 3600000;
/* An event whose run may still be handed over (w2.223.0): from its start
   until six hours after its end, as a Sunday's runs stay handable until its
   parked mileage is in. Not a journey (no run). */
function evHandSp(key, at) {
  const t = at || Date.now();
  return specialList().find((sp) => sp && sp.key && (!key || sp.key === key) && !isJourney(sp) &&
    t >= specialStart(sp).getTime() && specialEnd(sp) && t < specialEnd(sp).getTime() + EV_PARK_KEEP_MS) || null;
}
function evHandKeys(at) {
  const t = at || Date.now();
  return specialList().filter((sp) => sp && sp.key && evHandSp(sp.key, t)).map((sp) => sp.key);
}
const evParkId = (key, reg) => "ev-" + key + "-" + String(reg || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
async function eventLegs(env, sp, at) {
  const legs = [];
  const end = specialEnd(sp);
  if (isJourney(sp)) {
    if (!end || at < end.getTime()) return legs;
    const stops = pickupsAndArrivals(await nightStops(env, sp, { noPlan: true }));
    let buses = [], row = null;
    try { buses = await getBuses(env); row = await getRotaRow(env, sp.key); } catch (e) {}
    for (const rt of ["North", "South"]) {
      if (routeCancelled({ status: sp.status || "" }, rt)) continue;
      const who = String((rt === "North" ? sp.north : sp.south) || "").trim();
      if (!who) continue;
      if (rt === "South" && !(await routeBooked(env, sp.key, rt, stops))) continue;
      let reg = "";
      try { reg = (await busFor(env, sp.key, rt, buses, row)).reg || ""; } catch (e) {}
      if (reg) legs.push({ route: rt, driver: who, reg: String(reg).trim().toUpperCase(), ended: end.getTime() });
    }
    return legs;
  }
  for (const rt of ["North", "South"]) {
    let t = null;
    try { t = await tripState(env, sp.key, rt, "latest"); } catch (e) { continue; }
    if (!t || !t.trip || !t.started || !t.ended || !t.driver) continue;
    const reg = String(t.reg0 || t.reg || "").trim().toUpperCase();
    if (reg) legs.push({ route: rt, driver: String(t.driver), reg, ended: Number(t.ended) || 0 });
  }
  return legs;
}
async function parkedOpenEvents(env, at) {
  const out = [];
  const list = specialList().filter((sp) => {
    if (!sp || !sp.key || String(sp.status || "") === "Cancelled/declined") return false;
    const end = specialEnd(sp), st = specialStart(sp);
    if (!end || at >= end.getTime() + EV_PARK_KEEP_MS) return false;
    return !(st && at < st.getTime());
  });
  if (!list.length) return out;
  await ensureChecksIn(env);
  await ensureParked(env);
  for (const sp of list) {
    for (const leg of await eventLegs(env, sp, at)) {
      if (await usedSavedFor(env, sp.key, leg.reg)) continue;
      /* That day's walkaround of the bus, still its newest. */
      const c = await env.DB.prepare(
        "SELECT check_id, received, body FROM checks_in WHERE upper(reg)=? ORDER BY received DESC, id DESC LIMIT 1").bind(leg.reg).first();
      let checkId = "", miles = 0;
      if (c && londonKey(new Date(Number(c.received))) === sp.key) {
        checkId = String(c.check_id);
        try { miles = Math.round(Number(JSON.parse(c.body).miles)) || 0; } catch (e) {}
      } else {
        checkId = evParkId(sp.key, leg.reg);
        try { const held = (await cacheGet(env, "sptaken|" + sp.key)) || {}; miles = Math.round(Number((held[leg.reg] || {}).miles)) || 0; } catch (e) {}
      }
      const p = await env.DB.prepare(
        "SELECT miles, fuel, driver, made, src FROM parked WHERE check_id=?").bind(checkId).first();
      out.push({ reg: leg.reg, checkId, day: sp.key, miles, ended: leg.ended, driver: leg.driver,
                 event: String(sp.name || ""), end: specialEnd(sp).getTime(),
                 parked: p ? { miles: Number(p.miles), fuel: String(p.fuel || ""), driver: String(p.driver || ""), at: Number(p.made),
                               src: String(p.src || "") } : null });
    }
  }
  return out;
}

async function parkedOpenSunday(env, now, wide) {
  const at = Number(now) || Date.now();
  const today = new Date(at);
  /* Sundays only (w2.172.0, Asim, 27 Dec 2026: a special event's night
     is a Bus used, not a Sunday morning; see wakeUsedAsk). */
  const sunday = londonParts(today).dow === 0;
  if (!wide && !sunday) return [];
  const day = londonKey(today);
  await ensureChecksIn(env);
  await ensureParked(env);
  const q = await env.DB.prepare(
    "SELECT check_id, reg, driver, received, body FROM checks_in WHERE received > ? ORDER BY received, id")
    .bind(at - (wide ? 8 : 2) * 86400000).all();
  const newest = {};
  for (const r of (q.results || [])) {
    const reg = String(r.reg || "").trim().toUpperCase();
    if (reg) newest[reg] = r;
  }
  const dayOf = (reg) => londonKey(new Date(Number(newest[reg].received)));
  const regs = Object.keys(newest).filter((reg) => dayOf(reg) === day ||
    (wide && at - Number(newest[reg].received) < 7 * 86400000 && londonParts(new Date(Number(newest[reg].received))).dow === 0)).sort();
  if (!regs.length) return [];
  const runs = sunday ? await runsByBus(env, day) : {};
  const noon = londonMoment(day, PARKED_FROM);
  const out = [];
  for (const reg of regs) {
    const r = newest[reg], run = dayOf(reg) === day ? runs[reg] : null;
    if (dayOf(reg) === day && (run ? !run.ended : (!noon || at < noon.getTime()))) continue;
    let miles = 0;
    try { miles = Math.round(Number(JSON.parse(r.body).miles)) || 0; } catch (e) {}
    const p = await env.DB.prepare(
      "SELECT miles, fuel, driver, made, src FROM parked WHERE check_id=?").bind(String(r.check_id)).first();
    out.push({ reg, checkId: String(r.check_id), day: dayOf(reg), miles, ended: run ? run.ended : 0,
               driver: run && run.driver ? run.driver : String(r.driver || ""),
               parked: p ? { miles: Number(p.miles), fuel: String(p.fuel || ""), driver: String(p.driver || ""), at: Number(p.made),
                             src: String(p.src || "") } : null });
  }
  return out;
}

/* The newest parked reading for each bus, while the walkaround it follows is
   still that bus's newest here. For the driver app's next walkaround, ahead
   of the sheet's copy. */
async function parkedLatest(env) {
  await ensureChecksIn(env);
  await ensureParked(env);
  const q = await env.DB.prepare(
    "SELECT p.check_id, p.reg, p.miles, p.fuel, p.driver, p.made, c.received FROM parked p " +
    "JOIN checks_in c ON c.check_id = p.check_id " +
    "WHERE NOT EXISTS (SELECT 1 FROM checks_in n WHERE upper(n.reg) = upper(p.reg) AND n.received > c.received)").all();
  const out = {};
  for (const r of (q.results || [])) {
    const reg = String(r.reg || "").trim().toUpperCase();
    const when = new Date(Number(r.made));
    out[reg] = { miles: Number(r.miles), fuel: String(r.fuel || ""), driver: String(r.driver || ""), checkId: String(r.check_id),
                 at: Number(r.made), date: londonKey(when), time: londonHHMM(when) };
  }
  /* BUS USED SINCE, from w2.110.0: a weekday trip recorded after the bus's
     newest walkaround is what the next one is measured from. */
  try {
    const nq = await env.DB.prepare(
      "SELECT upper(reg) AS reg, check_id, max(received) AS received FROM checks_in GROUP BY upper(reg)").all();
    const newest = {};
    for (const r of (nq.results || [])) newest[String(r.reg || "").trim()] = { checkId: String(r.check_id), at: Number(r.received) };
    const { log } = await coordVehiclesView(env);
    for (const reg0 of Object.keys(log)) {
      const reg = String(reg0).trim().toUpperCase(), n = newest[reg];
      if (!n) continue;
      let best = null;
      for (const x of log[reg0] || []) {
        if (x.what !== "Bus used" || x.correctedBy || x.status === "Withdrawn" || !Number(x.miles)) continue;
        if (!(Number(x.recorded) > n.at)) continue;
        if (!best || Number(x.recorded) > Number(best.recorded)) best = x;
      }
      if (!best || (out[reg] && Number(out[reg].at) > Number(best.recorded))) continue;
      out[reg] = { miles: Number(best.miles), fuel: String(best.fuel || ""), driver: String(best.drove || best.by || ""),
                   checkId: n.checkId, at: Number(best.recorded), date: best.done || londonKey(new Date(Number(best.recorded))),
                   time: "", used: true };
    }
  } catch (e) {}
  return out;
}

/* sure: what driverSureOf said, already known to be one of the yeses. */
async function handleParked(env, p, sure) {
  const reg = String((p && p.reg) || "").trim().toUpperCase();
  const checkId = String((p && p.checkId) || "").trim();
  const who = String((p && p.driver) || "").trim().slice(0, 80);
  const raw = String((p && p.miles) === undefined || p.miles === null ? "" : p.miles).replace(/[,\s]/g, "");
  if (!/^\d{1,7}$/.test(raw)) return { ok: false, error: "number" };
  const miles = Number(raw);
  const fuel = FUEL_WORDS.indexOf(String((p && p.fuel) || "")) !== -1 ? String(p.fuel) : "";
  const now = Date.now();
  const told = Math.round(Number(p && p.made) || 0);
  const made = told > 0 && told <= now && now - told <= PARKED_LATE_MS ? told : now;
  const open = (await parkedOpen(env, made)).filter((o) => o.reg === reg && o.checkId === checkId)[0];
  if (!open) return { ok: false, error: "closed" };
  /* Only the morning's driver of the bus. */
  if (!sameName(open.driver, who)) return { ok: false, error: "not yours", driver: open.driver };
  if (open.miles && miles < open.miles) return { ok: false, error: "lower", walkaround: open.miles };
  if (open.miles && miles - open.miles > PARKED_MAX_MILES) return { ok: false, error: "jump", walkaround: open.miles };
  /* The same reading again, its answer lost on a weak signal, changes
     nothing and is not told twice. One keyed earlier than the reading kept,
     arriving later from a phone that had no signal, does not replace it:
     either way the phone is given the reading kept, and drops its copy. */
  const kept = async () => env.DB.prepare(
    "SELECT miles, fuel, driver, made, got FROM parked WHERE check_id=?").bind(checkId).first();
  const was = await kept();
  const said = (r) => ({ reg, checkId, miles: Number(r.miles), fuel: String(r.fuel || ""), driver: String(r.driver || ""),
                         at: Number(r.made), got: Number(r.got) });
  if (was && (Number(was.made) > made || (Number(was.miles) === miles && Number(was.made) === made))) {
    return { ok: true, again: true, parked: said(was) };
  }
  await env.DB.prepare(
    "INSERT INTO parked (check_id, reg, miles, fuel, driver, made, got, confirmed, synced) VALUES (?,?,?,?,?,?,?,?,0) " +
    "ON CONFLICT(check_id) DO UPDATE SET miles=excluded.miles, fuel=excluded.fuel, driver=excluded.driver, " +
    "made=excluded.made, got=excluded.got, confirmed=excluded.confirmed, synced=0 " +
    "WHERE excluded.made >= parked.made")
    .bind(checkId, reg, miles, fuel, who, made, now, sure === "key" ? 1 : 0).run();
  const is = await kept();
  if (is && (Number(is.made) !== made || Number(is.miles) !== miles)) return { ok: true, again: true, parked: said(is) };
  /* An event with no walkaround (w2.223.0): no Checks row to hold it, so the
     Vehicle Log has it, as Parked mileage. One row for each reading keyed. */
  if (checkId.indexOf("ev-") === 0) {
    try {
      const id = "evpark-" + checkId + "-" + made;
      const body = { logId: "L-" + id, reg: open.reg, what: "Parked mileage", status: "Done", moves: false,
                     done: open.day, bookedFor: "", was: "", early: null, next: "", how: "", given: "", miles: miles, garage: "",
                     cost: null, defects: [], defectNames: [], notes: String(open.event || ""), fuel: fuel,
                     boughtBy: "", paidBy: "", litres: null, drove: who, taken: open.miles || null, source: "Driver App" };
      await env.DB.prepare("INSERT OR IGNORE INTO coord_actions (id, kind, sunday, body, by_name, made, words) VALUES (?,?,?,?,?,?,?)")
        .bind(id, "vlog", "", JSON.stringify(body), who, now,
              open.reg + ": parked " + milesSaid(miles) + (fuel ? ", fuel " + fuel : "") + ", " + String(open.event || "") + " " + shortDay(open.day) + ".").run();
    } catch (e) {}
  }
  return { ok: true, parked: { reg, checkId, miles, fuel, driver: who, at: made, got: now } };
}

/* KEYED BY A COORDINATOR, from w2.94.0 (Asim, 16 Nov 2026, after the South
   bus's parked reading never came on 15 Nov). For a bus whose newest
   walkaround was on a Sunday this past week, while it is still the newest:
   the same checks as the driver's, under the coordinator's own name. It
   replaces one the driver keyed. Nobody is told. */
async function actParked(env, me, act) {
  const reg = String((act && act.reg) || "").trim().toUpperCase();
  const checkId = String((act && act.checkId) || "").trim();
  const raw = String((act && act.miles) === undefined || act.miles === null ? "" : act.miles).replace(/[,\s]/g, "");
  if (!/^\d{1,7}$/.test(raw)) return { ok: false, error: "Mileage needed." };
  const miles = Number(raw);
  const fuel = FUEL_WORDS.indexOf(String((act && act.fuel) || "")) !== -1 ? String(act.fuel) : "";
  if (!fuel) return { ok: false, error: "Fuel needed." };
  const open = (await parkedOpen(env, Date.now(), true)).filter((o) => o.reg === reg && (!checkId || o.checkId === checkId))[0];
  if (!open) return { ok: false, error: reg + ": no walkaround to key it for." };
  if (open.miles && miles < open.miles) return { ok: false, error: "Lower than the walkaround's " + milesSaid(open.miles) + "." };
  if (open.miles && miles - open.miles > PARKED_MAX_MILES)
    return { ok: false, error: milesSaid(miles - open.miles) + " more than the walkaround's " + milesSaid(open.miles) + "." };
  const now = Date.now();
  return { ok: true, local: "applied", sunday: open.day,
           body: { reg, checkId: open.checkId, miles, fuel },
           words: reg + ": parked " + milesSaid(miles) + ", fuel " + fuel + ".",
           stmts: [env.DB.prepare(
             "INSERT INTO parked (check_id, reg, miles, fuel, driver, made, got, confirmed, synced, src) VALUES (?,?,?,?,?,?,?,1,0,'coord') " +
             "ON CONFLICT(check_id) DO UPDATE SET miles=excluded.miles, fuel=excluded.fuel, driver=excluded.driver, " +
             "made=excluded.made, got=excluded.got, confirmed=1, synced=0, src='coord'")
             .bind(open.checkId, reg, miles, fuel, me.name, now, now)] };
}

/* THE NEXT WALKAROUND STANDS IN, from w2.94.0 (Asim, 16 Nov 2026). A bus
   whose Sunday walkaround had no parked reading by the time its next one
   comes gets that one's mileage and fuel, marked as taken from the check.
   The sheet still says Not reported in Since parked: the week's miles are
   in it. */
async function parkedFromCheck(env, check, made) {
  const reg = String((check && check.reg) || "").trim().toUpperCase();
  const miles = Math.round(Number(String((check && check.miles) || "").replace(/[,\s]/g, ""))) || 0;
  if (!reg || !miles) return;
  await ensureParked(env);
  const prev = await env.DB.prepare(
    "SELECT check_id, received, body FROM checks_in WHERE upper(reg)=? AND received < ? AND check_id<>? ORDER BY received DESC, id DESC LIMIT 1")
    .bind(reg, made, String(check.id)).first();
  if (!prev) return;
  const was = new Date(Number(prev.received));
  if (londonParts(was).dow !== 0 || londonKey(was) === londonKey(new Date(made))) return;
  if (made - Number(prev.received) > 14 * 86400000) return;
  let pm = 0;
  try { pm = Math.round(Number(JSON.parse(prev.body).miles)) || 0; } catch (e) {}
  if (pm && (miles < pm || miles - pm > PARKED_MAX_MILES)) return;
  const fuel = FUEL_WORDS.indexOf(String(check.fuel || "")) !== -1 ? String(check.fuel) : "";
  await env.DB.prepare(
    "INSERT OR IGNORE INTO parked (check_id, reg, miles, fuel, driver, made, got, confirmed, synced, src) VALUES (?,?,?,?,'',?,?,0,0,'check')")
    .bind(String(prev.check_id), reg, miles, fuel, made, Date.now()).run();
}

/* A PARKED READING CORRECTED ON THE SHEET, from w2.66.0 (wrap up audit).
   { edits: [{ checkId, reg, miles }] }: miles a number puts it right here
   too, so the driver app measures the next walkaround from it; "" takes it
   away. Marked as the sheet's own, so no drain writes it back over the cell,
   and nobody is told it was received. Who keyed it and when stay as they
   were; one put in for a walkaround that had none is the sheet's. */
async function handleSheetParked(env, body) {
  const edits = Array.isArray(body && body.edits) ? body.edits.slice(0, 50) : [];
  await ensureParked(env);
  const results = [];
  for (const e of edits) {
    const checkId = String((e && e.checkId) || "").trim();
    const reg = String((e && e.reg) || "").trim().toUpperCase();
    const m = e ? e.miles : undefined;
    const raw = (m === undefined || m === null ? "" : String(m)).replace(/[,\s]/g, "");
    if (!checkId) { results.push({ checkId, applied: false, why: "no id" }); continue; }
    if (raw === "") {
      await env.DB.prepare("DELETE FROM parked WHERE check_id=?").bind(checkId).run();
      results.push({ checkId, applied: true });
      continue;
    }
    if (!/^\d{1,7}$/.test(raw) || !reg) { results.push({ checkId, applied: false, why: "not a number" }); continue; }
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO parked (check_id, reg, miles, driver, made, got, confirmed, synced) VALUES (?,?,?,'',?,?,0,1) " +
      "ON CONFLICT(check_id) DO UPDATE SET miles=excluded.miles, synced=1")
      .bind(checkId, reg, Number(raw), now, now).run();
    results.push({ checkId, applied: true });
  }
  return json({ ok: true, results });
}

/* RECEIVED, told to the driver who keyed it, from w2.65.0. Asim, 16 Oct:
   "at best give him a notification that mileage has been submitted". Most
   of all for one keyed with no signal, which goes when the phone next has
   some. The coordinators have their copy, as of every push. */
const PARKED_TOLD_MS = 10 * 60000;
const milesSaid = (n) => String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
async function tellParked(env, pk) {
  try {
    const r = await wake(env, await driverWakeSubs(env, pk.driver),
                         "parkok|" + londonKey(new Date(pk.at)) + "|" + pk.reg + "|" + pk.got);
    await trail(env, { once: "d|parkok|" + pk.checkId + "|" + pk.got, title: pk.reg + ": Parked mileage received",
                       body: milesSaid(pk.miles) + ", keyed by " + pk.driver + " at " + londonHHMM(new Date(pk.at)) +
                             ". To " + pk.driver + ": " + trailPhones(r) + ".",
                       not: [pk.driver] });
  } catch (e) {}
}

/* THE 2PM REMINDER, from w2.65.0. Asim, 16 Oct: "From my experience, 2
   p.m. will be a good time", as the afternoon run sets off. Not in the half
   hour after his Trip ended, which said the same.
   From w2.94.0 (Asim, 16 Nov 2026, after the South bus's parked reading
   never came on 15 Nov): again every quarter of an hour (half hour since w2.205.0, below),
   while the reading is still to be keyed, and
   nothing after 15:00: "after 3 o'clock, the alert should stop". Each one
   only in the ten minutes after its time, so a Worker that was down does
   not send a late one. The coordinators' Alerts list has the first. */
/* Every half hour (w2.205.0, Asim, 29 Dec 2026: "every 15 minutes ... is
   perhaps too much. Maybe every 30 minutes is fine"): 14:00, 14:30, 15:00. */
const PARKED_ASK_TIMES = ["14:00", "14:30", "15:00"];
const PARKED_ASK_LATE_MS = 10 * 60000;
async function wakeParkAsk(env) {
  const now = new Date();
  if (londonParts(now).dow !== 0) return 0;
  const day = londonKey(now);
  let slot = "";
  for (const t of PARKED_ASK_TIMES) {
    const m = londonMoment(day, t);
    if (m && now >= m && now.getTime() - m.getTime() < PARKED_ASK_LATE_MS) slot = t;
  }
  if (!slot) return 0;
  /* One reminder for each driver, naming every bus still owed by him. */
  const due = {};
  for (const o of await parkedOpen(env, now.getTime())) {
    if (o.parked || !o.driver) continue;
    if (o.ended && now.getTime() - Number(o.ended) < RUN_ENDED_TELL_MS) continue;
    const once = await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
      .bind("parkask:" + o.checkId + "@" + slot, JSON.stringify({ at: now.getTime(), driver: o.driver })).run();
    if (once && once.meta && typeof once.meta.changes === "number" && once.meta.changes === 0) continue;
    /* The mark parkedWordsFor reads: asked at least once. */
    await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
      .bind("parkask:" + o.checkId, JSON.stringify({ at: now.getTime(), driver: o.driver })).run();
    const who = String(o.driver).trim().toLowerCase();
    (due[who] = due[who] || { driver: o.driver, regs: [], marks: [] }).regs.push(o.reg);
    due[who].marks.push("parkask:" + o.checkId + "@" + slot);
  }
  let n = 0;
  for (const who of Object.keys(due)) {
    const d = due[who], buses = andList(d.regs);
    const subs = await driverWakeSubs(env, d.driver);
    let r = 0;
    try { r = await wake(env, subs, "parkask|" + day + "|" + buses + "|" + slot); }
    catch (e) { r = 0; }
    /* Reached no phone (w2.120.0): asked again on the next sweep. */
    if (subs.length && !r) { for (const k of d.marks) await onceUndo(env, k); continue; }
    n += r;
    await trail(env, { once: "d|parkask|" + day + "|" + buses, title: buses + ": Parked mileage not received",
                       body: "To " + d.driver + ": " + trailPhones(r) + ".", not: [d.driver] });
  }
  return n;
}
/* RECORD BUS USED (w2.172.0, Asim, 27 Dec 2026: a special event's night
   "won't be treated as a Sunday morning situation. It will only be a
   bus-used kind of situation, but with booked passengers and stops"). At
   00:00, as everything ends, each driver who drove a run that night is
   reminded once to record Bus used for the bus, unless a Bus used for that
   bus on that day is already on the Vehicle Log. */
/* WHEN BUS USED IS ASKED (w2.194.0, Asim, 28 Dec 2026: "on the clock and
   30 minutes after. Anything outside that is not necessary"). At its end
   (Event ends, 00:00 when none is set; a journey's Back at Church), and
   once more 30 minutes later while Bus used is still not on the Vehicle Log. */
/* The words (w2.205.0, Asim, 29 Dec 2026: "the notification should say
   record bus used after drop-offs"). Sent when it was, at the end and 30
   minutes later: how long the drop-offs take is not known. */
const USED_ASK_TITLE = "Record Bus used after drop-offs";
const USED_ASK_AGAIN_MS = 30 * 60000;
const USED_ASK_FIRST_LATE_MS = 20 * 60000, USED_ASK_AGAIN_LATE_MS = 2 * 3600000;
async function wakeUsedAsk(env) {
  /* Parked mileage instead (w2.223.0, Asim, 31 Dec 2026): a planned event
     ends as a Sunday does. Bus used stays for unplanned use. */
  return await wakeEventParkAsk(env);
}
/* "Parked mileage not received", as on a Sunday, at the event's end and 30
   minutes later, to the driver holding the run, while it is still to key.
   Late, not lost: the first up to 20 minutes late, the second two hours. */
/* Bus used for that bus on that day is on the Vehicle Log (w2.223.0). */
async function usedSavedFor(env, key, reg0) {
  const reg = String(reg0 || "").trim().toUpperCase();
  if (!reg) return false;
  let log = {};
  try { log = (await coordVehiclesView(env)).log || {}; } catch (e) { return false; }
  return Object.keys(log).some((r) => String(r).trim().toUpperCase() === reg &&
    (log[r] || []).some((x) => x.what === "Bus used" && !x.correctedBy && x.status !== "Withdrawn" && x.done === key));
}
async function wakeEventParkAsk(env) {
  const now = Date.now();
  let open = [];
  try { open = (await parkedOpenEvents(env, now)).filter((o) => !o.parked && o.driver); } catch (e) { return 0; }
  const due = {};
  for (const o of open) {
    for (const [lag, slot, late] of [[0, "end", USED_ASK_FIRST_LATE_MS], [USED_ASK_AGAIN_MS, "end30", USED_ASK_AGAIN_LATE_MS]]) {
      const at = Number(o.end) + lag;
      if (now < at || now - at >= late) continue;
      const once = await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
        .bind("parkask:" + o.checkId + "@" + slot, JSON.stringify({ at: now, driver: o.driver })).run();
      if (once && once.meta && typeof once.meta.changes === "number" && once.meta.changes === 0) continue;
      await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
        .bind("parkask:" + o.checkId, JSON.stringify({ at: now, driver: o.driver })).run();
      const who = String(o.driver).trim().toLowerCase();
      const d = (due[who] = due[who] || { driver: o.driver, regs: [], day: o.day, slot, event: o.event });
      if (d.regs.indexOf(o.reg) === -1) d.regs.push(o.reg);
    }
  }
  let n = 0;
  for (const who of Object.keys(due)) {
    const d = due[who], buses = andList(d.regs);
    const subs = await driverWakeSubs(env, d.driver);
    let r = 0;
    try { r = await wake(env, subs, "parkask|" + d.day + "|" + buses + "|" + d.slot); } catch (e) { r = 0; }
    n += r;
    let mailed = false;
    if (!r) {
      try {
        const msg = coordAlertOf({ id: "evpark-" + d.day + "-" + d.regs.join("-").replace(/[^A-Z0-9-]/g, "") + "-" + d.slot, kind: "change",
                                   title: "Parked mileage not received", body: buses + ", " + d.event + " " + shortDay(d.day) + "." });
        if (msg) { await contactMail(env, { name: "Minibus" }, msg, [d.driver]); mailed = true; }
      } catch (e) {}
    }
    await trail(env, { once: "d|parkask|" + d.day + "|" + buses + "|" + d.slot, title: buses + ": Parked mileage not received",
                       body: d.event + ", " + shortDay(d.day) + ". To " + d.driver + ": " + (mailed ? "by email" : trailPhones(r)) + ".",
                       not: [d.driver] });
  }
  return n;
}

/* REMEMBER YOUR BUS (w2.194.0, Asim, 28 Dec 2026: "Remember your bus
   immediately after service. I think that should apply to everything").
   At the service's end, every phone with a seat going home is told once:
   a Sunday at 13:00 (standard Sundays finish at roughly 1 p.m.), everyone
   booked on a route whose bus went out; a special event at its end
   (Event ends, else 00:00), only those who asked for the drop-off. Not a
   journey: its end is the bus back at Church. */
const SUNDAY_SERVICE_ENDS = "13:00";
/* Up to 30 minutes late (w2.198.0, resilience pass on PR 303, Asim: "Go"):
   a server stopped for ten minutes at service end lost it. */
const AFTER_LATE_MS = 30 * 60000;
async function wakeAfterService(env) {
  const now = Date.now();
  const today = londonKey(new Date(now));
  const jobs = [];
  if (isSundayKey(today)) {
    const at = londonMoment(today, SUNDAY_SERVICE_ENDS);
    if (at && now >= at.getTime() && now - at.getTime() < AFTER_LATE_MS) jobs.push({ key: today, sp: null });
  }
  for (const sp of specialList()) {
    if (!sp || !sp.key || isJourney(sp) || String(sp.status || "") === "Cancelled/declined") continue;
    const e = specialEnd(sp);
    if (e && now >= e.getTime() && now - e.getTime() < AFTER_LATE_MS) jobs.push({ key: sp.key, sp });
  }
  let n = 0;
  for (const job of jobs) {
    const key = job.key, sp = job.sp;
    const stops = sp ? pickupsAndArrivals(await nightStops(env, sp)) : pickupsAndArrivals(await getStops(env, key, { noSplit: true }));
    let row = null;
    try { row = await getRotaRow(env, key); } catch (e) {}
    const homes = sp ? await specialHomes(env, key) : null;
    const rows = await liveBookings(env, key);
    const routeOf = {};
    for (const s of stops) routeOf[s.id] = baseRoute(s.route);
    for (const rt of routeNames(stops)) {
      if (routeCancelled(row, rt)) continue;
      /* Only a bus that went out takes anybody home. */
      let t = null;
      try { t = await tripState(env, key, rt, "latest"); } catch (e) {}
      if (!t || !t.started) continue;
      const mark = "afterask|" + key + "|" + rt;
      const once = await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
        .bind(mark, JSON.stringify({ at: now })).run();
      if (once && once.meta && typeof once.meta.changes === "number" && once.meta.changes === 0) continue;
      const subs = [], seen = {}, empty = {};
      try {
        /* Every run of the day, not only this route's (w2.197.0, audit PR
           1-302): a stop moved to the other route for one Sunday is marked
           on that route's run. Stop ids are one per stop on both routes. */
        const q = await env.DB.prepare("SELECT event, stop_id FROM trip_events WHERE sunday=? AND status<>'Undone'")
          .bind(key).all();
        const got = {};
        for (const e of (q.results || [])) {
          const ev = String(e.event || "").toLowerCase();
          if (TAP_EMPTY.indexOf(ev) !== -1) empty[e.stop_id] = 1;
          if (TAP_PICKED.indexOf(ev) !== -1) got[e.stop_id] = 1;
        }
        for (const id of Object.keys(got)) delete empty[id];
      } catch (e) {}
      for (const b of rows) {
        if (!(Number(b.seats) > 0)) continue;
        /* The bus home is the booking's own route, even when its stop was
           moved to the other route's bus for this Sunday (w2.195.0, audit of
           PR 300: it was told both buses). */
        if ((baseRoute(b.route) || routeOf[b.stopId]) !== rt) continue;
        if (homes && homes[String(b.row)] !== true) continue;
        /* Not a stop marked Nobody there (w2.196.0, audit PR 1-301, Asim: yes).
           A special's drop-off is booked on its own and is still told
           (w2.197.0, audit PR 1-302, Asim: "Do all"): a passenger who got a
           lift to Church may still be going home on the bus. */
        if (empty[b.stopId] && !homes) continue;
        const found = b.pid ? await subsWhere(env, "role='passenger' AND pid=?", [b.pid])
                    : b.device ? await subsWhere(env, "role='passenger' AND ref=?", [b.device]) : [];
        for (const x of found) if (!seen[x.id]) { seen[x.id] = 1; subs.push(x); }
      }
      if (!subs.length) continue;
      let r = 0;
      try { r = await wake(env, subs, "after|" + key + "|" + rt, { route: rt }); } catch (e) { r = 0; }
      n += r;
      await trail(env, { once: "p|after|" + key + "|" + rt, title: rt + ": Remember your bus",
                         body: (sp ? String(sp.name || "") + ", " : "") + shortDay(key) + ". To " + trailPhones(r, "passenger") + "." });
    }
  }
  return n;
}

const andList = (xs) => xs.length < 2 ? String(xs[0] || "") : xs.slice(0, -1).join(", ") + " and " + xs[xs.length - 1];

/* What a driver's phone reads about his parked mileage, from the record,
   when that is what it was woken for (kind, from its last wake): received
   in the last ten minutes, or the 2pm reminder for every bus still owed.
   Null otherwise. Asked only for those wakes, so these words never take
   the place of a check, set-off or stopped-bus push. */
async function parkedWordsFor(env, driver, kind) {
  if (!driver) return null;
  await ensureParked(env);
  if (kind === "parkok") {
    const q = await env.DB.prepare("SELECT reg, miles, driver, made, got FROM parked WHERE got > ? ORDER BY got DESC")
      .bind(Date.now() - PARKED_TOLD_MS).all();
    const got = (q.results || []).filter((r) => sameName(r.driver, driver))[0];
    if (!got) return null;
    return { ok: true, tag: "parkok", url: "./", title: "Parked mileage received",
             body: String(got.reg) + ": " + milesSaid(got.miles) + ", keyed at " +
                   londonHHMM(new Date(Number(got.made))) + "." };
  }
  if (kind !== "parkask") return null;
  const owed = [];
  for (const o of await parkedOpen(env)) {
    if (o.parked || !sameName(o.driver, driver)) continue;
    if (await cacheGet(env, "parkask:" + o.checkId)) owed.push(o.reg);
  }
  if (!owed.length) return null;
  /* Only that it has not come in (Asim, 18 Oct 2026). Trip ended carries
     the reminder itself. */
  return { ok: true, tag: "parkask", url: "./", title: "Parked mileage not received",
           body: andList(owed) + "." };
}

/* What Apps Script has not taken a copy of yet. It marks them done with
   ?action=drained once they are safely on the tab — never before, so a failed
   write means they come round again rather than vanishing. */
/* EVERY COPY HANDED OUT IS STAMPED, AND ONLY AN UNCHANGED ROW IS MARKED DONE.

   27 September 2026, Sedley Street. A passenger cancelled while Apps Script
   was still writing the drain's copy of that row, which still said Booked.
   The Worker saved Cancelled and set synced back to 0. Apps Script then sent
   back the ids it had written and handleDrained marked the row synced=1 by
   id alone, which wiped the cancellation's flag. The Worker said Cancelled,
   the sheet said Booked, and no drain would ever carry it again.

   So the drain claims what it hands out with a stamp of its own, a negative
   number, and handleDrained marks a row done only if it still carries that
   stamp. Any write since then has put synced back to 0, the stamp no longer
   matches, and the row goes out again on the next drain.

   synced < 1 is pending: 0 for a row nobody has claimed, a negative stamp for
   one an earlier drain claimed and never confirmed. A drain that died half
   way leaves its rows to the next one, which claims them again. Writing a
   row to the tab twice is harmless, because Apps Script matches on Live ID.

   An older Code.gs sends no stamp back and gets the old rule. */
function drainClaim() {
  return -(Date.now() * 1000 + Math.floor(Math.random() * 1000));
}

async function handleDrain(env, body) {
  const limit = Math.min(500, Math.max(1, Number(body.limit) || 300));
  const claim = drainClaim();
  await env.DB.batch([
    env.DB.prepare("UPDATE bookings SET synced=? WHERE id IN " +
      "(SELECT id FROM bookings WHERE synced<1 ORDER BY id LIMIT ?)").bind(claim, limit),
    env.DB.prepare("UPDATE trip_events SET synced=? WHERE id IN " +
      "(SELECT id FROM trip_events WHERE synced<1 ORDER BY id LIMIT ?)").bind(claim, limit)
  ]);
  const b = await env.DB.prepare(
    "SELECT * FROM bookings WHERE synced=? ORDER BY id").bind(claim).all();

  /* Rota requests taken here, stamped the same way. Fenced: a database that
     has never taken one has no table until the first arrives. */
  const requests = [];
  try {
    await ensureRequests(env);
    await env.DB.prepare("UPDATE requests SET synced=? WHERE id IN " +
      "(SELECT id FROM requests WHERE synced<1 ORDER BY received LIMIT 50)").bind(claim).run();
    const q = await env.DB.prepare("SELECT body FROM requests WHERE synced=? ORDER BY received").bind(claim).all();
    for (const r of (q.results || [])) { try { requests.push(JSON.parse(r.body)); } catch (e) {} }
  } catch (e) {}
  const t = await env.DB.prepare(
    "SELECT * FROM trip_events WHERE synced=? ORDER BY id").bind(claim).all();

  /* Parked readings, from w2.65.0, stamped the same way. Fenced like the
     requests: no table until the first is keyed. */
  const parked = [];
  try {
    await ensureParked(env);
    await env.DB.prepare("UPDATE parked SET synced=? WHERE id IN " +
      "(SELECT id FROM parked WHERE synced<1 ORDER BY id LIMIT 50)").bind(claim).run();
    const q = await env.DB.prepare("SELECT * FROM parked WHERE synced=? ORDER BY id").bind(claim).all();
    for (const r of (q.results || [])) {
      parked.push({ id: r.id, checkId: r.check_id, reg: r.reg, miles: Number(r.miles), fuel: String(r.fuel || ""),
                    driver: r.driver || "", at: Number(r.made), confirmed: !!r.confirmed, src: String(r.src || "") });
    }
  } catch (e) {}

  /* THE COORDINATOR'S ACTIONS, stamped the same way, in the order he made
     them: two changes to one Sunday are applied in that order. */
  const coord = [];
  try {
    await ensureCoord(env);
    await env.DB.prepare("UPDATE coord_actions SET synced=? WHERE seq IN " +
      "(SELECT seq FROM coord_actions WHERE synced<1 ORDER BY seq LIMIT 50)").bind(claim).run();
    const q = await env.DB.prepare("SELECT * FROM coord_actions WHERE synced=? ORDER BY seq").bind(claim).all();
    for (const r of (q.results || [])) coord.push(coordParse(r));
  } catch (e) {}

  /* Fenced on its own. An older database that has never taken a check here
     has no such table, and a drain that threw over it would stop the bookings
     and the trip events coming back as well. */
  let k = { results: [] };
  try {
    await ensureChecksIn(env);
    k = await env.DB.prepare(
      "SELECT id, check_id, body FROM checks_in WHERE synced=0 ORDER BY id LIMIT ?")
      .bind(Math.min(20, limit)).all();
  } catch (e) {}

  /* AUTHORISATIONS MADE ON A HANDSET, going the other way.

     One made on the spreadsheet arrived here through the sync and the
     spreadsheet already has it. One made in the app exists only here until
     this carries it back, and without it the Checks tab would say STOPPED
     about a bus that has been signed off and gone out, which is the worst
     kind of wrong a record can be.

     Only today's, and only the ones the spreadsheet has not filed. */
  const auths = [];
  try {
    const day = londonKey(new Date());
    const rows = await env.DB.prepare(
      "SELECT k, v FROM settings WHERE k LIKE ?").bind("auth:" + day + ":%").all();
    for (const r of (rows.results || [])) {
      let v = null;
      try { v = JSON.parse(r.v); } catch (e) { continue; }
      if (!v || v.via !== "app" || v.filed) continue;
      auths.push({ key: r.k, reg: v.reg, day: v.day, by: v.by || "",
                   inspector: v.inspector || "", at: Number(v.at) || 0,
                   checkId: v.checkId || "" });
    }
  } catch (e) {}

  /* How old the shelf is, in minutes, so "Is the live server working?" can
     say it out loud. A push that has quietly stopped is invisible from the
     spreadsheet otherwise: everything keeps answering, just with older and
     older answers, until the six hour limit trips and the whole app goes slow
     again for no reason anybody can see. */
  const age = {};
  for (const k of ["cache_rota", "cache_last"]) {
    try {
      const c = await cacheGet(env, k);
      age[k === "cache_rota" ? "rota" : "last"] =
        (c && c.builtAt) ? Math.round((Date.now() - Number(c.builtAt)) / 60000) : null;
    } catch (e) { age[k === "cache_rota" ? "rota" : "last"] = null; }
  }

  /* The sweeps belong to the clock now (see THE CLOCK). The drain only runs
     them when the clock has not ticked for a few minutes, which is a Worker
     deployed before its Cron Trigger was added, or a trigger somebody took
     away. Both at once would be two sweeps racing for the same tag. */
  if (!(await clockAlive(env))) await sweeps(env);

  /* Parsed here rather than on the far side: Apps Script gets the same object
     shape the phone posted, which is the shape handleCheck over there has
     always been given. A row that will not parse is dropped rather than
     returned, because a check nobody can read is not a check and holding it
     on the shelf forever would block every one behind it. */
  const checks = [];
  for (const r of (k.results || [])) {
    try { const c = JSON.parse(r.body); c.__row = r.id; checks.push(c); }
    catch (e) {
      try { await env.DB.prepare("UPDATE checks_in SET synced=1 WHERE id=?").bind(r.id).run(); }
      catch (e2) {}
    }
  }

  /* ROTA DECISIONS MADE FROM AN EMAIL.

     A bus authorised from a link is done here and the phones see it in
     seconds, because this server owns that fact. A rota request is not ours:
     it lives on the Rota Requests tab, and approving a swap moves two Sundays
     on the Rota. So the decision is carried back on the drain and the
     spreadsheet applies it through the same code path a person editing the
     Status cell goes through — one writer, and no chance of the two drifting.

     Held until the sheet says it has them, exactly like a booking. A drain
     that never reaches Apps Script leaves the decision here to go again. */
  const decisions = [];
  try {
    await ensureLinks(env);
    /* ASKED FOR, AND ASKED FOR AGAIN WITHOUT IT IF IT IS NOT THERE.

       ensureLinks adds `cover` to a live database, and remembers in a module
       variable that it has. That memo is right for a Worker, where one
       isolate serves one database for its whole life — and it is exactly the
       thing that would swallow every decision on the morning of a deploy if
       it were ever wrong. A drain that returns nothing looks like a quiet
       Sunday, not like a fault, which is the worst way for this to break.

       Same bargain writeCheckToday makes for check_id: ask for the column,
       and if the database says it has no such thing, take what it does have
       rather than dropping the lot. */
    let d = null;
    try {
      d = await env.DB.prepare(
        "SELECT token, subject, choice, used_at, used_by, cover FROM links " +
        "WHERE kind='rota' AND used=1 AND synced=0 ORDER BY used_at LIMIT 50").all();
    } catch (e) {
      if (!/no such column|has no column/i.test(String(e && e.message || e))) throw e;
      d = await env.DB.prepare(
        "SELECT token, subject, choice, used_at, used_by FROM links " +
        "WHERE kind='rota' AND used=1 AND synced=0 ORDER BY used_at LIMIT 50").all();
    }
    for (const r of (d.results || [])) {
      let subject = {};
      try { subject = JSON.parse(r.subject || "{}"); } catch (e) { continue; }
      decisions.push({ token: r.token, id: subject.id || "", sunday: subject.sunday || "",
                       driver: subject.driver || "", choice: r.choice,
                       cover: r.cover || "",
                       by: r.used_by || "", at: Number(r.used_at) || 0 });
    }
  } catch (e) { /* an older database has no links table and no decisions */ }

  /* When the clock last ticked and the sheet was last knocked on, so "Is the
     live server working?" can say whether the Cron Trigger is in place
     without anybody opening the Cloudflare dashboard. */
  let clockAgoSec = null, poke = null;
  try {
    const c = await cacheGet(env, "clock");
    if (c && c.at) clockAgoSec = Math.round((Date.now() - Number(c.at)) / 1000);
    const k = await cacheGet(env, "poke");
    if (k && k.at) poke = { agoSec: Math.round((Date.now() - Number(k.at)) / 1000), ok: !!k.ok };
    /* Whether anything is still waiting, so the sheet shows its cross about
       an unanswered knock only while that matters (w2.64.0). */
    if (poke && !poke.ok) poke.waiting = await anythingWaiting(env);
  } catch (e) {}

  return json({ ok: true, claim: claim, bookings: b.results || [], trips: t.results || [],
                requests: requests, coord: coord, parked: parked,
                /* From w2.70.0: "Sent:" notices no phone of these coordinators
                   took, for the sheet to email. Only to the sync's own drain,
                   which asks, never to the health check's. */
                trailMail: body.mail === true ? await takeTrailMail(env) : [],
                checks: checks, auths: auths, decisions: decisions, cacheAgeMin: age,
                clockAgoSec: clockAgoSec, poke: poke, pinSalt: !!pinSaltOf(env),
                /* From w2.66.0, for the sheet's health check. */
                keyRefused: await keyRefusedLines(env),
                /* The Sunday whose 07:00 message last went, and whether that
                   message is switched off, for the sheet's watch on it. */
                morning: await morningSeen(env),
                /* Where it knocks, so the sheet can say whether that is its own
                   address. Only to the sheet, behind its own password: from
                   w2.67.0 no page carries the address. */
                knockTo: sheetTokenOf(env) ? await sheetUrlKept(env) : undefined,
                /* Whether the sheet's own password is set here, so the sheet
                   can say which side is missing it. */
                sheetTokenSet: !!sheetTokenOf(env) });
}

async function morningSeen(env) {
  try {
    const m = await cacheGet(env, "morning_done");
    const out = { key: String((m && m.key) || ""), off: !(await passengerRules(env)).morningMessage };
    /* A special's "Your bus tonight", for the sheet to watch as it watches
       07:00 (w2.197.0, audit PR 1-302): when it is due and whether it went. */
    try {
      const today = londonKey(new Date());
      const sp = specialList().find((x) => x && x.key === today && String(x.status || "") !== "Cancelled/declined") || null;
      if (sp) {
        const close = specialCloseAt(sp);
        const jFrom = isJourney(sp) ? londonMoment(sp.key, minHHMM(Math.max(0, hhmmMin(sp.church) - 120))).getTime() : 0;
        const due = close ? Math.max(close.getTime(), jFrom || specialStart(sp).getTime()) : 0;
        const sent = !!(await env.DB.prepare("SELECT k FROM settings WHERE k=?").bind("sptonight|" + sp.key).first());
        if (due) out.night = { key: sp.key, name: String(sp.name || ""), word: spDayWord(sp.key), due: due, sent: sent };
      }
    } catch (e) {}
    return out;
  } catch (e) { return null; }
}

async function sheetUrlKept(env) {
  try { const u = await cacheGet(env, "sheet_url"); return String((u && u.url) || ""); }
  catch (e) { return ""; }
}

async function handleDrained(env, body) {
  const stmts = [];
  /* With the drain's stamp, only a row still carrying it is marked done. See
     drainClaim. Without one, an older Code.gs, the old rule stands. */
  const claim = Number(body.claim);
  const stamped = isFinite(claim) && claim < 0;
  const done = (table, ids) => {
    const list = ids.map(Number).filter((n) => isFinite(n));
    if (!list.length) return;
    const marks = list.map(() => "?").join(",");
    stmts.push(stamped
      ? env.DB.prepare("UPDATE " + table + " SET synced=1 WHERE synced=? AND id IN (" + marks + ")")
          .bind(claim, ...list)
      : env.DB.prepare("UPDATE " + table + " SET synced=1 WHERE id IN (" + marks + ")")
          .bind(...list));
  };
  if (Array.isArray(body.bookings) && body.bookings.length) done("bookings", body.bookings);
  /* From w2.65.0. */
  if (Array.isArray(body.parked) && body.parked.length) done("parked", body.parked);
  if (Array.isArray(body.requests) && body.requests.length) {
    const ids = body.requests.map((x) => String(x || "")).filter((x) => /^[A-Za-z0-9_.-]{1,64}$/.test(x));
    if (ids.length) {
      const marks = ids.map(() => "?").join(",");
      stmts.push(stamped
        ? env.DB.prepare("UPDATE requests SET synced=1 WHERE synced=? AND id IN (" + marks + ")").bind(claim, ...ids)
        : env.DB.prepare("UPDATE requests SET synced=1 WHERE id IN (" + marks + ")").bind(...ids));
    }
  }
  if (Array.isArray(body.trips) && body.trips.length) done("trip_events", body.trips);
  if (Array.isArray(body.checks) && body.checks.length) {
    stmts.push(env.DB.prepare(
      "UPDATE checks_in SET synced=1 WHERE id IN (" + body.checks.map(() => "?").join(",") + ")"
    ).bind(...body.checks.map(Number)));
  }
  /* Marked filed rather than deleted. The row is still what checksToday reads
     to keep the bus clear for the rest of the day; filed only means the
     spreadsheet has a copy and does not need telling again. */
  if (Array.isArray(body.auths) && body.auths.length) {
    for (const item of body.auths) {
      /* { key, at } from v1.80.0 of the sheet, a bare key before it. With the
         time, a second authorisation of the same bus made while this one was
         being filed is not marked filed on the first one's say-so. */
      const key = String((item && typeof item === "object") ? item.key : item);
      const at = (item && typeof item === "object") ? Number(item.at) : NaN;
      const row = await env.DB.prepare("SELECT v FROM settings WHERE k=?").bind(key).first();
      if (!row || !row.v) continue;
      let v = null;
      try { v = JSON.parse(row.v); } catch (e) { continue; }
      if (isFinite(at) && Number(v.at) !== at) continue;
      v.filed = true;
      stmts.push(cachePut(env, key, v));
    }
  }
  /* Rota decisions the spreadsheet has now applied. Marked rather than
     deleted: the row is the record of who decided what and when, and
     sweepLinks clears it a week after it expired. */
  if (Array.isArray(body.decisions) && body.decisions.length) {
    const tokens = body.decisions
      .map((t) => String(t || "").trim())
      .filter((t) => /^[0-9a-f]{32}$/.test(t));
    if (tokens.length) {
      stmts.push(env.DB.prepare(
        "UPDATE links SET synced=1 WHERE token IN (" + tokens.map(() => "?").join(",") + ")"
      ).bind(...tokens));
    }
  }
  /* The coordinator's actions the sheet has dealt with, and what it said.
     ok false is a refusal, which the app shows him with the sheet's reason
     and which is never laid over the copy again. One left out is one the
     sheet could not deal with yet, and it comes round on the next drain. */
  if (Array.isArray(body.coord) && body.coord.length) {
    const now = Date.now();
    for (const c of body.coord) {
      const id = String((c && c.id) || "");
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id)) continue;
      const ok = (c && c.ok === false) ? 0 : 1;
      const result = String((c && c.result) || "").slice(0, 300);
      stmts.push(stamped
        ? env.DB.prepare("UPDATE coord_actions SET synced=1, ok=?, result=?, done_at=? WHERE id=? AND synced=?")
            .bind(ok, result, now, id, claim)
        : env.DB.prepare("UPDATE coord_actions SET synced=1, ok=?, result=?, done_at=? WHERE id=?")
            .bind(ok, result, now, id));
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
  return json({ ok: true });
}

/* ==========================================================================
   THE CLOCK
   ==========================================================================

   From w2.16.0 this Worker has a clock of its own: a Cron Trigger set in the
   Cloudflare dashboard to run every minute, which calls scheduled() below.

   Before it, every timed message rode on Apps Script's five minute sync, so
   "ten minutes past departure" went out somewhere between ten and fifteen
   minutes past, and the half past seven morning message somewhere before
   twenty to eight. Now each one goes on the minute its window opens.

   The windows themselves are unchanged. A window is still what decides
   whether something is due, and the tag still sees to it that the first tick
   inside one is the only one that sends.

   The clock also looks for anything a phone did that the sheet has not got,
   and knocks on the sheet's door if it finds some (see pokeSheet).

   NO TRIGGER, NO HARM. Until the Cron Trigger is added, or if it is ever
   removed, clockAlive answers no and the drain runs the sweeps exactly as it
   did before. */
const CLOCK_STALE_MS = 3 * 60000;

async function clockAlive(env) {
  try {
    const c = await cacheGet(env, "clock");
    return !!(c && Date.now() - (Number(c.at) || 0) < CLOCK_STALE_MS);
  } catch (e) { return false; }
}

/* BOOKINGS KEPT IN STEP WITH THE TIMETABLE, from w2.61.0 (Asim, 14 Oct 2026).

   A booking keeps the stop number and the time it was made with. When the
   Bus Stops tab changed on 12 Oct, a booking at a renumbered stop pointed at
   a stop that no longer existed (the driver never saw it, and no morning
   message went), and one whose time moved measured "late" from the old time,
   so every ETA after it was out by the difference.

   For the Sundays still open for booking, every sweep:
     - a booking whose stop number has gone moves to the one stop with the
       same name, route and all;
     - a booking whose stop time has changed takes the new time, and the
       passenger's phones are told the new time once.
   A booking with no stop of the same name is left alone; the coordinator
   app lists it (coordBookings, gone).

   Only on a timetable that has stood still for TIMETABLE_SETTLE_MS, so a
   reorder done row by row on a phone is not acted on halfway. The new time
   is not sent in quiet hours; it waits for the morning, still unsent. */
const TIMETABLE_SETTLE_MS = 10 * 60000;
const HHMM = /^\d{1,2}:\d{2}$/;

async function fitBookingsToStops(env) {
  /* The tab itself for the settle test; each Sunday's own list below
     (w2.106.0): a stop moved for one Sunday is not a new time for the next. */
  const stops = pickupsAndArrivals(await getStopsRaw(env)).filter((s) => !s.arrival);
  if (!stops.length) return 0;

  /* And each open special event's Church time and own stops (w2.172.0),
     so a changed night moves its seats too. */
  const sig = stops.map((s) => [s.id, s.route, s.time, s.stop].join("|")).join("~") + "#" +
    JSON.stringify(specialsOpen().map((x) => [x.key, x.church, (x.stops || []).map((t) => [t.id, t.after, t.time])]));
  const seen = await cacheGet(env, "stops_seen");
  if (!seen || seen.sig !== sig) {
    await cachePut(env, "stops_seen", { sig: sig, since: Date.now() }).run();
    return 0;
  }
  if (Date.now() - (Number(seen.since) || 0) < TIMETABLE_SETTLE_MS) return 0;
  if (!(await ensureBookSched(env))) return 0;

  /* No overnight hold from w2.120.0 (audit 30 Nov 2026, Asim: only
     reminders keep set times; a change goes the moment it is made). */
  const quiet = false;
  const thisSunday = sundayKeyOf(new Date());
  let n = 0;
  const keys = [thisSunday, keyAddWeeks(thisSunday, 1)];
  for (const x of specialsOpen()) if (keys.indexOf(x.key) === -1) keys.push(x.key);
  for (const key of keys) {
    if (bookingsClosed(key)) continue;
    const kStops = pickupsAndArrivals(await getStops(env, key, { noSplit: true })).filter((s) => !s.arrival);
    const q = await env.DB.prepare(
      "SELECT id, route, stop_id, stop, seats, device, pid, sched, status FROM bookings " +
      "WHERE sunday=? AND lower(status)<>'cancelled'").bind(key).all();
    for (const b of (q.results || [])) {
      let stop = kStops.find((s) => s.id === b.stop_id) || null;
      let moved = false;
      if (!stop) {
        const same = kStops.filter((s) => sameStopName(s.stop, b.stop));
        if (same.length !== 1) continue;
        stop = same[0];
        moved = true;
      }
      const retime = !!(b.sched && HHMM.test(String(stop.time || "")) && b.sched !== stop.time);
      if (!moved && !retime) continue;
      if (retime && quiet) continue;

      /* Guarded on what was read, so two sweeps at once change it once and
         tell the passenger once. */
      const r = await env.DB.prepare(
        "UPDATE bookings SET route=?, stop_id=?, stop=?, sched=?, synced=0 " +
        "WHERE id=? AND stop_id=? AND sched=?")
        .bind(stop.route, stop.id, stop.stop, retime ? stop.time : String(b.sched || ""),
              Number(b.id), b.stop_id, String(b.sched || "")).run();
      if (!(r && r.meta && r.meta.changes)) continue;
      n++;
      if (retime && Number(b.seats) > 0) {
        try { await tellNewTime(env, b, stop, key); } catch (e) {}
      }
    }
  }
  return n;
}

/* One message, into each of the passenger's phones, as the coordinator's
   Send a message reaches them. */
async function tellNewTime(env, b, stop, key) {
  const msg = coordAlertOf({ id: "time-" + b.id + "-" + stop.time, kind: "message",
                             title: "New time at " + stop.stop,
                             body: shortDay(key) + ": " + stop.time + "." });
  if (!msg) return 0;
  const subs = [], had = {};
  if (b.device && !b.pid) for (const s of await subsWhere(env, "role='passenger' AND ref=?", [b.device])) {
    if (!had[s.id]) { had[s.id] = 1; subs.push(s); }
  }
  if (b.pid) for (const s of await subsWhere(env, "role='passenger' AND pid=?", [b.pid])) {
    if (!had[s.id]) { had[s.id] = 1; subs.push(s); }
  }
  if (!subs.length) return 0;
  const keys = await vapidKeys(env);
  const m = Object.assign({}, msg, { url: "./" });
  let phones = 0;
  for (const sub of subs) {
    const box = ((await cacheGet(env, coordBoxKey(sub.endpoint))) || [])
      .filter((x) => x && Date.now() - (Number(x.at) || 0) < COORD_ALERT_MAX_AGE_MS);
    box.push(m);
    while (box.length > COORD_BOX_MAX) box.shift();
    await cachePut(env, coordBoxKey(sub.endpoint), box).run();
    if (await pushOne(env, sub, keys)) phones++;
  }
  if (phones) {
    try { await sentNote(env, { g: "time|" + key, title: "New stop times, " + shortDay(key), who: [], phones: phones }); }
    catch (e) {}
  }
  return phones;
}

/* Every timed message, in the order that matters: a route called off first,
   so nobody is told his bus comes at ten past ten before he is told it is not
   coming. Each one fenced, so one fault costs only itself. */
async function sweeps(env) {
  try { await fitBookingsToStops(env); } catch (e) {}
  try { await sweepTripSplit(env); } catch (e) {}
  try { await sweepDayPlan(env); } catch (e) {}
  try { await sweepHandBack(env); } catch (e) {}
  try { await wakeCancelled(env); } catch (e) {}
  try { await wakeDrivers(env); } catch (e) {}
  try { await wakeWednesdayDuty(env); } catch (e) {}
  try { await wakeSpecialDuty(env); } catch (e) {}
  try { await wakeNobodyBooked(env); } catch (e) {}
  try { await closeFinishedRuns(env); } catch (e) {}
  try { await wakeRunEnded(env); } catch (e) {}
  try { await wakeChurchAsk(env); } catch (e) {}
  try { await wakeAppHidden(env); } catch (e) {}
  try { await wakeHandAsks(env); } catch (e) {}
  try { await wakeMorningCover(env); } catch (e) {}
  try { await wakeParkAsk(env); } catch (e) {}
  try { await wakeUsedAsk(env); } catch (e) {}
  try { await wakeAfterService(env); } catch (e) {}
  try { await wakeNotLeft(env); } catch (e) {}
  try { await wakeMorning(env); } catch (e) {}
  try { await wakeBackOn(env); } catch (e) {}
  try { await wakeBookingReminders(env); } catch (e) {}
  try { await wakeSpecialPassengers(env); } catch (e) {}
  try { await wakeSpecialBackOn(env); } catch (e) {}
  try { await wakePutBack(env); } catch (e) {}
  try { await wakeRequestWatch(env); } catch (e) {}
  try { await wakeCheckWatch(env); } catch (e) {}
  try { await wakeDecideWatch(env); } catch (e) {}
  try { await sweepLinks(env); } catch (e) {}
  try { await forgetOldNumbers(env); } catch (e) {}
}

/* PASSENGERS' NUMBERS ARE KEPT SIX WEEKS, from w2.64.0 (audit, 16 Oct).

   A booking's phone number, and the fingerprint made from it, were kept for
   ever. Nothing reads a booking after its Sunday has gone; six weeks is the
   same margin the sheet keeps bookings on its live tab. Once a day, and only
   rows the sheet already has, so its copy is never left waiting on a row
   that changed under it. The sheet blanks its own copies the same night. */
const NUMBERS_KEEP_WEEKS = 6;
async function forgetOldNumbers(env) {
  const today = londonKey(new Date());
  const last = await cacheGet(env, "forgot");
  if (last && last.day === today) return 0;
  const cutoff = keyAddWeeks(runSunday(), -NUMBERS_KEEP_WEEKS);
  const r = await env.DB.prepare(
    "UPDATE bookings SET phone='', pid='' WHERE sunday < ? AND synced >= 1 AND (phone<>'' OR pid<>'')")
    .bind(cutoff).run();
  /* And, from w2.66.0, the addresses known by a right PIN once their 30 days
     are up, and refusals once their week is. */
  try {
    await env.DB.prepare("DELETE FROM settings WHERE (k LIKE 'pinknown:%' AND CAST(json_extract(v, '$.at') AS INTEGER) < ?) " +
                         "OR (k LIKE 'keyrefused:%' AND CAST(json_extract(v, '$.at') AS INTEGER) < ?) " +
                         /* Receipts and words for What went out (w2.150.0), once their line is gone. */
                         "OR ((k LIKE 'rc|%' OR k LIKE 'rw|%' OR k LIKE 'ca|%' OR k LIKE 'wk|%' OR k LIKE 'dt|%' OR k LIKE 'spon|%') AND CAST(json_extract(v, '$.at') AS INTEGER) < ?) " +
                         /* A phone's last shown alert (w2.155.0), after 90 days. */
                         "OR (k LIKE 'sh|%' AND CAST(json_extract(v, '$.at') AS INTEGER) < ?)")
      .bind(Date.now() - PIN_KNOWN_DAYS * 86400000, Date.now() - KEY_REFUSED_DAYS * 86400000,
            Date.now() - COORD_LOG_AGE_MS, Date.now() - 90 * 86400000).run();
  } catch (e) {}
  /* Once-keys for a day that has gone (w2.206.0, audit PR 310): never
     tidied before. Keyed by date, so a range read finds them. */
  try {
    for (const pre of ["spoff|", "bon1|", "jmove|"]) {
      await env.DB.prepare("DELETE FROM settings WHERE k >= ? AND k < ?").bind(pre, pre + keyAddWeeks(today, -1)).run();
    }
  } catch (e) {}
  await cachePut(env, "forgot", { day: today, at: Date.now() }).run();
  return Number((r && r.meta && r.meta.changes) || 0);
}

async function clockTick(env) {
  try { await cachePut(env, "clock", { at: Date.now() }).run(); } catch (e) {}
  await sweeps(env);
  try { await pushAgain(env); } catch (e) {}
  try { await pokeIfWaiting(env); } catch (e) {}
  try { await releaseCoordAlerts(env); } catch (e) {}
  try { await retryTrails(env); } catch (e) {}
}

/* ---- telling the sheet there is something to collect -------------------

   From w2.16.0 a booking, a stop tap, a walkaround or an authorisation
   reaches the sheet in seconds, not on the next five minute drain.

   The Worker does not write the tab. It knocks: one POST to the sheet's own
   web app saying "drain now", and Apps Script runs the same drain it runs
   every five minutes, with the same code, the same Live ID matching and the
   same stamp rule. So there is still one way a row reaches the tab.

   Sent after the phone has had its answer (ctx.waitUntil in the router), so
   nobody at a kerb waits on Apps Script. If the knock is not answered, the
   clock tries again within a minute while anything is still waiting, and
   every five minutes if the sheet is not answering at all. The five minute
   drain is still underneath all of it. */
const POKE_CAP_MS = 25000;
const POKE_AGAIN_MS = 45000;
const POKE_BACKOFF_MS = 5 * 60000;

async function pokeSheet(env, why) {
  let ok = false;
  try { ok = await sheetPush(env, { action: "drainnow", why: String(why || "") }, POKE_CAP_MS); }
  catch (e) { ok = false; }
  try { await cachePut(env, "poke", { at: Date.now(), ok: ok }).run(); } catch (e) {}
  return ok;
}

/* Is there anything a phone did that the sheet has not confirmed? */
async function anythingWaiting(env) {
  for (const sql of [
    "SELECT 1 AS n FROM bookings WHERE synced < 1 LIMIT 1",
    "SELECT 1 AS n FROM trip_events WHERE synced < 1 LIMIT 1",
    "SELECT 1 AS n FROM checks_in WHERE synced = 0 LIMIT 1",
    "SELECT 1 AS n FROM requests WHERE synced < 1 LIMIT 1",
    "SELECT 1 AS n FROM links WHERE kind='rota' AND used=1 AND synced=0 LIMIT 1",
    "SELECT 1 AS n FROM coord_actions WHERE synced < 1 LIMIT 1",
    "SELECT 1 AS n FROM parked WHERE synced < 1 LIMIT 1"
  ]) {
    try { if (await env.DB.prepare(sql).first()) return true; } catch (e) { /* no such table yet */ }
  }
  return false;
}

async function pokeIfWaiting(env) {
  const last = await cacheGet(env, "poke");
  const since = Date.now() - (Number(last && last.at) || 0);
  if (since < ((last && last.ok === false) ? POKE_BACKOFF_MS : POKE_AGAIN_MS)) return false;
  if (!(await anythingWaiting(env))) return false;
  return await pokeSheet(env, "clock");
}

/* ---- a booking edited by hand on the sheet -----------------------------

   The coordinator strikes a booking out when somebody rings to say they are
   not coming, or changes how many are boarding. That row is the Worker's, so
   until w2.16.0 the edit reached nothing: the driver's list went on showing
   the seat, and the next time the phone touched the booking the drain wrote
   the phone's copy back over the coordinator's.

   The sheet now sends the edit here the moment it is made. The row is left
   pending (synced 0) on purpose, so the next drain writes the Worker's copy
   back onto the tab. That copy is what the coordinator typed, and writing it
   back also mends the case where a drain was carrying an older copy at the
   same moment. */
/* ---- a time typed on the Trip Events tab, from w2.64.0 ----------------

   Known since October: a time corrected by hand on the Trip Events tab
   reached nothing, because the row is this server's and the next drain wrote
   the server's copy back over it. Only the coordinator app's Fix worked.

   The sheet now sends the edit here the moment it is made: { edits: [{ id,
   time }] }, id the row's Live ID, time hours and minutes. It is corrected
   the way Fix corrects it, said so in the row's note, and left pending, so
   the next drain writes this copy, which is now what was typed, back onto the
   tab. Taps taken back and runs older than the Fix window are refused with
   a reason. */
async function handleSheetTrips(env, body) {
  const edits = Array.isArray(body && body.edits) ? body.edits.slice(0, 50) : [];
  await ensureTripCols(env);
  if (!(await ensureFixCol(env))) return json({ ok: false, error: "no fix column" });
  const results = [];
  const todayKey = londonKey(new Date());
  for (const e of edits) {
    const id = Number(e && e.id);
    const hhmm = String((e && e.time) || "").trim();
    const say = (why) => results.push({ id: id || (e && e.id), applied: false, why: why });
    if (!(id > 0)) { say("no id"); continue; }
    if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(hhmm)) { say("not a time"); continue; }
    const row = await env.DB.prepare("SELECT * FROM trip_events WHERE id=?").bind(id).first();
    if (!row) { say("not here"); continue; }
    const st = String(row.status || "");
    if (st === "Undone") { say("taken back"); continue; }
    const key = String(row.sunday || "");
    if (key < keyAddWeeks(runSunday(), -FIX_WINDOW_WEEKS)) { say("too old"); continue; }
    const when = londonMoment(key, hhmm);
    if (!when || when.getTime() > Date.now()) { say("not happened yet"); continue; }
    const at = when.getTime();
    const wasHHMM = Number(row.happened) ? londonHHMM(new Date(Number(row.happened))) : "";
    if (wasHHMM === londonHHMM(when)) { results.push({ id, applied: false, why: "same" }); continue; }
    const sched = row.scheduled ? londonMoment(key, row.scheduled) : null;
    const off = sched ? Math.round((at - sched.getTime()) / 60000) : null;
    const first = /(Recorded as \d{2}:\d{2}|No tap was recorded)/.exec(row.fix_note || "");
    const note = "Corrected on the sheet, " + shortDay(todayKey) + " " + londonHHMM(new Date()) + ". " +
                 (first ? first[1] : "Recorded as " + wasHHMM) + ".";
    const status = /Corrected/.test(st) ? st : (st ? st + ", Corrected" : "Corrected");
    await env.DB.prepare(
      "UPDATE trip_events SET happened=?, off_min=?, status=?, fix_note=?, synced=0 WHERE id=?")
      .bind(at, off, status, note, id).run();
    results.push({ id, applied: true });
  }
  return json({ ok: true, results });
}

async function handleSheetBookings(env, body) {
  const edits = Array.isArray(body && body.edits) ? body.edits : [];
  const results = [];
  for (const e of edits) {
    const id = Number(e && e.id);
    if (!(id > 0)) { results.push({ id: e && e.id, applied: false, why: "no id" }); continue; }
    const row = await env.DB.prepare("SELECT id, status, seats FROM bookings WHERE id=?").bind(id).first();
    if (!row) { results.push({ id, applied: false, why: "not here" }); continue; }
    const st = String((e && e.status) || "").trim().toLowerCase();
    /* Only the two words this server acts on. Anything else typed in the
       Status cell is the coordinator's own note and is left where it is: taken
       here, the drain would write "Booked" back over it. */
    if (st && st !== "cancelled" && st !== "booked") {
      results.push({ id, applied: false, why: "status" });
      continue;
    }
    const status = st === "cancelled" ? "Cancelled" : st === "booked" ? "Booked" : String(row.status || "Booked");
    const n = Number(e && e.seats);
    const seats = isFinite(n) ? Math.max(0, Math.min(12, Math.floor(n))) : Number(row.seats) || 0;
    await env.DB.prepare("UPDATE bookings SET status=?, seats=?, received=?, synced=0 WHERE id=?")
      .bind(status, seats, Date.now(), id).run();
    results.push({ id, applied: true, status, seats });
  }
  return json({ ok: true, results });
}

/* ==========================================================================
   ROUTER
   ========================================================================== */

/* ==========================================================================
   TELLING PEOPLE THINGS
   ==========================================================================

   Web push, and deliberately the plainest kind there is.

   A push CAN carry an encrypted payload. This one carries nothing. The phone
   is woken, its service worker asks this Worker "what does that mean for me?",
   and the answer is built from tripPayload — the same function that draws the
   passenger's own screen. Three things fall out of that, and all three matter:

     1. One source of truth for what a passenger is told. The notification and
        the page cannot disagree, because they are the same sentence from the
        same function.
     2. The message is built at the moment it is READ, not when it was queued.
        A push that sat in a tunnel for four minutes says where the bus is now.
     3. No payload means no payload encryption: no ECDH, no HKDF, no AES-GCM.
        A hundred lines of cryptography nobody here could debug on a Sunday
        morning, not written, and so unable to be subtly wrong.

   What it costs: the phone must be able to reach this Worker when the push
   lands. It has just received a push over the network, so it almost always
   can, and when it cannot there is a plain fallback below.

   The signing keys are made here, once, and kept in the settings table.
   Nothing to generate by hand, nothing to paste into a dashboard, nothing to
   lose. The pages fetch the public half at runtime. */

/* How long a push service may hold one: fifteen minutes. Longer is pointless,
   because a bus that was two minutes away is long gone. */
/* SALTS THE PIN HASH, and must match PIN_SALT in Apps Script exactly.

   Set it as a Worker variable named PIN_SALT, of type Secret. There is no
   fallback in this file from w2.21.1: it is public, and a salt printed in it
   protects nothing. With the variable missing every PIN is refused, never
   waved through, and "Is everything working?" says so.

   What the salt buys: the Drivers tab holds four digit PINs, and four digits
   is ten thousand possibilities. An unsalted SHA-256 of a four digit number
   is looked up, not cracked. The salt is what makes the stored hash useless
   to anybody who gets a copy of this database.

   Change it and every PIN stops matching until the next sync recomputes them
   from the sheet, which is five minutes. */
/* Named apart from saltOf, which salts the phone fingerprint. Two salts,
   two purposes, and they must never be confused for one another. */
const pinSaltOf = (env) => String((env && env.PIN_SALT) || "");

/* Three, not ten, and five minutes. Copied from Apps Script deliberately so
   the two cannot disagree about what a lockout is. A PIN is four digits a man
   has known for months; three wrong in a row means he is on the wrong name or
   the sheet has the wrong number against him. */
const PIN_MAX_TRIES = 3;
const PIN_LOCK_MINUTES = 5;

const PUSH_TTL = 900;

function b64url(buf) {
  const b = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function vapidKeys(env) {
  const had = await cacheGet(env, "vapid");
  if (had && had.pub && had.jwk) return had;

  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
  const made = { pub: b64url(raw), jwk, at: Date.now() };
  await cachePut(env, "vapid", made).run();
  return made;
}

/* The Authorization header one push service will accept. Built per audience,
   which is the ORIGIN of the endpoint and not the whole address — Google,
   Apple and Mozilla each reject a token made out to anybody else. */
async function vapidAuth(env, endpoint, keys) {
  const aud = new URL(endpoint).origin;
  const head = b64url(new TextEncoder().encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64url(new TextEncoder().encode(JSON.stringify({
    aud,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    /* Who to shout at if this Worker misbehaves. An https origin is as valid
       here as a mailto, and needs nobody's address kept in a database. */
    sub: "https://minibus-api.asimbassey.workers.dev"
  })));
  const key = await crypto.subtle.importKey(
    "jwk", keys.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key, new TextEncoder().encode(head + "." + body));
  return "vapid t=" + head + "." + body + "." + b64url(sig) + ", k=" + keys.pub;
}

/* One phone. True if the push service took it.

   A 404 or a 410 is the push service saying that phone is gone for good —
   uninstalled, permission revoked, browser data cleared. The row goes rather
   than being retried for ever. Anything else is left alone: a 500 from Google
   on a Sunday morning is Google's problem and the row is still good. */
/* ONE MORE TRY (w2.198.0, resilience pass on PR 303, Asim: "Go"). A push
   service that answers with a server error, a 429 or not at all is tried
   once more half a second later. At most PUSH_RETRY_MAX of these a minute,
   so a push service that is down for good cannot slow a driver's taps. */
const PUSH_RETRY_WAIT_MS = 500, PUSH_RETRY_MAX = 10, PUSH_WAIT_MS = 10000;
let pushRetries = { at: 0, n: 0 };
function pushRetryAllowed() {
  const now = Date.now();
  if (now - pushRetries.at > 60000) pushRetries = { at: now, n: 0 };
  if (pushRetries.n >= PUSH_RETRY_MAX) return false;
  pushRetries.n++;
  return true;
}
/* A PUSH THAT FAILED IS TRIED AGAIN (w2.210.0, audit PR 313, Asim:
   "proceed"). The grid, with every alert's first push failing for a
   minute, found most alerts were never tried again: the coordinators'
   lines, messages, driver alerts, "The bus has left Church", booking
   reminders. Now a push the service did not answer (or answered busy) is
   put on a list, one entry per phone, and the clock pushes that phone again
   each minute for up to 30 minutes, until it takes. A push carries no
   words; the phone reads what is true when it wakes, so a later try shows
   the same line. Not if the phone has been woken since (it has read it),
   nor if a newer alert has taken its line's place. tag = the line wake()
   set on the phone, kept there meanwhile (marked when it lands, as wake
   marks it). */
const PUSH_AGAIN_MS = 30 * 60000;
async function pushLater(env, sub, tag) {
  try {
    const k = "pr|" + sub.id;
    const had = await env.DB.prepare("SELECT v FROM settings WHERE k=?").bind(k).first();
    let old = null; try { old = had ? JSON.parse(had.v) : null; } catch (e) {}
    const row = await env.DB.prepare("SELECT last FROM push_subs WHERE id=?").bind(sub.id).first();
    const keep = tag || (old && old.tag && row && row.last === old.tag ? old.tag : "");
    await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES (?, ?)")
      /* A newer line has its own 30 minutes (w2.211.0, audit PRs 314-315):
         it took the older one's clock, and could be given up in a minute. */
      .bind(k, JSON.stringify({ at: Date.now(), first: (old && old.first && (old.tag || "") === keep) ? old.first : Date.now(), tag: keep })).run();
    sub._later = true;
  } catch (e) {}
}
/* After the minute's own lines, and for 20 seconds at most (w2.211.0,
   audit PRs 314-315): it ran first, one phone after another, so a slow
   push service held up 07:00 and "Your bus tonight". What is left waits for
   the next minute. A push that failed this same minute waits for the next. */
const PUSH_AGAIN_BUDGET_MS = 20000, PUSH_AGAIN_GAP_MS = 50000;
async function pushAgain(env) {
  const due = (await env.DB.prepare("SELECT k, v FROM settings WHERE k >= 'pr|' AND k < 'pr|\uffff'").all()).results || [];
  if (!due.length) return 0;
  const keys = await vapidKeys(env);
  const t0 = Date.now();
  let n = 0;
  /* Longest waiting first (w2.212.0, audit PR 316, Asim: "Do all"): in the
     same order every minute, two phones whose push service hangs used the
     whole 20 seconds each time, and phones behind them waited out their 30
     minutes. A failed try goes to the back of the line. */
  const when = (x) => { try { const it = JSON.parse(x.v); return Number(it.tried) || Number(it.at) || 0; } catch (e) { return 0; } };
  due.sort((p, q) => when(p) - when(q));
  for (const x of due) {
    if (Date.now() - t0 > PUSH_AGAIN_BUDGET_MS) break;
    let it = null; try { it = JSON.parse(x.v); } catch (e) {}
    const id = String(x.k).slice(3);
    const sub = await env.DB.prepare("SELECT * FROM push_subs WHERE id=?").bind(id).first();
    const drop = async () => env.DB.prepare("DELETE FROM settings WHERE k=?").bind(x.k).run();
    if (!it || !sub) { await drop(); continue; }
    if (Date.now() - (Number(it.first) || 0) > PUSH_AGAIN_MS) {
      /* Given up: its line is given back, so a sweep that sends it again
         while it is still due can (as before w2.210.0). */
      if (it.tag && sub.last === it.tag) { try { await env.DB.prepare("UPDATE push_subs SET last='' WHERE id=? AND last=?").bind(sub.id, it.tag).run(); } catch (e) {} }
      await drop(); continue;
    }
    if ((Number(sub.seen) || 0) >= (Number(it.at) || 0)) { await drop(); continue; }
    if (it.tag && sub.last !== it.tag) { await drop(); continue; }
    if (Date.now() - (Number(it.at) || 0) < PUSH_AGAIN_GAP_MS) continue;
    if (await pushOne(env, sub, keys, it.tag || "", true)) {
      n++;
      await drop();
      if (it.tag) {
        try { await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES (?, ?)").bind("wk|" + it.tag + "|" + sub.id, JSON.stringify({ at: Date.now() })).run(); } catch (e) {}
      }
    } else {
      try { await env.DB.prepare("UPDATE settings SET v=? WHERE k=?").bind(JSON.stringify(Object.assign({}, it, { tried: Date.now() })), x.k).run(); } catch (e) {}
    }
  }
  return n;
}
async function pushOne(env, sub, keys, tag, again) {
  try {
    const send = async () => fetch(sub.endpoint, {
      method: "POST",
      headers: {
        "Authorization": await vapidAuth(env, sub.endpoint, keys),
        "TTL": String(PUSH_TTL),
        "Content-Length": "0",
        "Urgency": "high"
      },
      /* No answer in 10 seconds is no answer (w2.211.0, audit PRs 314-315):
         a push service that hangs held up everything after it. */
      signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(PUSH_WAIT_MS) : undefined
    });
    let res = null;
    try { res = await send(); } catch (e) { res = null; }
    if ((!res || res.status === 429 || res.status >= 500) && pushRetryAllowed()) {
      await new Promise((r) => setTimeout(r, PUSH_RETRY_WAIT_MS));
      /* Its own catch (w2.211.0, audit PRs 314-315): a second try with no
         answer threw past the push-again list, so a push service that was
         not answering at all (the usual outage) was never tried again. */
      try { res = await send(); } catch (e) { res = null; }
    }
    if (!res) { if (!again && tag !== null) await pushLater(env, sub, tag); throw new Error("no answer"); }
    if (res.status === 429 || res.status >= 500) { if (!again && tag !== null) await pushLater(env, sub, tag); }
    if (res.status === 404 || res.status === 410) {
      await env.DB.prepare("DELETE FROM push_subs WHERE id=?").bind(sub.id).run();
      return false;
    }
    if (res.ok || res.status === 201) {
      await env.DB.prepare("UPDATE push_subs SET seen=?, fails=0 WHERE id=?")
        .bind(Date.now(), sub.id).run();
      return true;
    }
    await env.DB.prepare("UPDATE push_subs SET fails=fails+1 WHERE id=?").bind(sub.id).run();
    return false;
  } catch (e) {
    try {
      await env.DB.prepare("UPDATE push_subs SET fails=fails+1 WHERE id=?").bind(sub.id).run();
    } catch (e2) {}
    return false;
  }
}

/* A group of phones, each woken at most once for a given tag.

   tag is what stops a driver who taps a stop twice from buzzing a pocket
   twice. It is stored against the subscription rather than counted centrally,
   because the question is always "has THIS person been told THIS" and never
   "how many went out". */
/* A ONCE-ONLY MARK TAKEN BACK (w2.120.0, audit 30 Nov 2026, Asim:
   "improve all"). Each once-only alert marks itself before it sends, so two
   sweeps at the same minute cannot both send it. When the send then reached
   no phone that had alerts on, or threw, the mark is taken off and the next
   sweep, still inside the alert's own window, tries again. */
async function onceUndo(env, k) {
  try { await env.DB.prepare("DELETE FROM settings WHERE k=?").bind(k).run(); } catch (e) {}
}
async function wakeOnce(env, k, subs, tag, where) {
  let r = 0;
  try { r = await wake(env, subs, tag, where); }
  catch (e) { await onceUndo(env, k); throw e; }
  if (subs && subs.length && !r) await onceUndo(env, k);
  return r;
}

/* kept (w2.199.0, grid test): once a phone for good, not only while it is
   the phone's last tag. A sweep that runs every minute with the same tag
   ("Your bus today", "No bus") sent it again the minute after any other
   alert reached that phone. */
async function wake(env, subs, tag, where, kept, markOnly) {
  if (!subs || !subs.length) return 0;
  const keys = await vapidKeys(env);
  let sent = 0;
  const heard = [];
  for (const s of subs) {
    if (tag && s.last === tag) continue;
    if (tag && kept && !markOnly) {
      /* kept = the tag that undoes this one ("No bus" for "Your bus today",
         and back): sent again only when that one reached the phone since.
         A list (w2.202.0): any of them. */
      const at = async (t) => { const r = await env.DB.prepare("SELECT v FROM settings WHERE k=?").bind("wk|" + t + "|" + s.id).first();
                                try { return r ? Number(JSON.parse(r.v).at) || 1 : 0; } catch (e) { return 1; } };
      const mine = await at(tag);
      let undo = 0;
      for (const k of (Array.isArray(kept) ? kept : typeof kept === "string" ? [kept] : [])) undo = Math.max(undo, await at(k));
      if (mine && !(undo > mine)) continue;
    }
    if (tag) {
      /* Claimed in the same statement that checks it. The clock and a drain
         falling back to the sweeps can be running at the same moment, and a
         read followed by a write would let both send the same tag. Skipped
         only when the database says plainly that nothing changed. */
      const r = await env.DB.prepare("UPDATE push_subs SET last=? WHERE id=? AND last<>?")
        .bind(tag, s.id, tag).run();
      if (r && r.meta && typeof r.meta.changes === "number" && r.meta.changes === 0) continue;
    }
    if (await pushOne(env, s, keys, tag || "")) {
      sent++; heard.push(s);
      if (tag && (kept || markOnly)) {
        try { await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES (?, ?)").bind("wk|" + tag + "|" + s.id, JSON.stringify({ at: Date.now() })).run(); } catch (e) {}
      }
    }
    else if (tag && !s._later) {
      /* Not delivered (w2.120.0, audit 30 Nov 2026): the tag is given back,
         so the next sweep can try that phone again. Kept when the clock
         will push it again (w2.210.0): the line is still the one to show. */
      try {
        await env.DB.prepare("UPDATE push_subs SET last=? WHERE id=? AND last=?")
          .bind(s.last || "", s.id, tag).run();
      } catch (e) {}
    }
  }
  /* On the coordinator's Alerts list, from w2.45.0. Never the reason a
     send fails. */
  if (heard.length) { try { await sentPushes(env, tag, heard, where); } catch (e) {} }
  return sent;
}

/* ONE RULE FOR MATCHING A DRIVER TO HIS HANDSET.

   Used by the sweep that wakes him and by the report that says who has no
   alerts, so the two cannot disagree about who is signed up. They did.

   The report asked lower(trim()) against the Drivers tab. The sweep asked a
   bare = against the name in the Rota cell. So a handset registered as
   "bro arthur" answered the report — "alerts are on for every driver" — and was
   invisible to the only query that would ever have woken it. The report was
   built to catch exactly that silence and instead it certified it.

   Loose, because both ends are typed by a person: the Drivers tab, the Rota
   cell, and the name the app sends when he taps Turn on. Loose can only ever
   find MORE handsets than a bare =, never fewer, so nothing that worked
   before stops working. Two rows for one man means two phones, which is
   already what this loop expects.

   Whoever changes this changes who gets woken on a Sunday. Change it here,
   once, or not at all. */
const DRIVER_SUB_MATCH = "role = 'driver' AND lower(trim(driver)) = lower(trim(?))";

/* WHICH APP SIGNED THIS PHONE UP, from w2.43.0 (Asim).

   The driver app and the coordinator app each sign a phone up under the same
   name. Where the two are separate installs (an iPhone with both on the home
   screen) that is two endpoints, and a coordinator was woken twice for every
   alert. push_subs.app says which app holds an endpoint:

     driver   the driver app only
     coord    the coordinator app only
     both     one endpoint shared by the two (same browser)
     ''       signed up before w2.43.0, not known

   A driver's own reminders take 'coord' only when nothing else is there
   (from w2.87.0; skipped it before). A coordinator alert goes to the
   coordinator app's endpoints when that person has one, and to the rest
   only when they have none.

   ONE APP EACH, from w2.62.0 (Asim, 14 Oct: "Sent: Booking reminders" came
   from the driver app and the coordinator app). The driver app's
   Coordinator button opens the coordinator page inside the driver app, on
   the driver app's endpoint, and that page marked it 'both'; with the
   coordinator app installed apart, both endpoints read 'both' and both were
   woken. So each person's phones are taken best first, one kind only:
   coordinator alerts coord, then both, then the rest; a driver's alerts
   driver (or not known), then both, then coord. And an app that knows it is
   its own install (sure) says so outright, mending a mark left wrong. */
const APP_RANK_COORD = { coord: 0, both: 1 };
const APP_RANK_DRIVER = { driver: 0, "": 0, both: 1, coord: 2 };
function oneAppEach(subs, rank) {
  const best = {};
  const key = (sub) => String(sub.driver || "").trim().toLowerCase();
  const r = (sub) => (String(sub.app || "") in rank) ? rank[String(sub.app || "")] : 9;
  for (const sub of subs) {
    const k = key(sub);
    if (!(k in best) || r(sub) < best[k]) best[k] = r(sub);
  }
  return subs.filter((sub) => r(sub) === best[key(sub)]);
}
/* A driver's own phones for an alert meant for the driver app, one kind:
   the driver app's, else a shared one, else the coordinator app's.

   The coordinator app's own as the last resort for every driver alert, from
   w2.87.0 (Asim, 8 Nov 2026: a coordinator whose phone has only the
   coordinator app, and opens the Driver app inside it). That Driver app
   signs up on the coordinator app's endpoint, so it reads 'coord', and up to
   w2.86.0 only a change or an emergency number reached it: the Sunday
   reminders, "Are you at Church?", "Trip ended", the parked mileage ask and
   "North run handed to you" all skipped it. oneAppEach still keeps a person
   with the driver app as well to the driver app alone. */
async function driverWakeSubs(env, name) {
  if (!(await ensurePushApp(env))) return subsWhere(env, DRIVER_SUB_MATCH, [name]);
  const subs = await subsWhere(env, DRIVER_SUB_MATCH, [name]);
  return oneAppEach(subs, APP_RANK_DRIVER);
}
const PUSH_APPS = ["driver", "coord", "both"];
let pushAppReady = false;
async function ensurePushApp(env) {
  if (pushAppReady) return true;
  try {
    await env.DB.prepare("ALTER TABLE push_subs ADD COLUMN app TEXT NOT NULL DEFAULT ''").run();
  } catch (e) { /* already there */ }
  try {
    await env.DB.prepare("SELECT app FROM push_subs LIMIT 1").all();
    pushAppReady = true;
  } catch (e) { pushAppReady = false; }
  return pushAppReady;
}
/* What one app saying "this endpoint is mine" makes of what was there. */
function pushAppMerge(was, said) {
  was = String(was || ""); said = String(said || "");
  if (PUSH_APPS.indexOf(said) === -1) return was;
  if (!was || was === said || said === "both") return said;
  return "both";
}
async function notePushApp(env, endpoint, said, sure) {
  if (!(await ensurePushApp(env))) return;
  const row = await env.DB.prepare("SELECT app FROM push_subs WHERE endpoint=?").bind(endpoint).first();
  if (!row) return "";
  const next = sure && PUSH_APPS.indexOf(said) !== -1 ? said : pushAppMerge(row.app, said);
  if (next !== String(row.app || "")) {
    await env.DB.prepare("UPDATE push_subs SET app=? WHERE endpoint=?").bind(next, endpoint).run();
  }
  /* From w2.63.0 (Asim, 15 Oct: "NH56 FWP: Service overdue" still came from
     both apps). An app sure of its own install also puts right the same
     person's other phones that still claim it: the coordinator app's own
     makes any other 'coord' or 'both' the driver app's, and the driver
     app's own makes any other 'both' the coordinator app's. One report from
     either Home Screen app is enough; it no longer needs both. */
  if (sure && (said === "coord" || said === "driver")) {
    const who = await env.DB.prepare("SELECT driver FROM push_subs WHERE endpoint=?").bind(endpoint).first();
    const name = String((who && who.driver) || "").trim();
    if (!name) return next;
    const other = said === "coord" ? "driver" : "coord";
    const claims = said === "coord" ? "('coord','both')" : "('both')";
    await env.DB.prepare("UPDATE push_subs SET app=? WHERE " + DRIVER_SUB_MATCH +
      " AND endpoint <> ? AND app IN " + claims).bind(other, name, endpoint).run();
  }
  return next;
}
async function handlePushApp(env, body) {
  const endpoint = String((body && body.endpoint) || "").trim();
  if (!endpoint) return json({ ok: false, error: "no endpoint" });
  let app = "";
  try { app = await notePushApp(env, endpoint, String((body && body.app) || ""), body.sure === true); } catch (e) {}
  return json({ ok: true, app: app || "" });
}

async function subsWhere(env, where, binds) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM push_subs WHERE " + where).bind(...binds).all();
  return results || [];
}

/* The passengers booked at one stop today. Matched on BOTH handles, because a
   booking made on a laptop and watched on a phone is one person.

   The device handle counts only for a booking with no number on it, as in
   bookingFor. From w2.69.0 (Asim, 18 Oct 2026): a phone that once booked for
   somebody else's number keeps its handle on that row, and was woken all
   morning for a seat its own page rightly said it did not have. */
async function subsAtStop(env, key, stopId) {
  const rows = await liveBookings(env, key);
  const want = rows.filter((b) => b.stopId === stopId && b.seats > 0);
  if (!want.length) return [];
  const subs = [], seen = {};
  for (const b of want) {
    if (b.device && !b.pid) {
      for (const s of await subsWhere(env, "role='passenger' AND ref=?", [b.device])) {
        if (!seen[s.id]) { seen[s.id] = 1; subs.push(s); }
      }
    }
    if (b.pid) {
      for (const s of await subsWhere(env, "role='passenger' AND pid=?", [b.pid])) {
        if (!seen[s.id]) { seen[s.id] = 1; subs.push(s); }
      }
    }
  }
  return subs;
}

/* THE BUS IS NOT COMING. Everybody booked on that route, once each.

   The one message in this system that is worth sending before the morning
   rather than during it. Everything else here tells a passenger where a bus
   is; this one tells him to stop waiting for it, which is the only thing the
   app can do for somebody whose lift has been called off.

   Tagged per route per Sunday, so marking the Rota, changing your mind, and
   marking it again does not buzz the same pocket twice. */
async function wakeCancelled(env) {
  const key = runDay();
  const all = await getStops(env);
  const stops = pickupsAndArrivals(all);

  let rotaRow = null;
  try { rotaRow = await getRotaRow(env, key); } catch (e) { return 0; }

  let n = 0;
  for (const route of cancelledRoutes(rotaRow, stops)) {
    const seen = {};
    let r = 0;
    for (const s of stops.filter((x) => x.route === route && !x.arrival)) {
      for (const sub of await subsAtStop(env, key, s.id)) {
        if (seen[sub.id]) continue;
        seen[sub.id] = 1;
        r += await wake(env, [sub], "off|" + key + "|" + route, { route, stop: s.stop }, ["morn|" + key + "|" + route, "bon|" + key + "|" + route]);
      }
    }
    n += r;
    await trail(env, { once: "p|off|" + key + "|" + route, title: route + ": No bus today",
                       body: "To " + trailPhones(r, "passenger") + "." });
  }
  try { n += await wakeSpecialOff(env, key); } catch (e) {}
  return n;
}

/* A SPECIAL EVENT'S ROUTE CALLED OFF (w2.176.0, audit 27 Dec 2026, Asim:
   yes). Each phone booked on it is told once, from the moment it is called
   off, any day before its night; once per phone and per calling off (the
   time it was called off is in the key), so a phone booked on an off Sunday
   too is never woken back and forth. skip = the key the Sunday sweep above
   has already covered. */
async function wakeSpecialOff(env, skip) {
  let n = 0;
  for (const sp of specialsOpen()) {
    if (!sp.status) continue;
    const rotaRow = await getRotaRow(env, sp.key);
    const stops = pickupsAndArrivals(await getStops(env, sp.key));
    /* A JOURNEY ALL OFF (w2.202.0, audit PR 307, Asim: "Yes"): the whole
       journey is off, the hired Bus 3 with it. Its phones are told too, on
       its own day as on any other (the Sunday sweep knows only two routes). */
    const routes = sp.key === skip ? [] : cancelledRoutes(rotaRow, stops);
    if (journeyAllOff(sp, rotaRow) && Number(sp.bus3) > 0) {
      routes.push("Hired");
      stops.push({ id: JOURNEY_BUS3, route: "Hired", stop: "Church", arrival: false });
    }
    for (const route of routes) {
      let r = 0;
      const seen = {};
      for (const s of stops.filter((x) => x.route === route && !x.arrival)) {
        for (const sub of await subsAtStop(env, sp.key, s.id)) {
          if (seen[sub.id]) continue;
          seen[sub.id] = 1;
          const once = await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
            .bind("spoff|" + sp.key + "|" + route + "|" + (Number(sp.statusAt) || 0) + "|" + sub.id, "1").run();
          if (once && once.meta && typeof once.meta.changes === "number" && once.meta.changes === 0) continue;
          const tag = "off|" + sp.key + "|" + route;
          const got = await wake(env, [sub], tag, { route, stop: s.stop });
          /* NOT DELIVERED (w2.210.0, audit PR 313, Asim: "proceed"): the key
             is given back, so the next minute tries again, as a Sunday's
             "No bus" does. It was kept, and the phone never heard. Not when
             the phone already has this line (wake sent nothing new). */
          if (!got) {
            try {
              const row = await env.DB.prepare("SELECT last FROM push_subs WHERE id=?").bind(sub.id).first();
              if (row && row.last !== tag) await env.DB.prepare("DELETE FROM settings WHERE k=?")
                .bind("spoff|" + sp.key + "|" + route + "|" + (Number(sp.statusAt) || 0) + "|" + sub.id).run();
            } catch (e) {}
          }
          r += got;
        }
      }
      n += r;
      if (r) await trail(env, { title: (isJourney(sp) ? journeyBusName(route) : route) + ": No bus for " + String(sp.name || ""), body: "To " + trailPhones(r, "passenger") + "." });
    }
  }
  return n;
}
/* A journey with every bus called off, its hired Bus 3 included. */
/* With or without a Bus 3 (w2.203.0, audit PR 308): the whole journey off. */
function journeyAllOff(sp, rotaRow) { return journeyOff(sp, rotaRow); }

/* What a phone booked on a special event's called-off route reads. */
async function specialOffWords(env, sub, key, route) {
  const sp = specialFor(key);
  if (!sp) return null;
  const rows = await liveBookings(env, key);
  const mine = rows.find((b) => Number(b.seats) > 0 &&
    ((sub.ref && !b.pid && b.device === sub.ref) || (sub.pid && b.pid === sub.pid))) || null;
  const st = mine ? (await getStops(env, key)).find((x) => String(x.id) === String(mine.stopId)) || null : null;
  const itsToday = londonKey(new Date()) === key;
  return { ok: true, tag: "bus", url: "./",
           title: "No bus to " + String((st && st.stop) || (mine && mine.stop) || "your stop") + (itsToday ? " " + spDayWord(key) : " on " + shortDay(key)),
           body: isJourney(sp) ? (journeyAllOff(sp, { status: sp.status }) ? String(sp.name || "") + " is called off." : journeyBusName(route) + " is not running for " + String(sp.name || "") + ".")
                 : "The " + String(route || (st && baseRoute(st.route)) || "") + " bus is not running for " + String(sp.name || "") + "." };
}

/* NO WORD YET THAT THE BUS HAS LEFT, from w2.27.0.

   Five minutes past the departure time with no Start tapped, everybody
   booked on that route is told, once. The words say only what this server
   knows: that nothing has recorded the bus leaving. They do not say it is
   late or why, because Start is the only thing that tells this server a bus
   has gone, and a driver who pulled away without tapping it is on the road
   while the record says he is at church. "The bus has left church" follows
   the moment he taps it.

   Not on a route called off (that has its own words, and they come first),
   and not past an hour, when a stale buzz helps
   nobody and the coordinator is already on it. */
const NOT_LEFT_AFTER_MS = 5 * 60000;
const NOT_LEFT_UNTIL_MS = 60 * 60000;

/* From the moment "No word yet" is due, and after (w2.202.0). */
function notLeftFrom(all, key, route, now) {
  const d = departStopFor(all, route);
  const due = d && d.time ? londonMoment(key, d.time) : null;
  return !!(due && now - due.getTime() >= NOT_LEFT_AFTER_MS);
}
function notLeftDue(all, key, route, now) {
  const d = departStopFor(all, route);
  const due = d && d.time ? londonMoment(key, d.time) : null;
  if (!due) return null;
  const late = now - due.getTime();
  return (late >= NOT_LEFT_AFTER_MS && late <= NOT_LEFT_UNTIL_MS) ? d.time : null;
}

function lateBody(due, driver, phones) {
  return "Due " + due + "." + (driver ? " Driver: " + driver + "." : "") +
         " Passengers told: " + trailPhones(phones) + ".";
}

async function wakeNotLeft(env) {
  const key = runDay();
  const all = await getStops(env);
  const stops = pickupsAndArrivals(all);
  let rotaRow = null;
  try { rotaRow = await getRotaRow(env, key); } catch (e) { return 0; }
  const now = Date.now();
  let n = 0;
  for (const route of routeNames(stops)) {
    if (routeCancelled(rotaRow, route)) continue;
    if (!notLeftDue(all, key, route, now)) continue;
    let state = null;
    try { state = await tripState(env, key, route); } catch (e) { continue; }
    if (state && state.started) continue;
    const seen = {};
    let r = 0;
    for (const s of stops.filter((x) => x.route === route && !x.arrival)) {
      for (const sub of await subsAtStop(env, key, s.id)) {
        if (seen[sub.id]) continue;
        seen[sub.id] = 1;
        r += await wake(env, [sub], "late|" + key + "|" + route + (s.leg === 2 ? "|2" : ""), { route, stop: s.stop });
      }
    }
    n += r;
    /* Trip 2 of a split route (w2.106.0): passengers only; the driver has
       his own reminder. */
    if (stops.some((x) => x.route === route && x.leg === 2)) continue;
    /* THE COORDINATORS ARE TOLD THE BUS HAS NOT STARTED, from w2.97.0
       (Asim, 19 Nov 2026: "you are told, not only the passengers"). Before
       this they had only the "Sent:" line for the passengers' alert. Now it
       is a coordinator alert of its own, in place of that line, so it is one
       push, not two: on the Alerts list as new, and through the same chain
       as the trail (Coordinator App, else Driver App, else email). Once per
       route, plain facts, never urgent-red. The driver, if a coordinator, is
       left out: their own "Time to set off" and "has not gone out" stand. */
    /* Nobody booked on the route (w2.181.0, final audit 28 Dec 2026, Asim:
       "all", option b): the bus still goes, but nobody is waiting, so the
       coordinators are not told it has not started. */
    let anyBooked = 1;
    try { anyBooked = await routeBooked(env, key, route, all); } catch (e) { anyBooked = 1; }
    if (!anyBooked) continue;
    const driver = (state && state.driver) || rotaDriverFor(rotaRow, route);
    /* On a special event's night (w2.180.0, week audit 28 Dec 2026) the
       alert opens that night's page, not the coming Sunday's. */
    const spNight = specialFor(key);
    await trail(env, { once: "p|late|" + key + "|" + route, plain: true, kind: "late",
                       go: spNight ? "special/" + spNight.id : "",
                       title: route + ": Not started yet",
                       body: lateBody(notLeftDue(all, key, route, now), driver, r),
                       not: driver ? [driver] : [] });
  }
  return n;
}

/* The bus has left church. Everybody booked on that route, once each. */
async function wakeDeparture(env, key, route, stops) {
  let n = 0;
  for (const s of stops.filter((x) => x.route === route && !x.arrival)) {
    const subs = await subsAtStop(env, key, s.id);
    /* A NEW RUN, A CLEAN SLATE (w2.182.0, Asim, 28 Dec 2026). The estimate
       each phone was last told was never cleared, so a figure from last
       Sunday could hold back this Sunday's first "Be at your stop". */
    for (const sub of subs) {
      try { await env.DB.prepare("UPDATE push_subs SET last_eta=NULL WHERE id=?").bind(sub.id).run(); } catch (e) {}
      sub.last_eta = null;
    }
    n += await wake(env, subs, "left|" + key + "|" + route + (s.leg === 2 ? "|2" : ""),
                  { route, stop: s.stop });
  }
  return n;
}

/* A stop has been marked. Two groups and no more.

   The next stop that has anybody booked gets "the bus is coming to your stop"
   — one buzz, at the moment it becomes true. Waking every stop on every tap
   would mean eight buzzes for the man at the end of the route, and by October
   he would have turned them off.

   And anybody BEHIND the bus whose stop is still unmarked is told it has gone
   past. That is the Parton Street case: the driver moved on, and the people
   standing there had no way to know until somebody rang them. */
/* HOW LONG UNTIL THE BUS REACHES ONE STOP, in minutes.

   The same arithmetic the passenger's own page and the driver's stop list
   use, because it is the same function: one estimate, three places it is
   shown, and no way for them to disagree. Null when there is nothing to
   estimate from — before the bus has left, or once it has gone quiet. */
async function minutesToStop(env, key, route, all, state, stopId) {
  if (!state || !state.started || state.ended) return null;
  if (state.offset === null || state.offset === undefined) return null;
  const ordered = stopsOnRoute(all, route);
  const stop = ordered.find((x) => String(x.id) === String(stopId));
  if (!stop) return null;
  const sched = londonMoment(key, stop.time);
  if (!sched) return null;
  const set = await etaSettings(env);
  const booked = await bookedStopIds(env, key, route);
  return Math.round(((await stopEtaMs(env, key, route, all, state, stop.id, booked, set)) - Date.now()) / 60000);
}

/* EVERY BOOKED STOP IN FRONT OF THE ONE JUST MARKED, not only the next.

   The ruling is that a passenger hears at every booked pickup before his own,
   so that he can watch the bus coming down the line rather than being tapped
   on the shoulder once and hoping. The cost of that ruling is volume: eight
   pickups on North means the last man is woken eight times, and three of
   those stops are inside half a kilometre of each other.

   So a message he has already effectively had is held back. If the estimate
   for HIS stop has not moved by more than resendMinutes since the last thing
   he was told, he is not told again — because "about nine minutes" followed
   ninety seconds later by "about eight minutes" is not news, and a phone that
   buzzes with things that are not news is a phone somebody stops looking at.

   TWO ARE ALWAYS SENT, whatever the threshold says:

     the stop immediately before his   he needs to start walking
     his own                           it is the last thing he hears

   Those are the two that carry an instruction rather than an update, and an
   instruction is never redundant.

   The stops the bus went PAST without marking are unchanged and are not
   subject to any of this: somebody standing at a kerb the bus has driven by
   is not receiving an update, he is receiving the only message that will ever
   reach him. */
async function wakeAfterTap(env, key, route, all, stops, stopId, marked, kind) {
  const line = stops.filter((s) => s.route === route && !s.arrival);
  const at = line.findIndex((s) => s.id === stopId);
  if (at < 0) return 0;

  const rules = await passengerRules(env);
  let state = null;
  try { state = await tripState(env, key, route); } catch (e) {}

  let n = 0;

  /* NOBODY HERE, TO THE PEOPLE BOOKED HERE, from w2.57.0 (Asim, 11 Oct
     2026). A Picked up tells them nothing they do not know; Nobody here may
     be the first they hear that the bus has been and gone. The words are
     pushWhat's "Nobody there at ...", from the record. */
  if (TAP_EMPTY.indexOf(String(kind || "").trim().toLowerCase()) !== -1 && !(state && state.ended)) {
    n += await wake(env, await subsAtStop(env, key, stopId), "empty|" + key + "|" + stopId,
                    { route, stop: line[at].stop });
  }

  /* THE NEXT BOOKED STOP, not the next stop on the timetable (w2.182.0,
     Asim, 28 Dec 2026). The driver marks booked stops only, so the stop just
     after a marked one is often a stop nobody booked; the man at the booked
     stop beyond it then lost his cue to the resend rule, and on 27 Dec a bus
     running steadily early told him nothing. A stop skipped for later is not
     next: the bus comes back to it at the end. */
  let nextBooked = -1;
  try {
    const bk = await bookedStopIds(env, key, route);
    const sk = (state && state.skipped) || {}, sv = (state && state.served) || {};
    for (let i = at + 1; i < line.length; i++) {
      const id = line[i].id;
      if (marked[id] || sv[id] || (sk[id] && !sk[id].gone)) continue;
      if (bk.has(String(id))) { nextBooked = i; break; }
    }
  } catch (e) { nextBooked = at + 1; }

  for (let i = at + 1; i < line.length; i++) {
    /* Answered already: the bus went back for a skipped stop (w2.116.0). */
    if (marked[line[i].id]) continue;
    const subs = await subsAtStop(env, key, line[i].id);
    if (!subs.length) continue;

    const mins = await minutesToStop(env, key, route, all, state, line[i].id);
    /* The next booked stop after the one just marked is, from the point of
       view of whoever is standing at it, the stop before his own having been
       served. That is his cue to be at the kerb. */
    const always = (i === nextBooked);

    for (const sub of subs) {
      if (!always && mins !== null && sub.last_eta !== null && sub.last_eta !== undefined) {
        if (Math.abs(mins - Number(sub.last_eta)) <= rules.resendMinutes) continue;
      }
      /* Tagged per stop per tap, so a retried tap cannot buzz the same pocket
         twice, and the remembered estimate is written whether or not the push
         itself gets through — a phone that is unreachable has still had its
         chance at this message and should not collect a backlog of them. */
      const sent = await wake(env, [sub], "next|" + key + "|" + line[i].id + "|" + at,
                             { route, stop: line[i].stop });
      if (mins !== null) {
        try {
          await env.DB.prepare("UPDATE push_subs SET last_eta=? WHERE id=?")
            .bind(Math.round(mins), sub.id).run();
        } catch (e) { /* an older database; the message still went */ }
      }
      n += sent;
    }
  }

  /* SKIPPED STOPS STILL TO COME (w2.116.0): driven to after the last booked
     stop, so their people hear as the bus gets nearer, the same rule as
     above. Always once no other booked stop is left before them. */
  try {
    const pending = state ? skipsPending(state, line).filter((s) => s.id !== stopId) : [];
    if (pending.length) {
      const bk = await bookedStopIds(env, key, route);
      const sk = state.skipped || {}, sv = state.served || {};
      const ahead = line.some((s) => bk.has(String(s.id)) && !sv[s.id] && !sk[s.id]);
      for (const p of pending) {
        const subs = await subsAtStop(env, key, p.id);
        if (!subs.length) continue;
        const mins = await minutesToStop(env, key, route, all, state, p.id);
        for (const sub of subs) {
          if (ahead && mins !== null && sub.last_eta !== null && sub.last_eta !== undefined &&
              Math.abs(mins - Number(sub.last_eta)) <= rules.resendMinutes) continue;
          n += await wake(env, [sub], "next|" + key + "|" + p.id + "|" + at, { route, stop: p.stop });
          if (mins !== null) {
            try {
              await env.DB.prepare("UPDATE push_subs SET last_eta=? WHERE id=?")
                .bind(Math.round(mins), sub.id).run();
            } catch (e) {}
          }
        }
      }
    }
  } catch (e) { /* the taps' own messages still go */ }

  let bookedHere = null;
  for (let i = 0; i < at; i++) {
    if (marked[line[i].id]) continue;
    const subs = await subsAtStop(env, key, line[i].id);
    const r = await wake(env, subs, "past|" + key + "|" + line[i].id, { route, stop: line[i].stop });
    n += r;
    /* Critical, so on the coordinators' trail (Asim): someone booked may be
       left standing. Once a stop, and only where somebody is booked,
       with the app or without it. */
    if (!bookedHere) {
      try { bookedHere = await bookedStopIds(env, key, route); } catch (e) { bookedHere = new Set(); }
    }
    if (bookedHere.has(String(line[i].id))) {
      await trail(env, { once: "p|past|" + key + "|" + line[i].id,
                         title: route + ": The bus has gone past " + line[i].stop,
                         body: "To " + trailPhones(r, "passenger") + "." });
    }
  }
  return n;
}

/* BE AT YOUR STOP, FROM WHERE THE BUS IS (w2.182.0, Asim, 28 Dec 2026).

   Every other passenger alert waits for a tap. On 27 Dec the buses ran well
   ahead of the timetable and people were not told to be at the kerb. Now,
   once the driving phone's live location puts the bus NEAR_MINUTES or less
   from the next booked stop it has not marked, the phones booked there are
   woken once. Only from the live estimate (fresh fix and a Google answer),
   never from the timetable, so it cannot fire for a bus that is not there.
   The words are pushWhat's, read when the phone asks: "Be at your stop now"
   or "Be at your stop in about 2 min". Once per stop per run. */
const NEAR_MINUTES = 2;

async function wakeNear(env, key, route, all, state, booked, set) {
  if (!state || !state.trip || !state.started || state.ended) return 0;
  const ordered = stopsOnRoute(all, route);
  const sv = state.served || {}, sk = state.skipped || {};
  const from = liveFrom(ordered, state.lastStopId);
  let next = null;
  for (let i = from + 1; i < ordered.length; i++) {
    const s = ordered[i];
    if (String(s.kind || "pickup") !== "pickup" || s.arrival || s.depart) continue;
    if (!booked.has(String(s.id)) || sv[s.id] || sk[s.id]) continue;
    next = s; break;
  }
  const now = Date.now();
  let whenMs = null;
  if (next) {
    const live = await liveEtaMap(env, key, route, all, state, booked, set);
    if (!live || live[next.id] === undefined) return 0;
    whenMs = Number(live[next.id]);
  } else {
    /* GOING BACK FOR A SKIPPED STOP (w2.184.0, Asim, 28 Dec 2026): once no
       other booked stop is left, the first skipped one still to come, from
       the driving phone's own fresh fix to its pin. Still never the
       timetable. Go to Church takes it out (skipsPending). */
    const pend = skipsPending(state, ordered).filter((s) => booked.has(String(s.id)));
    if (!pend.length) return 0;
    next = pend[0];
    const lv = await liveGet(env, state.trip);
    if (!lv || lv.lat === null || lv.lat === undefined || lv.lng === null || lv.lng === undefined) return 0;
    if (now - Number(lv.fix_at) > LIVE_FRESH_MS) return 0;
    const fix = { lat: Number(lv.lat), lng: Number(lv.lng) };
    if (!hasPin(fix) || !hasPin(next)) return 0;
    whenMs = now + driveMinutes(fix, next, set) * 60000;
  }
  if (whenMs - now > NEAR_MINUTES * 60000) return 0;
  /* NOT TWICE (w2.184.0, audit 28 Dec 2026): a phone the last tap already
     told NEAR_MINUTES or less on this run (last_eta is cleared at Start
     trip) has had its cue; two booked stops close together sent both. */
  const subs = (await subsAtStop(env, key, next.id)).filter((x) =>
    x.last_eta === null || x.last_eta === undefined || x.last_eta === "" || Number(x.last_eta) > NEAR_MINUTES);
  if (!subs.length) return 0;
  const ok = "near:" + key + ":" + state.trip + ":" + next.id;
  const once = await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
    .bind(ok, JSON.stringify({ at: now })).run();
  if (once && once.meta && typeof once.meta.changes === "number" && once.meta.changes === 0) return 0;
  return await wakeOnce(env, ok, subs, "near|" + key + "|" + next.id + "|" + state.trip,
                        { route, stop: next.stop });
}

/* AN UNDO PUTS RIGHT WHAT IT TOLD, from w2.57.0 (Asim, 11 Oct 2026).

   A tap taken back can leave people told something that is no longer true:
   "The bus has gone past" or "Picked up" from a tap at the wrong kerb, or
   "Nobody there" at their own stop. Whatever told them (the tap's own push,
   or a later one that read the record while the wrong tap was on it), the
   words came from the record, so the test is the record: each stop's
   verdict before the Undo against after it. A stop whose verdict changed
   has its booked phones woken again, but only phones a push has reached
   since the undone tap went on the record; anybody not woken since was told
   nothing wrong. The words are pushWhat's, so they say what is true now:
   the estimate, Picked up, or gone past from another tap.

   Read from the record, so a send that arrives twice changes nothing the
   second time and sends nothing. Not once the run has ended: a phone then
   reads about next Sunday, not this bus. */
function stopVerdicts(state, stops, route) {
  const line = stops.filter((s) => s.route === route);
  const served = (state && state.served) || {};
  const out = {};
  for (let i = 0; i < line.length; i++) {
    const hit = served[line[i].id];
    if (hit) {
      out[line[i].id] = TAP_EMPTY.indexOf(String(hit.event || "").toLowerCase()) !== -1 ? "empty" : "picked";
      continue;
    }
    const sk = state && state.skipped && state.skipped[line[i].id];
    if (sk) { out[line[i].id] = sk.gone ? "church" : "skipped"; continue; }
    out[line[i].id] = line.slice(i + 1).some((x) => served[x.id]) ? "passed" : "open";
  }
  return out;
}

/* Who is owed a correction, read straight after the record changes and
   before the same send's own taps wake anybody. */
async function undoFixes(env, key, route, stops, before, since) {
  let state = null;
  try { state = await tripState(env, key, route); } catch (e) { return []; }
  if (!state || state.ended) return [];
  const after = stopVerdicts(state, stops, route);
  const out = [];
  for (const s of stops.filter((x) => x.route === route && !x.arrival)) {
    if (before[s.id] === after[s.id]) continue;
    const subs = (await subsAtStop(env, key, s.id)).filter((x) => (Number(x.seen) || 0) >= since);
    if (subs.length) out.push({ stop: s, was: subs.map((x) => ({ id: x.id, last: String(x.last || "") })) });
  }
  return out;
}

/* Sent after the send's own taps have had their say. A phone one of them
   has just woken has already been told what is true now (pushWhat reads the
   record), so it is left alone rather than buzzed twice: the switch from
   Picked up to Nobody here tells its stop "Nobody there" once. */
async function wakeAfterUndo(env, key, route, fixes, when) {
  let n = 0;
  for (const f of fixes) {
    const was = {};
    for (const x of f.was) was[x.id] = x.last;
    const subs = (await subsAtStop(env, key, f.stop.id))
      .filter((x) => was[x.id] !== undefined && String(x.last || "") === was[x.id]);
    n += await wake(env, subs, "fix|" + key + "|" + f.stop.id + "|" + when, { route, stop: f.stop.stop });
  }
  return n;
}

/* ASKING PEOPLE TO BOOK FOR SUNDAY.

   Two nudges a week, neither of them about a bus that is running:

     the afternoon after the run   bookings for next Sunday have just opened
     midweek                       you still have not booked

   WHO GETS THEM: anybody whose phone has asked to be told things and who has
   no seat booked for the Sunday that is currently open. Somebody who has
   already booked is not chased, which is the whole point of the second one.

   AND, FROM w2.19.0, ONCE FOR A MAN WITH A SEAT. A window marked booked also
   tells everybody who has booked what they have booked: the stop, the time
   and the seats. Saturday evening is the one marked, so the last word before
   the morning is his own booking, while there is still time to change it or
   give the seat back. Before this his only reminder was the Sunday morning
   message. Tagged per Sunday and per day, apart from the nudge's tag, so it
   goes once in its window and a nudge he had earlier in the week does not
   stop it.

   AT MOST ONE A WEEK EACH, which is a ruling and not a guess: both windows
   share one tag per person per Sunday, so a man who was nudged on Sunday
   afternoon is left alone on Thursday even if he still has not booked. If you
   would rather the persistent non-booker heard twice, set oncePerWeek false
   in config.js and the two get their own tags.

   NOTHING AT NIGHT. The windows are daytime by default, but a setting can be
   changed and a reminder to book a seat is a convenience — it does not get to
   wake anybody up. The Sunday morning messages are deliberately NOT subject
   to this: a bus that is coming is not a convenience.

   A window rather than a moment, like every other sweep here, because this
   Worker has no clock of its own and runs when Apps Script calls in. */
async function wakeBookingReminders(env) {
  const rules = await bookingRules(env);
  if (!rules.on) return 0;
  if (quietNow(await passengerRules(env))) return 0;

  const p = londonParts(new Date());
  const mins = p.hh * 60 + p.mi;
  const hit = rules.windows.find((w) =>
    p.dow === w.day && mins >= w.from * 60 && mins <= w.to * 60);
  if (!hit) return 0;

  /* THE SUNDAY BOOKINGS ARE ACTUALLY OPEN FOR. On Sunday afternoon the
     coming one has closed and the open one is a week out; midweek it is the
     coming one. Asked of the same cutoff the booking page itself obeys, so
     the reminder can never point at a Sunday nobody can book. */
  const now = runSunday();
  const target = bookingsClosed(now) ? keyAddWeeks(now, 1) : now;

  const booked = {};
  for (const b of await liveBookings(env, target)) {
    if (!(Number(b.seats) > 0)) continue;
    if (b.device && !b.pid) booked["d:" + b.device] = 1;
    if (b.pid) booked["p:" + b.pid] = 1;
  }

  const subs = await subsWhere(env, "role <> 'driver'", []);

  /* AN EVENT'S LINE FIRST (w2.218.0, audit PR 1-323, Asim 31 Dec 2026: "Go.
     All"). A Wednesday or Saturday event whose bookings close at 18:00 sends
     "Your bus tonight" in the same minute as this line, and a phone holds one
     line at a time: the Sunday line was never shown. A phone booked on it
     gets that first and this one 5 minutes after it has had it (5 minutes
     after the event's line starts, if its push has not landed). */
  const evFirst = await spLineFirst(env);

  /* TAGGED BY THE DAY, NOT BY THE WINDOW'S PLACE IN THE LIST.

     An index would mean reordering the list re-nudged everybody who had
     already been told, for no change at all. The day is the thing a person
     experiences, so it is the thing the tag is made of.

     Two windows on the same day therefore share a tag and send once between
     them. That is the right way round: it reads as one nudge with a longer
     chance of catching a sweep, which is what it is. */
  const tag = rules.oncePerWeek
    ? "book|" + target
    : "book|" + target + "|d" + hit.day;

  const bookedTag = "booked|" + target + "|d" + hit.day;

  let n = 0, nBook = 0, nBooked = 0;
  for (const sub of subs) {
    if (await evFirst(sub)) continue;
    const has = (sub.ref && booked["d:" + sub.ref]) || (sub.pid && booked["p:" + sub.pid]);
    if (has) {
      if (hit.booked) nBooked += await wake(env, [sub], bookedTag);
      continue;
    }
    nBook += await wake(env, [sub], tag);
  }
  n = nBook + nBooked;
  /* Once a window, from its first sweep, whatever it reached. */
  await trail(env, { once: "p|book|" + target + "|d" + hit.day, title: "Booking reminders",
                     line: "p|" + sentGroup(tag),
                     body: "Book your seat: " + trailPhones(nBook, "passenger") + "." +
                           (hit.booked ? " You are booked: " + trailPhones(nBooked, "passenger") + "." : "") });
  return n;
}

/* Whether a phone waits for an event's "Your bus tonight" before the Sunday
   line (w2.218.0): booked on an event today whose line is going now, and it
   has not had that line 5 minutes ago (nor has 5 minutes passed since the
   line started). */
const SP_LINE_GAP_MS = 5 * 60000;
async function spLineFirst(env) {
  const now = Date.now();
  const today = londonKey(new Date(now));
  const evs = [];
  for (const sp of specialsOpen()) {
    if (!sp || sp.key !== today) continue;
    const close = specialCloseAt(sp);
    if (!close || now < close.getTime()) continue;
    const jFrom = isJourney(sp) ? londonMoment(sp.key, minHHMM(Math.max(0, hhmmMin(sp.church) - 120))).getTime() : 0;
    const from = Math.max(close.getTime(), jFrom || specialStart(sp).getTime());
    if (now < from) continue;
    try { if (now >= spSendUntil(sp, await nightStops(env, sp), from)) continue; } catch (e) { continue; }
    const booked = {};
    try {
      for (const b of await liveBookings(env, sp.key)) {
        if (!(Number(b.seats) > 0)) continue;
        if (b.device && !b.pid) booked["d:" + b.device] = 1;
        if (b.pid) booked["p:" + b.pid] = 1;
      }
    } catch (e) {}
    evs.push({ sp, from, booked });
  }
  return async (sub) => {
    for (const ev of evs) {
      if (!((sub.ref && ev.booked["d:" + sub.ref]) || (sub.pid && ev.booked["p:" + sub.pid]))) continue;
      let had = 0;
      for (const rt of ["North", "South", "Hired"]) had = Math.max(had, await wkAt(env, "morn|" + ev.sp.key + "|" + rt, sub.id));
      if (had ? now - had < SP_LINE_GAP_MS : now - ev.from < SP_LINE_GAP_MS) return true;
    }
    return false;
  };
}

/* A SPECIAL EVENT'S PASSENGERS (w2.172.0, audit 27 Dec 2026, Asim: yes).
   Book your seat: every passenger phone with no seat on it, the day before
   bookings close and on the day, each from 12:00 to 14:00 (the Sunday
   nudges go at 18:00, so the two never meet). Your bus tonight: every phone
   with a seat, once, in the 90 minutes after bookings close (12:00 at the
   earliest, when its night becomes the run day). */
const SP_NUDGE_FROM = 12 * 60, SP_NUDGE_TO = 14 * 60;
const SP_TONIGHT_MS = 90 * 60000;
/* LATE, NOT LOST (w2.198.0, resilience pass on PR 303, Asim: "Go"). With
   the server stopped for longer than the 90 minutes after close, "Your bus
   tonight" and "You are driving tonight" never went. Now either is still
   sent late, up to 15 minutes before the night's first departure (a
   journey: its Church time), whichever is later. */
const SP_LATE_BEFORE_MS = 15 * 60000;
function spSendUntil(sp, all, from) {
  let first = NaN;
  if (isJourney(sp)) first = hhmmMin(sp.church);
  else for (const x of (all || [])) {
    if (!x || !x.depart || !x.time) continue;
    const m = hhmmMin(x.time);
    if (!isNaN(m) && (isNaN(first) || m < first)) first = m;
  }
  const dep = isNaN(first) ? null : londonMoment(sp.key, minHHMM(first));
  return Math.max(from + SP_TONIGHT_MS, dep ? dep.getTime() - SP_LATE_BEFORE_MS : 0);
}
async function wakeSpecialPassengers(env) {
  const now = Date.now();
  const p = londonParts(new Date(now));
  const mins = p.hh * 60 + p.mi;
  const today = londonKey(new Date(now));
  let n = 0;
  for (const sp of specialsOpen()) {
    const close = specialCloseAt(sp);
    if (!close) continue;
    if (now < close.getTime()) {
      const closeDay = sp.closeDate || sp.key;
      const which = today === closeDay ? 2 : today === shiftDays(closeDay, -1) ? 1 : 0;
      if (!which || mins < SP_NUDGE_FROM || mins > SP_NUDGE_TO) continue;
      /* Both routes called off (w2.176.0): nobody is asked to book. */
      if (String(sp.status || "") === "Cancelled/declined") continue;
      const rules = await bookingRules(env);
      if (!rules.on) continue;
      const tag = "spbook|" + sp.key + "|" + which;
      const once = await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
        .bind("spnudge|" + sp.key + "|" + which, JSON.stringify({ at: now })).run();
      if (once && once.meta && typeof once.meta.changes === "number" && once.meta.changes === 0) continue;
      const booked = {};
      for (const b of await liveBookings(env, sp.key)) {
        if (!(Number(b.seats) > 0)) continue;
        if (b.device && !b.pid) booked["d:" + b.device] = 1;
        if (b.pid) booked["p:" + b.pid] = 1;
      }
      let r = 0;
      for (const sub of await subsWhere(env, "role <> 'driver'", [])) {
        if ((sub.ref && booked["d:" + sub.ref]) || (sub.pid && booked["p:" + sub.pid])) continue;
        r += await wake(env, [sub], tag);
      }
      n += r;
      await trail(env, { once: "p|" + tag, title: "Booking reminders",
                         body: String(sp.name || "") + ", " + shortDay(sp.key) + ". Book your seat: " + trailPhones(r, "passenger") + "." });
      continue;
    }
    /* A journey (w2.191.0): two hours before it departs Church. */
    const jFrom = isJourney(sp) ? londonMoment(sp.key, minHHMM(Math.max(0, hhmmMin(sp.church) - 120))).getTime() : 0;
    const from = Math.max(close.getTime(), jFrom || specialStart(sp).getTime());
    if (now < from || today !== sp.key) continue;
    if (now >= spSendUntil(sp, await nightStops(env, sp), from)) continue;
    /* With the night's plan in it (w2.209.0): made now if not yet. */
    if (!isJourney(sp)) {
      let row0 = null;
      try { row0 = await getRotaRow(env, sp.key); } catch (e) {}
      const rts = routeNames(pickupsAndArrivals(await nightStops(env, sp, { noPlan: true }))).filter((rt) => !routeCancelled(row0, rt));
      await planEnsure(env, sp, rts);
    }
    const once = await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
      .bind("sptonight|" + sp.key, JSON.stringify({ at: now })).run();
    /* TRIED AGAIN (w2.210.0, audit PR 313, Asim: "proceed"): after the
       first sweep, every minute of the window, a booked phone on a running
       route that has never had the line (a push that failed, a seat added
       since) gets it, as a Sunday's 07:00 line does. Once per phone: the
       line marks each phone that got it. */
    const again = once && once.meta && typeof once.meta.changes === "number" && once.meta.changes === 0;
    const owed = async (list, route) => {
      if (!again) return list;
      const out = [];
      for (const sub of list) if (!(await wkAt(env, "morn|" + sp.key + "|" + route, sub.id))) out.push(sub);
      return out;
    };
    const stops = pickupsAndArrivals(await nightStops(env, sp));
    const words = [];
    let late = 0;
    const offRow = await getRotaRow(env, sp.key);
    for (const route of routeNames(stops)) {
      /* A route called off (w2.176.0) has had its own words. */
      if (routeCancelled(offRow, route)) continue;
      let r = 0;
      for (const s of stops.filter((x) => x.route === route && !x.arrival)) {
        /* Marked per phone (w2.202.0), so a "No bus" after it can be told apart. */
        r += await wake(env, await owed(await subsAtStop(env, sp.key, s.id), route), "morn|" + sp.key + "|" + route, { route, stop: s.stop }, "off|" + sp.key + "|" + route);
      }
      n += r; late += r;
      words.push((isJourney(sp) ? journeyBusName(route) : route) + ": " + trailPhones(r, "passenger") + ".");
    }
    if (isJourney(sp) && Number(sp.bus3) > 0 && !journeyAllOff(sp, offRow)) {
      const r = await wake(env, await owed(await subsAtStop(env, sp.key, JOURNEY_BUS3), "Hired"), "morn|" + sp.key + "|Hired", { route: "Hired", stop: "Church" }, "off|" + sp.key + "|Hired");
      n += r; late += r;
      words.push("Bus 3: " + trailPhones(r, "passenger") + ".");
    }
    if (again) { if (late) await trail(env, { title: "Your bus " + spDayWord(sp.key), body: "Sent late: " + trailPhones(late, "passenger") + "." }); continue; }
    if (words.length) await trail(env, { once: "p|morn|" + sp.key, title: "Your bus " + spDayWord(sp.key), body: words.join(" ") });
  }
  return n;
}

/* What a phone woken for a special event's booking reminder reads: the
   seat if it has one by now, else the reminder. */
async function specialNudgeWords(env, sub, key, which) {
  const sp = specialList().find((x) => x && x.key === key) || null;
  if (!sp) return null;
  const name = String(sp.name || "");
  const rows = await liveBookings(env, key);
  const mine = rows.find((b) => Number(b.seats) > 0 &&
    ((sub.ref && !b.pid && b.device === sub.ref) || (sub.pid && b.pid === sub.pid))) || null;
  if (mine) {
    const st = (await nightStops(env, sp)).find((x) => String(x.id) === String(mine.stopId)) || null;
    return { ok: true, tag: "book", url: "./", title: "You are booked for " + name,
             body: ((st && st.stop) || mine.stop || "") + (st && st.time ? ", " + st.time : "") + "." };
  }
  const closeDay = sp.closeDate || sp.key, clock = String(sp.close || "18:00");
  if (Number(which) === 2) {
    /* Calm, as the Sunday's (w2.176.0, audit 27 Dec 2026): not "Last chance". */
    return { ok: true, tag: "book", url: "./", title: "Book your seat(s) for " + name,
             body: "Bookings close at " + clock + " today." };
  }
  return { ok: true, tag: "book", url: "./", title: "Book your seat(s) for " + name + ", " + shortDay(sp.key),
           body: "Bookings close at " + clock + " on " + shortDay(closeDay) + "." };
}

/* THE FIRST MESSAGE OF THE DAY, at the same time the drivers are told.

   Before this, the earliest a passenger heard anything was Start trip, which
   is the moment the bus pulls out — too late to be useful to anybody who was
   not already ready. This goes in the same Sunday morning window as "You are
   driving today", so the two halves of the morning are told at the same time.

   A window rather than a moment, for the same reason the driver's is: this
   Worker has no clock and runs when Apps Script calls in every five minutes.
   The tag sees to it that the first sweep inside the window is the only one
   that sends. */
/* 07:00 from w2.134.0 (Asim, 19 Dec 2026): bookings close at 06:00 and the
   day plan is made in the minute after, so the morning message and "You are
   driving today" go at 07:00, not 07:30. Until 08:30 as before. */
/* Until 09:30 (w2.198.0, failure test on Sunday 3 Jan, Asim: "I want to be
   sure that nothing will fail abruptly"): with the server stopped from
   06:58 to 08:40 neither message went at all. Late is still worth sending
   until 15 minutes before the first bus leaves (09:45). */
const MORNING_FROM_MIN = 7 * 60;
const MORNING_TO_MIN = 9 * 60 + 30;

/* Whether "Your bus today" is still owed to this phone this morning: in its
   window, and never sent, or a "No bus" reached it since (w2.199.0). */
async function wkAt(env, tag, subId) {
  const r = await env.DB.prepare("SELECT v FROM settings WHERE k=?").bind("wk|" + tag + "|" + subId).first();
  try { return r ? Number(JSON.parse(r.v).at) || 1 : 0; } catch (e) { return 1; }
}
async function morningOwed(env, key, route, sub) {
  const p = londonParts(new Date());
  const mins = p.hh * 60 + p.mi;
  if (p.dow !== 0 || mins < MORNING_FROM_MIN) return false;
  try { if (!(await passengerRules(env)).morningMessage) return false; } catch (e) { return false; }
  const morn = await wkAt(env, "morn|" + key + "|" + baseRoute(route), sub.id);
  const off = await wkAt(env, "off|" + key + "|" + baseRoute(route), sub.id);
  if (mins <= MORNING_TO_MIN) return !morn || off > morn;
  /* After 09:30, only a phone told "No bus" whose route is back on and has
     not started (wakeBackOn, w2.202.0). */
  if (!(off && off > morn)) return false;
  try {
    if (notLeftFrom(await getStops(env), key, baseRoute(route), Date.now())) return false;
    const tr = await tripState(env, key, baseRoute(route)); return !(tr && tr.started);
  } catch (e) { return false; }
}

/* An event's "Your bus tonight" still to reach this phone (w2.211.0): it
   has gone to others, this phone has not had it, and its window is open, so
   the next minute's sweep sends it. */
async function tonightOwed(env, key, route, sub) {
  const sp = specialFor(key);
  if (!sp || isJourney(sp)) return false;
  try {
    if (!(await env.DB.prepare("SELECT k FROM settings WHERE k=?").bind("sptonight|" + key).first())) return false;
    if (await wkAt(env, "morn|" + key + "|" + baseRoute(route), sub.id)) return false;
    /* Not while its push is failing (w2.212.0, audit PR 316, Asim: "Do
       all"): if it never lands before the window shuts, that phone had
       neither line. "New time at" goes; the sweep sends the tonight line
       again while it is owed. */
    if (await env.DB.prepare("SELECT k FROM settings WHERE k=?").bind("pr|" + sub.id).first()) return false;
    const close = specialCloseAt(sp);
    const from = Math.max(close ? close.getTime() : 0, specialStart(sp).getTime());
    return Date.now() < spSendUntil(sp, await nightStops(env, sp), from);
  } catch (e) { return false; }
}

/* PUT BACK ON LATE (w2.202.0, audit PR 306, Asim: "Yes"). A route called off
   and put back on after 09:30, when "Your bus today" has stopped going: each
   phone told "No bus" gets it again, once each putting back, until the run
   starts or "No word yet that your bus has left" takes over (it says the
   bus is on, and a second line would wake it again). A phone never told
   "No bus" is not woken. */
async function wakeBackOn(env) {
  const rules = await passengerRules(env);
  if (!rules.morningMessage) return 0;
  const p = londonParts(new Date());
  if (p.dow !== 0 || p.hh * 60 + p.mi <= MORNING_TO_MIN) return 0;
  const key = runSunday();
  if (key !== londonKey(new Date())) return 0;
  const all = await getStops(env);
  const stops = pickupsAndArrivals(all);
  let rotaRow = null;
  try { rotaRow = await getRotaRow(env, key); } catch (e) { return 0; }
  const off = cancelledRoutes(rotaRow, stops);
  let n = 0;
  for (const route of routeNames(stops)) {
    if (off.indexOf(route) !== -1) continue;
    if (notLeftFrom(all, key, route, Date.now())) continue;
    try { const tr = await tripState(env, key, route); if (tr && tr.started) continue; } catch (e) { continue; }
    let r = 0;
    for (const s of stops.filter((x) => x.route === route && !x.arrival)) {
      const subs = [];
      for (const sub of await subsAtStop(env, key, s.id)) {
        const o = await wkAt(env, "off|" + key + "|" + route, sub.id);
        if (o && o > Math.max(await wkAt(env, "morn|" + key + "|" + route, sub.id), await wkAt(env, "bon|" + key + "|" + route, sub.id))) subs.push(sub);
      }
      r += await wake(env, subs, "morn|" + key + "|" + route, { route, stop: s.stop }, "off|" + key + "|" + route);
    }
    n += r;
    if (r) await trail(env, { title: route + ": Your bus today", body: "Back on. To " + trailPhones(r, "passenger") + "." });
  }
  return n;
}

/* The same for a special event put back on after its one "Your bus
   tonight" has gone (w2.202.0): each phone told "No bus" for it hears its
   bus again, once each calling off, until the run starts (a journey: until
   it departs). */
async function wakeSpecialBackOn(env) {
  let n = 0;
  const now = Date.now();
  for (const sp of specialsOpen()) {
    if (londonKey(new Date()) !== sp.key) continue;
    const told = await env.DB.prepare("SELECT k FROM settings WHERE k=?").bind("sptonight|" + sp.key).first();
    if (!told) continue;
    if (now >= specialEnd(sp).getTime()) continue;
    if (isJourney(sp)) { const dep = londonMoment(sp.key, sp.church); if (dep && now >= dep.getTime()) continue; }
    let rotaRow = null;
    try { rotaRow = await getRotaRow(env, sp.key); } catch (e) { continue; }
    const stops = pickupsAndArrivals(await nightStops(env, sp));
    let all = [];
    try { all = await getStops(env); } catch (e) {}
    const hired = isJourney(sp) && Number(sp.bus3) > 0;
    if (hired) stops.push({ id: JOURNEY_BUS3, route: "Hired", stop: "Church", arrival: false });
    for (const route of routeNames(stops).concat(hired && routeNames(stops).indexOf("Hired") === -1 ? ["Hired"] : [])) {
      if (route === "Hired" ? journeyAllOff(sp, rotaRow) : routeCancelled(rotaRow, route)) continue;
      if (!isJourney(sp)) { try { if (notLeftFrom(all, sp.key, route, now)) continue; } catch (e) {} try { const tr = await tripState(env, sp.key, route); if (tr && tr.started) continue; } catch (e) { continue; } }
      /* Every "No bus" this route has had, by phone, from two indexed range
         reads (w2.207.0, audit PRs 311-312), as wakePutBack: it read the
         whole settings table once per booked phone every minute. */
      const offAt = await noBusTold(env, sp.key, route);
      if (!Object.keys(offAt).length) continue;
      let r = 0;
      const seen = {};
      for (const s of stops.filter((x) => x.route === route && !x.arrival)) {
        for (const sub of await subsAtStop(env, sp.key, s.id)) {
          if (seen[sub.id]) continue;
          seen[sub.id] = 1;
          /* When it was told "No bus": the calling off it answered (a day
             before), or the moment the day's own sweep told it (its day). */
          const at = offAt[String(sub.id)] || 0;
          /* Not if its bus has been told since (the tonight line, or this). */
          if (!at || at <= Math.max(await wkAt(env, "morn|" + sp.key + "|" + route, sub.id), await wkAt(env, "bon|" + sp.key + "|" + route, sub.id))) continue;
          const once = await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
            .bind("spon|" + sp.key + "|" + route + "|" + at + "|" + sub.id, JSON.stringify({ at: now })).run();
          if (once && once.meta && typeof once.meta.changes === "number" && once.meta.changes === 0) continue;
          /* Its "tonight" line may still be the phone's last: cleared, so it can go again. */
          if (sub.last === "morn|" + sp.key + "|" + route) {
            await env.DB.prepare("UPDATE push_subs SET last='' WHERE id=? AND last=?").bind(sub.id, sub.last).run();
            sub.last = "";
          }
          const got = await wake(env, [sub], "morn|" + sp.key + "|" + route, { route, stop: s.stop });
          if (got) {
            try { await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES (?, ?)").bind("wk|morn|" + sp.key + "|" + route + "|" + sub.id, JSON.stringify({ at: Date.now() })).run(); } catch (e) {}
          } else {
            /* Not delivered: tried again next minute. */
            await env.DB.prepare("DELETE FROM settings WHERE k=?").bind("spon|" + sp.key + "|" + route + "|" + at + "|" + sub.id).run();
          }
          r += got;
        }
      }
      n += r;
      if (r) await trail(env, { title: (isJourney(sp) ? journeyBusName(route) : route) + ": back on for " + String(sp.name || ""),
                                body: "To " + trailPhones(r, "passenger") + "." });
    }
  }
  return n;
}
/* WHEN EACH PHONE WAS TOLD "NO BUS" for a day's route, by push sub id
   (w2.206.0, moved here w2.207.0 so the day itself uses it too): the
   Sunday sweep's wk|off marks and a special's spoff keys, from two indexed
   range reads. Empty when nobody was told. */
async function noBusTold(env, key, route) {
  const range = async (pre) => (await env.DB.prepare("SELECT k, v FROM settings WHERE k >= ? AND k < ?")
    .bind(pre, pre + "\uffff").all()).results || [];
  const offAt = {};
  for (const x of await range("wk|off|" + key + "|" + route + "|")) {
    let at = 1; try { at = Number(JSON.parse(x.v).at) || 1; } catch (e) {}
    const id = String(x.k).split("|").slice(4).join("|");
    offAt[id] = Math.max(offAt[id] || 0, at);
  }
  for (const x of await range("spoff|" + key + "|" + route + "|")) {
    const b = String(x.k).split("|");
    const id = b.slice(4).join("|");
    offAt[id] = Math.max(offAt[id] || 0, Number(b[3]) || 0);
  }
  return offAt;
}
/* PUT BACK ON, ANY DAY BEFORE (w2.204.0, audit PR 309, Asim: "All please").
   A Sunday route, a special's route or a journey's bus called off and put
   back on before its day: each phone told "No bus" hears "Bus back on" at
   once, once each putting back. It heard nothing until the day's own line.
   On the day itself the day's lines do it (wakeMorning, wakeBackOn, the
   tonight line, wakeSpecialBackOn). Phones never told "No bus" are not woken. */
async function wakePutBack(env) {
  const today = londonKey(new Date());
  const days = {};
  const sk = runSunday();
  /* THE DAY ITSELF TOO, until its own line has gone (w2.210.0, audit PR
     313, Asim: "proceed"): a Sunday before 07:00, an event before its
     "Your bus tonight". Put back on at 09:00 on an event's day, its
     passengers heard nothing until 18:00. */
  const lp = londonParts(new Date());
  if (sk > today || (sk === today && lp.hh * 60 + lp.mi < MORNING_FROM_MIN)) days[sk] = null;
  for (const sp of specialsOpen()) {
    if (sp.key > today) days[sp.key] = sp;
    else if (sp.key === today && !(await env.DB.prepare("SELECT k FROM settings WHERE k=?").bind("sptonight|" + sp.key).first())) days[sp.key] = sp;
  }
  /* Every "No bus" a day's route has had, by phone, from two indexed range
     reads (w2.206.0, audit PR 310): the Sunday sweep's wk|off marks and a
     special's spoff keys. A route nobody was told "No bus" for costs
     nothing more; it used to read the whole settings table per phone. */
  let n = 0;
  for (const key of Object.keys(days)) {
    const sp = days[key] || specialFor(key) || null;
    let rotaRow = null;
    try { rotaRow = await getRotaRow(env, key); } catch (e) { continue; }
    const stops = pickupsAndArrivals(sp ? await nightStops(env, sp) : await getStops(env, key));
    if (isJourney(sp) && Number(sp.bus3) > 0 && !journeyOff(sp, rotaRow)) stops.push({ id: JOURNEY_BUS3, route: "Hired", stop: "Church", arrival: false });
    let all = null;
    for (const route of routeNames(stops)) {
      if (route !== "Hired" && routeCancelled(rotaRow, route)) continue;
      /* On the day itself, not once its bus is due away or has started:
         "No word yet that your bus has left" says it is on (the grid found
         both going in one minute), and a journey has gone. */
      if (key === today) {
        if (isJourney(sp)) { const dep = londonMoment(key, sp.church); if (dep && Date.now() >= dep.getTime()) continue; }
        else {
          try { if (!all) all = await getStops(env, key); if (notLeftFrom(all, key, route, Date.now())) continue; } catch (e) {}
          try { const tr = await tripState(env, key, route); if (tr && tr.started) continue; } catch (e) { continue; }
        }
      }
      const offAt = await noBusTold(env, key, route);
      if (!Object.keys(offAt).length) continue;
      let r = 0;
      const seen = {};
      for (const s of stops.filter((x) => x.route === route && !x.arrival)) {
        for (const sub of await subsAtStop(env, key, s.id)) {
          if (seen[sub.id]) continue;
          seen[sub.id] = 1;
          const at = offAt[String(sub.id)] || 0;
          if (!at) continue;
          if (at <= Math.max(await wkAt(env, "morn|" + key + "|" + route, sub.id), await wkAt(env, "bon|" + key + "|" + route, sub.id))) continue;
          /* ONCE PER CALLING OFF, FOR GOOD (w2.206.0, audit PR 310): the wk|
             marks above are tidied after 7 days, and an event put back on
             weeks ahead was told again every week. This key is kept until
             its day has gone. Given back if the send fails. */
          const onceK = "bon1|" + key + "|" + route + "|" + at + "|" + sub.id;
          const once = await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)").bind(onceK, "1").run();
          if (once && once.meta && typeof once.meta.changes === "number" && once.meta.changes === 0) continue;
          /* Its last line may be an older "Bus back on": cleared, so this one goes. */
          if (sub.last === "bon|" + key + "|" + route) {
            await env.DB.prepare("UPDATE push_subs SET last='' WHERE id=? AND last=?").bind(sub.id, sub.last).run();
            sub.last = "";
          }
          const got = await wake(env, [sub], "bon|" + key + "|" + route, { route, stop: s.stop }, undefined, true);
          if (!got) { try { await env.DB.prepare("DELETE FROM settings WHERE k=?").bind(onceK).run(); } catch (e) {} }
          r += got;
        }
      }
      n += r;
      if (r) await trail(env, { title: (isJourney(sp) ? journeyBusName(route) : route) + ": Bus back on" + (sp ? " for " + String(sp.name || "") : ""),
                                body: "To " + trailPhones(r, "passenger") + "." });
    }
  }
  return n;
}
/* What a phone told "Bus back on" reads (w2.204.0). */
async function backOnWords(env, sub, key, route) {
  const sp = specialFor(key);
  let mine = null;
  try { mine = bookingFor(await liveBookings(env, key), sub.pid || "", sub.ref || ""); } catch (e) {}
  const day = sp ? shortDay(key) : "Sunday";
  /* One fact per line (w2.206.0, audit PR 310): it said Sunday twice. */
  if (isJourney(sp)) {
    const rt = mine ? (mine.stopId === JOURNEY_BUS3 ? "Hired" : mine.stopId === JOURNEY_PICK.South ? "South" : "North") : route;
    return { ok: true, tag: "bus", url: "./", title: "Bus back on",
             body: String(sp.name || "") + ". " + day + " " + String(sp.church || "") + ", Church. " + journeyBusName(rt) + "." };
  }
  let time = "";
  if (mine) {
    try {
      const st = (sp ? await nightStops(env, sp) : await getStops(env, key)).find((x) => x && x.id === mine.stopId);
      time = st ? String(st.time || "") : "";
    } catch (e) {}
  }
  /* No booking read (w2.207.0, audit PRs 311-312): the route instead of
     the stop, so the line still says which bus. */
  const stop = String((mine && mine.stop) || "") || (route ? String(route) + " bus" : "");
  return { ok: true, tag: "bus", url: "./", title: "Bus back on",
           body: (sp ? String(sp.name || "") + ". " : "") + (stop ? stop + ", " : "") + day + (time ? " " + time : "") + "." };
}
async function wakeMorning(env) {
  const rules = await passengerRules(env);
  if (!rules.morningMessage) return 0;

  const p = londonParts(new Date());
  const mins = p.hh * 60 + p.mi;
  if (p.dow !== 0 || mins < MORNING_FROM_MIN || mins > MORNING_TO_MIN) return 0;

  const key = runSunday();
  const all = await getStops(env);
  const stops = pickupsAndArrivals(all);

  /* A route the Rota has called off says so through wakeCancelled, which
     outranks this and has already run. Telling somebody his bus comes at ten
     past ten and then that it is not running at all, in that order, is worse
     than saying nothing. */
  let rotaRow = null;
  try { rotaRow = await getRotaRow(env, key); } catch (e) {}
  const off = cancelledRoutes(rotaRow, stops);

  let n = 0;
  const words = [];
  for (const route of routeNames(stops)) {
    if (off.indexOf(route) !== -1) continue;
    let r = 0;
    for (const s of stops.filter((x) => x.route === route && !x.arrival)) {
      r += await wake(env, await subsAtStop(env, key, s.id), "morn|" + key + "|" + route,
                      { route, stop: s.stop }, "off|" + key + "|" + route);
    }
    n += r;
    words.push(route + ": " + trailPhones(r, "passenger") + ".");
  }
  if (words.length) {
    await trail(env, { once: "p|morn|" + key, title: "Your bus today", body: words.join(" ") });
  }
  /* Done for this Sunday, for the sheet's watch on it (morningWatch in
     Code.gs, from w2.61.0): the sheet emails if this is missing by 07:10. */
  try { await cachePut(env, "morning_done", { key: key, at: Date.now(), phones: n }).run(); } catch (e) {}
  return n;
}


/* Who the rota puts on a route, cover first. The cover column wins whenever
   it is filled, which is the whole reason it exists. */
/* IS THIS ROUTE OFF TODAY.

   Read off the Rota's one Status column, which is where the coordinator
   already records what happened to a Sunday. Three of its values mean a bus
   is not coming:

     Cancelled/declined   neither route runs
     North cancelled      North is off, South runs as normal
     South cancelled      South is off, North runs as normal

   One column and not two, because the tab has one Status cell per Sunday and
   adding a pair of per-route columns would mean migrating every existing
   sheet for a fact that is already expressible. A Sunday can only be one of
   these things at a time anyway: a morning where one bus is off is not also
   a morning with a change requested.

   Matched on the whole trimmed string. Substring matching here would make
   "South cancelled" true for a route called "South West" the day somebody
   adds one. */
function routeCancelled(rotaRow, routeIn) {
  const route = baseRoute(routeIn);
  const st = String((rotaRow && rotaRow.status) || "").trim().toLowerCase();
  if (!st) return false;
  if (st === "cancelled/declined") return true;
  return st === String(route || "").trim().toLowerCase() + " cancelled";
}

/* Every route that is off today, as a list, for the pages that need to grey
   out more than one thing. */
function cancelledRoutes(rotaRow, stops) {
  return routeNames(stops).filter((rt) => routeCancelled(rotaRow, rt));
}

function rotaDriverFor(rotaRow, routeIn) {
  if (!rotaRow) return "";
  const route = baseRoute(routeIn);
  return String((route === "South" ? (rotaRow.south_cover || rotaRow.south)
                                   : (rotaRow.north_cover || rotaRow.north)) || "").trim();
}

/* THE VEHICLE CHECK'S OWN TIME, from w2.60.0 (Asim, 14 Oct 2026).

   The departure time less the check: 20 minutes for the pre-drive check, 30
   for a coordinator, whose app opens on the full inspection. Worked out from
   the Bus Stops tab's Depart row, so a timetable change moves both times. */
const CHECK_LEAD_MIN = 20;
const CHECK_LEAD_FULL_MIN = 30;

function hhmmLess(hhmm, mins) {
  const [h, m] = String(hhmm || "").split(":").map(Number);
  if (isNaN(h) || isNaN(m)) return "";
  const t = ((h * 60 + m - mins) % 1440 + 1440) % 1440;
  return p2(Math.floor(t / 60)) + ":" + p2(t % 60);
}

async function checkLeadFor(env, who) {
  try {
    const rules = await authRules(env);
    const row = await env.DB.prepare(
      "SELECT role FROM drivers WHERE active = 1 AND lower(trim(name)) = lower(trim(?))")
      .bind(String(who || "")).first();
    if (row && rules.roles.indexOf(String(row.role || "").trim().toLowerCase()) !== -1) {
      return CHECK_LEAD_FULL_MIN;
    }
  } catch (e) {}
  return CHECK_LEAD_MIN;
}

/* Depart and check, "HH:MM" each, or null when the route has no Depart row. */
async function checkTimesFor(env, all, route, who) {
  const d = departStopFor(all, route);
  if (!d || !d.time) return null;
  const lead = await checkLeadFor(env, who);
  return { depart: d.time, check: hhmmLess(d.time, lead), lead };
}

/* A SPECIAL'S DRIVER TIMES (w2.209.0, Asim 29 Dec 2026): leaving Church
   (a journey: its Church time), planned from booked stops once bookings
   close; the check time only when Vehicle check needed is ticked. */
async function specialDutyTimes(env, sp, all, route, who) {
  const depart = isJourney(sp) ? String(sp.church || "") : ((departStopFor(all, route) || {}).time || "");
  if (!depart) return null;
  let check = "";
  if (sp.check) { try { check = hhmmLess(depart, await checkLeadFor(env, who)); } catch (e) {} }
  return { depart, check };
}

/* A CHECK STARTED, told by the phone when its first stage opens. Kept for
   the day, by the driver's name and by the bus, so neither check push goes
   to somebody halfway through one. */
function checkGoKey(day, what) {
  return "chkgo|" + day + "|" + String(what || "").trim().toLowerCase();
}

async function markCheckStarted(env, who, reg) {
  const day = londonKey(new Date());
  const v = { at: Date.now() };
  try {
    await env.DB.prepare("DELETE FROM settings WHERE k LIKE 'chkgo|%' AND k NOT LIKE ?")
      .bind("chkgo|" + day + "|%").run();
  } catch (e) {}
  if (String(who || "").trim()) await cachePut(env, checkGoKey(day, who), v).run();
  if (String(reg || "").trim()) await cachePut(env, checkGoKey(day, reg), v).run();
}

async function handleCheckGo(env, body) {
  const c = (body && body.checkgo) || {};
  const who = String(c.driver || "").trim().slice(0, 80);
  const reg = String(c.reg || "").trim().slice(0, 20);
  if (!who && !reg) return json({ ok: false, error: "nothing named" });
  /* His key, from w2.80.0 (audit, 4 Nov): without it anybody could mark his
     check started and so silence the "check due" and "late" nudges. */
  if (!(await driverSureOf(env, who, body && body.key, false))) return json({ ok: false, error: "pin" });
  await markCheckStarted(env, who, reg);
  return json({ ok: true });
}

/* "done" a check is in today for him or his bus, "going" one has started,
   "" neither. */
async function checkProgress(env, who, reg) {
  const me = String(who || "").trim().toLowerCase();
  const bus = String(reg || "").trim().toUpperCase();
  try {
    const checks = await checksToday(env);
    for (const r of Object.keys(checks)) {
      if (bus && r.toUpperCase() === bus) return "done";
      if (me && String(checks[r].driver || "").trim().toLowerCase() === me) return "done";
    }
  } catch (e) {}
  const day = londonKey(new Date());
  try {
    if (me && await cacheGet(env, checkGoKey(day, me))) return "going";
    if (bus && await cacheGet(env, checkGoKey(day, bus))) return "going";
  } catch (e) {}
  return "";
}

/* Where the morning's check stands for the run's driver, or "" when nothing
   needs saying: "due" from the check time, "late" ten minutes after it, both
   until the departure time, and only while no check is in or started. */
async function checkNudgeFor(env, key, route, all, who, reg) {
  if (key !== londonKey(new Date())) return "";
  const ck = await checkTimesFor(env, all, route, who);
  if (!ck) return "";
  const at = londonMoment(key, ck.check), due = londonMoment(key, ck.depart);
  const now = Date.now();
  if (!at || !due || now < at.getTime() || now >= due.getTime()) return "";
  if (await checkProgress(env, who, reg)) return "";
  return now - at.getTime() >= 10 * 60000 ? "late" : "due";
}

/* THE DUTY CARD on the driver app's hub, from w2.60.0: the coming Sunday's
   route, check and departure for the signed-in driver, and on the day where
   the check stands. */
async function handleDuty(env, body) {
  const who = String((body && body.driver) || "").trim();
  if (!who) return json({ ok: false, error: "no driver" });
  /* His key, from w2.80.0 (audit, 4 Nov). Refused, the phone keeps the card
     it last had. */
  if (!(await driverSureOf(env, who, body && body.key, false))) return json({ ok: false, error: "pin" });
  const key = runSunday();
  /* That Sunday's own times (w2.201.0, grid test part two): on a special
     service's day the stops are the event's, and the Sunday card read
     "Sunday 3 Jan, Check 19:57, Depart 20:17". */
  const all = key === runDay() ? await getStops(env) : await getStops(env, key);
  const stops = pickupsAndArrivals(all);
  let rotaRow = null;
  try { rotaRow = await getRotaRow(env, key); } catch (e) {}
  const me = who.toLowerCase();
  /* A run he may hand over (w2.77.0), with his latest ask on it. */
  let hand = null;
  try {
    /* On a special event's night, that night's run (w2.223.0). */
    let hk = runDay();
    let run = await handableRun(env, hk, who, hk === key ? all : await getStops(env));
    for (const k of evHandKeys()) { if (run) break; hk = k; run = await handableRun(env, k, who, await getStops(env)); }
    if (run) hand = { route: run.route, day: hk, ask: await handAskOn(env, run.trip) };
  } catch (e) {}
  const route = routeNames(stops).find((rt) => rotaDriverFor(rotaRow, rt).toLowerCase() === me) || "";
  if (!route) return json({ ok: true, sunday: key, route: "", hand });
  if (routeCancelled(rotaRow, route)) return json({ ok: true, sunday: key, route, off: true, hand });
  const spDay = specialFor(key);
  const ck = spDay ? await specialDutyTimes(env, spDay, all, route, who) : await checkTimesFor(env, all, route, who);
  const out = { ok: true, sunday: key, route, hand,
                depart: ck ? ck.depart : "", check: ck ? ck.check : "", state: "" };
  const p = londonParts(new Date());
  const today = key === londonKey(new Date());
  const early = today && p.hh * 60 + p.mi < 7 * 60 + 31;
  if (today) {
    let reg = "";
    try { reg = (await busFor(env, key, route, await getBuses(env), rotaRow)).reg || ""; } catch (e) {}
    const prog = early ? "" : await checkProgress(env, who, reg);
    if (prog) out.state = prog;
    else if (ck && !early) {
      const at = londonMoment(key, ck.check);
      if (at && Date.now() >= at.getTime() + 10 * 60000) out.state = "late";
      else if (at && Date.now() >= at.getTime()) out.state = "due";
    }
    /* His bus stopped by today's check (w2.201.0, grid test part two): the
       card said "Vehicle check done" in green. At any hour of the day
       (w2.210.0, grid at 03:00 and 06:30): before 07:31 it said nothing
       while the Coordinator App said stopped. */
    try {
      const checks = await checksToday(env);
      const rec = Object.keys(checks).find((r) => reg && r.toUpperCase() === reg.toUpperCase());
      if (rec && checks[rec].state === "stopped") { out.state = "stopped"; out.reg = reg; }
    } catch (e) {}
  }
  return json(out);
}

/* WHAT ONE DRIVER MOST NEEDS TOLD, AND NOTHING ELSE.

   This began as three separate sweeps and that was wrong, in a way the tests
   caught and a Sunday would not have. At half eight on a Sunday with a bus
   stopped by the check, two of them fired in the same pass: the driver's
   pocket buzzed twice, and because the push carries no payload and the phone
   asks what it means afterwards, BOTH buzzes resolved to whichever sweep had
   run last. He would have been told twice that he was driving today, and the
   one thing he actually needed — that his bus was stopped — would have gone
   out over the wire and arrived as nothing.

   So: one decision per route, taken in order of how much it costs to not
   know, and one push. The order is the argument.

     stopped   he is about to drive to a bus he cannot take
     unstarted people are standing at kerbs right now
     unended   the record is open; nobody is inconvenienced
     duty      nothing is wrong at all

   Each still carries its own tag, because the tag is what stops the same
   thing being said twice. It is no longer what decides the words: pushWhat
   works those out from the record at the moment the phone asks. */
async function driverNudgeFor(env, key, route, all, stops, rotaRow, buses) {
  const who = rotaDriverFor(rotaRow, route);
  if (!who) return null;                       /* nobody rostered, nobody to tell */

  let t = null;
  try { t = await tripDriverPayload(env, route); } catch (e) { return null; }
  if (!t) return null;
  /* Stood down (w2.154.0): no Sunday morning alert to a driver whose request
     was approved with nobody covering. Once a run starts it is his again. */
  if (!t.started && await stoodDownOn(env, key, rotaRow, route)) return null;
  /* Between Trip 1 and Trip 2 of a split route (w2.106.0): the one "Time for
     Trip 2" (sweepTripSplit) and nothing else. */
  if (!t.started) {
    try {
      if (await splitActive(env, key, route) && (await splitPhase(env, key, route)).t1Ended) return null;
    } catch (e) {}
  }

  const now = Date.now();

  /* ---- the route is off ------------------------------------------------- */
  /* Above the stopped bus, because a coordinator can call a morning off for
     reasons that have nothing to do with a defect, and a driver who turns up
     to a run that was cancelled has wasted his morning for nothing. */
  if (!t.started && routeCancelled(rotaRow, route)) {
    return { who, tag: "off|" + key + "|" + route };
  }

  /* ---- his bus was stopped by somebody's walkaround --------------------- */
  /* ---- and: it has since been authorised -------------------------------- */
  if (!t.started) {
    let mine = "";
    try { mine = (await busFor(env, key, route, buses, rotaRow)).reg || ""; } catch (e) {}
    if (mine) {
      let checks = {};
      try { checks = await checksToday(env); } catch (e) {}
      const rec = Object.keys(checks).find(
        (reg) => reg.toUpperCase() === mine.toUpperCase());
      const state = rec ? checks[rec].state : "";

      if (state === "stopped") return { who, tag: "stopped|" + key + "|" + mine };

      /* THE OTHER HALF OF A MESSAGE HE HAS ALREADY HAD.

         He was told his bus was stopped and told to ring the coordinator.
         Until now, the answer came back only if he thought to open Stops and
         bookings again — so a man who had been told not to drive had no way
         of hearing that he could, short of checking a screen he had no reason
         to look at.

         Directly under the stopped message and above everything else, because
         it is the same subject and it is the one that is newer. Tagged by the
         CHECK, not by the day: a second walkaround that stops the bus again
         and is authorised again is a second thing worth telling him. */
      if (state === "authorised") {
        const id = String((rec && checks[rec].id) || "");
        return { who, tag: "clear|" + key + "|" + mine + (id ? "|" + id : "") };
      }
    }
  }

  /* ---- the run that never started --------------------------------------- */
  if (!t.started) {
    const d = departStopFor(all, route);
    const due = d && d.time ? londonMoment(key, d.time) : null;
    if (due) {
      const late = now - due.getTime();
      /* Ten minutes, because a driver loading a full bus at the gate is not
         late yet. Ninety, because past that this is the coordinator's problem
         and a third buzz helps nobody. */
      if (late >= 10 * 60000 && late <= 90 * 60000) {
        /* One tag from w2.114.0 (Asim, 25 Nov 2026: send once); it was two,
           at 10 and again at 25 minutes. */
        return { who, tag: "starta|" + key + "|" + route };
      }
      /* ON THE MINUTE, from w2.27.0: the departure time has come. Before
         this the first word was ten minutes late. Once, by its tag. */
      if (late >= 0 && late < 10 * 60000) {
        return { who, tag: "go|" + key + "|" + route };
      }
    }
  }

  /* ---- the vehicle check, from w2.60.0 ---------------------------------- */
  /* Due at the check time and not started ten minutes after it, until the
     departure time takes over. Never while a check is in or under way. */
  if (!t.started) {
    let reg = "";
    try { reg = (await busFor(env, key, route, buses, rotaRow)).reg || ""; } catch (e) {}
    const ck = await checkNudgeFor(env, key, route, all, who, reg);
    if (ck === "late") return { who, tag: "chkl|" + key + "|" + route };
    if (ck === "due") return { who, tag: "chk|" + key + "|" + route };
  }

  /* The run nobody closed is no longer his to close: from w2.53.0 the
     driver app has no End trip, and closeFinishedRuns closes it. */

  /* ---- you are driving today -------------------------------------------- */
  /* A window rather than a moment: this Worker has no clock of its own and
     runs when Apps Script's five minute sync calls in. The tag sees to it
     that the first sweep inside the window is the only one that sends. */
  if (!t.started) {
    const p = londonParts(new Date());
    const mins = p.hh * 60 + p.mi;
    if (p.dow === 0 && mins >= MORNING_FROM_MIN && mins <= MORNING_TO_MIN) {
      return { who, tag: "duty|" + key + "|" + route };
    }
  }

  return null;
}

async function wakeDrivers(env) {
  const key = runSunday();
  const all = await getStops(env);
  const stops = pickupsAndArrivals(all);
  const rotaRow = await getRotaRow(env, key);
  const buses = await getBuses(env);
  let n = 0;

  for (const route of routeNames(stops)) {
    let nudge = null;
    try { nudge = await driverNudgeFor(env, key, route, all, stops, rotaRow, buses); }
    catch (e) { continue; }
    if (!nudge) continue;

    /* nudge.who is the name in the ROTA cell, which is not always spelled the
       way the Drivers tab spells it: a cover typed in by hand on a Saturday
       night is the usual way the two drift apart. A bare = here meant that
       driver was never woken, and nothing anywhere said so. */
    const subs = await driverWakeSubs(env, nudge.who);

    /* Mend the stored route on the way past. pushWhat no longer trusts it, so
       nothing depends on this being right; it just stops the column drifting
       further from the truth every week a man swaps routes. */
    for (const sb of subs) {
      if (sb.route === route) continue;
      try {
        await env.DB.prepare("UPDATE push_subs SET route=? WHERE id=?").bind(route, sb.id).run();
        sb.route = route;
      } catch (e) {}
    }

    /* "Not running today" once a phone (w2.201.0, grid test part two): a
       parked mileage ask on the same phone in between made it go again
       every fifteen minutes on a called-off Sunday afternoon. */
    /* Called off again after it was put back (w2.202.0, audit PR 307, Asim:
       "Yes"): sent again once a running-day line (duty, check, go) has
       reached the phone since. Those lines are marked for it. */
    const tb = nudge.tag.split("|");
    const ons = ["duty", "chk", "chkl", "go", "starta"].map((t) => t + "|" + tb[1] + "|" + tb[2]);
    const isOff = tb[0] === "off";
    const r = await wake(env, subs, nudge.tag, undefined, isOff ? ons : undefined, !isOff && ons.indexOf(nudge.tag) !== -1);
    n += r;
    await trail(env, { once: "d|" + nudge.tag, title: sentTitle(nudge.tag, true),
                       line: "d|" + sentGroup(nudge.tag),
                       body: "To " + nudge.who + ": " + trailPhones(r) + ".", not: [nudge.who] });
  }
  return n;
}

/* STOOD DOWN, from w2.154.0 (Asim, 21 Dec 2026). Approving a cover request
   with nobody covering leaves the driver's name on the Sunday, so the record
   still says whose morning it was. His name, when his request for that
   Sunday is approved, is not a swap, names no cover, and no cover is on the
   route; otherwise "". */
async function stoodDownOn(env, key, rotaRow, route) {
  if (!rotaRow) return "";
  const south = baseRoute(route) === "South";
  if (String((south ? rotaRow.south_cover : rotaRow.north_cover) || "").trim()) return "";
  const who = String((south ? rotaRow.south : rotaRow.north) || "").trim();
  if (!who) return "";
  let reqs = [];
  try { reqs = await coordRequestsView(env, { noCandidates: true }); } catch (e) { return ""; }
  return reqs.some((r) => String(r.sunday || "") === key && r.status === "Approved" &&
    r.type !== "Request a swap" && !String(r.replacement || "").trim() && sameName(r.driver, who)) ? who : "";
}

/* "YOU ARE DRIVING ON SUNDAY", from w2.118.0 (Asim, 27 Nov 2026, built 29
   Nov). Wednesday from 18:00 London, once per route for the coming Sunday:
   the driver on the rota (cover first) is told his route, vehicle check time
   and departure time, the same details as Sunday's "You are driving today".
   His Driver App, and an email from the sheet when no phone of his took it.
   Not a route called off, not a driver who is not active. A coordinator who
   is driving is told too. Until 21:00, so a late sweep still sends it and a
   missed evening does not send it at night. */
const WED_DUTY_FROM = 18 * 60;
const WED_DUTY_TO = 21 * 60;
async function wakeWednesdayDuty(env) {
  const p = londonParts(new Date());
  const mins = p.hh * 60 + p.mi;
  if (p.dow !== 3 || mins < WED_DUTY_FROM || mins >= WED_DUTY_TO) return 0;
  const key = runSunday();
  const row = await getRotaRow(env, key);
  if (!row) return 0;
  const all = await getStops(env, key, { noSplit: true });
  const stops = pickupsAndArrivals(all);
  const list = [];
  for (const route of routeNames(stops)) {
    if (routeCancelled(row, route)) continue;
    const who = rotaDriverFor(row, route);
    if (!who) continue;
    /* Stood down (w2.154.0): the coordinators are told the route needs a
       driver, once, and he is not told he is driving. */
    const down = await stoodDownOn(env, key, row, route);
    if (down) {
      await trail(env, { once: "p|needdrv|" + key + "|" + route, plain: true, kind: "request",
                         go: "sunday/" + key, title: route + " needs a driver",
                         body: shortDay(key) + ". Nobody is covering " + down + "." });
      continue;
    }
    const once = await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
      .bind("wedduty|" + key + "|" + route, JSON.stringify({ at: Date.now(), who: who })).run();
    if (once && once.meta && typeof once.meta.changes === "number" && once.meta.changes === 0) continue;
    let ck = null;
    try { ck = await checkTimesFor(env, all, route, who); } catch (e) {}
    list.push({ name: who, mark: "wedduty|" + key + "|" + route, title: "You are driving on Sunday",
                body: route + "." + (ck && ck.check ? " Vehicle check " + ck.check + "." : "") +
                      (ck && ck.depart ? " Depart " + ck.depart + "." : "") });
  }
  if (!list.length) return 0;
  /* A send that threw (w2.120.0): its marks come off, so the next sweep
     before 21:00 sends again. */
  let r;
  try { r = await tellDriversEach(env, { name: "" }, list, "wedduty", false, true); }
  catch (e) { for (const x of list) await onceUndo(env, x.mark); throw e; }
  return r.pushed.length + r.mailed.length;
}

/* A SPECIAL EVENT'S DRIVERS (w2.180.0, week audit 28 Dec 2026, Asim:
   "do all"). Two things a Sunday has and a special did not:
   - No driver named on a route that runs: every coordinator is told
     "<name>: North needs a driver", once at 12:00 the day before and once at
     12:00 on the day (as Sunday's "North needs a driver" on Wednesday).
   - A named driver hears once when named and nothing on the day: from
     bookings closing, for 90 minutes and on the night's day only, each named
     driver is told once "You are driving tonight", route, time leaving
     Church and how many are booked. No check or set-off nudges: the night is
     a Bus used (Asim, 27 Dec). */
const SP_NEED_FROM = 12 * 60, SP_NEED_TO = 14 * 60;
async function routeBooked(env, key, route, stops) {
  const counts = bookingCounts(await liveBookings(env, key));
  return stopsOnRoute(stops, route).reduce((n, s) => n + (Number(counts[s.id]) || 0), 0);
}
/* Per database, so two stand-in servers in one test run never share it. */
const SP_SEATS_KEPT = new WeakMap();
const SP_SEATS_KEEP_MS = 30000;
function spSeatsKept(env) {
  if (!(env && env.DB)) return {};
  let m = SP_SEATS_KEPT.get(env.DB);
  if (!m) { m = {}; SP_SEATS_KEPT.set(env.DB, m); }
  return m;
}
function spSeatsDrop(env) { if (env && env.DB) SP_SEATS_KEPT.delete(env.DB); }
async function specialSeatsNow(env, sp, row, all, routes) {
  const rows = await liveBookings(env, sp.key);
  const buses = await getBuses(env);
  const out = {};
  for (const rt of routes) out[rt] = await seatsFor(env, sp.key, rt, all, buses, row, rows);
  return out;
}
async function specialOverSeats(env, sp, row, all, routes) {
  const seats = await specialSeatsNow(env, sp, row, all, routes);
  let n = 0;
  for (const rt of routes) {
    const s = seats[rt];
    if (!s || !s.seats || s.booked <= s.seats) continue;
    n += await trail(env, { once: "p|spover|" + sp.key + "|" + rt + "|" + String(s.reg || ""), plain: true, kind: "bookings",
                            go: "special/" + sp.id, title: rt + ": " + s.booked + " booked, " + s.seats + " seats",
                            body: String(sp.name || "") + ", " + shortDay(sp.key) + "." });
  }
  return n;
}
async function wakeSpecialDuty(env) {
  const now = Date.now();
  const p = londonParts(new Date(now));
  const mins = p.hh * 60 + p.mi;
  const today = londonKey(new Date(now));
  let n = 0;
  for (const sp of specialsOpen()) {
    if (String(sp.status || "") === "Cancelled/declined") continue;
    const name = String(sp.name || "");
    let row = null;
    try { row = await getRotaRow(env, sp.key); } catch (e) { row = null; }
    const all = await nightStops(env, sp);
    const routes = routeNames(pickupsAndArrivals(all)).filter((rt) => !routeCancelled(row, rt));
    /* OVER ITS SEATS (w2.214.0, audit PR 1-318, Asim 30 Dec 2026): a
       special has no second trip, so every coordinator is told once per
       route and bus the first time more are booked than the bus holds. */
    if (!isJourney(sp)) { try { n += await specialOverSeats(env, sp, row, all, routes); } catch (e) {} }
    const which = today === sp.key ? 2 : today === shiftDays(sp.key, -1) ? 1 : 0;
    /* On the day only when it is still to come (w2.192.0, audit of PRs
       292-297): a morning event is asked about the day before alone. */
    const needDay = which === 1 || (which === 2 && hhmmMin(sp.church) > SP_NEED_TO);
    if (which && needDay && mins >= SP_NEED_FROM && mins < SP_NEED_TO) {
      for (const rt of routes) {
        const who = rt === "North" ? sp.north : rt === "South" ? sp.south : rotaDriverFor(row, rt);
        if (String(who || "").trim()) continue;
        /* A journey's Bus 2 (w2.191.0) needs a driver once somebody is on it. */
        if (isJourney(sp) && rt === "South" && !(await routeBooked(env, sp.key, rt, all))) continue;
        n += await trail(env, { once: "p|spneed|" + sp.key + "|" + rt + "|" + which, plain: true, kind: "request",
                                go: "special/" + sp.id, title: name + ": " + (isJourney(sp) ? journeyBusName(rt) : rt) + " needs a driver",
                                body: shortDay(sp.key) + "." });
      }
    }
    const close = specialCloseAt(sp);
    if (!close) continue;
    /* Nobody booked on a route (w2.181.0, final audit 28 Dec 2026): every
       coordinator is told once when bookings close, as on a Sunday at 06:00. */
    if (now >= close.getTime() && now - close.getTime() < SP_TONIGHT_MS) for (const rt of routes) {
      if (await routeBooked(env, sp.key, rt, all)) continue;
      /* A journey (w2.191.0): Bus 2 is the overflow; only an empty Bus 1 is news. */
      if (isJourney(sp) && rt !== routes[0]) continue;
      n += await trail(env, { once: "p|nobody|" + sp.key + "|" + rt, plain: true, kind: "bookings",
                              go: "special/" + sp.id, title: (isJourney(sp) ? journeyBusName(rt) : rt) + ": nobody booked",
                              body: name + ", " + shortDay(sp.key) + "." });
    }
    if (today !== sp.key) continue;
    /* "You are driving" on its own day (w2.192.0, audit of PRs 292-297):
       when bookings close, or when its day starts if they closed the day
       before (a journey: two hours before it departs, as its passengers). */
    const dayFrom = isJourney(sp) ? londonMoment(sp.key, minHHMM(Math.max(0, hhmmMin(sp.church) - 120))).getTime() : specialStart(sp).getTime();
    const dutyFrom = Math.max(close.getTime(), dayFrom);
    if (now < dutyFrom || now >= spSendUntil(sp, all, dutyFrom)) continue;
    /* With the night's planned departure (w2.209.0): made now if not yet. */
    await planEnsure(env, sp, routes);
    const planned = await nightStops(env, sp);
    const list = [];
    for (const rt of routes) {
      const who = String((rt === "North" ? sp.north : rt === "South" ? sp.south : rotaDriverFor(row, rt)) || "").trim();
      if (!who) continue;
      /* A journey's Bus 2 with nobody on it does not go (w2.194.0, audit of
         PRs 298-299, Asim: okay): its driver is not told. */
      if (isJourney(sp) && rt === "South" && !(await routeBooked(env, sp.key, rt, all))) continue;
      const mark = "spduty|" + sp.key + "|" + rt;
      const once = await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
        .bind(mark, JSON.stringify({ at: now, who: who })).run();
      if (once && once.meta && typeof once.meta.changes === "number" && once.meta.changes === 0) continue;
      const dep = planned.find((x) => x.route === rt && x.depart) || null;
      const booked = await routeBooked(env, sp.key, rt, all);
      list.push({ name: who, mark, title: "You are driving " + spDayWord(sp.key),
                  body: (isJourney(sp) ? journeyBusName(rt) + ". Depart Church " + sp.church + "." : rt + "." + (dep && dep.time ? " Depart " + dep.time + "." : "")) +
                        (booked ? " " + booked + " booked." : " Nobody booked.") });
    }
    if (!list.length) continue;
    let r;
    try { r = await tellDriversEach(env, { name: "" }, list, "sptonight", false, true); }
    catch (e) { for (const x of list) await onceUndo(env, x.mark); throw e; }
    n += r.pushed.length + r.mailed.length;
  }
  return n;
}

/* NOBODY BOOKED ON A ROUTE (w2.180.0, week audit 28 Dec 2026). Once
   bookings close on a Sunday (06:00), every coordinator is told, once per
   route that runs, "North: nobody booked". The driver's 07:00 line says
   "Nobody booked." too. */
async function wakeNobodyBooked(env) {
  const p = londonParts(new Date());
  const mins = p.hh * 60 + p.mi;
  if (p.dow !== 0 || mins < 6 * 60 || mins >= 7 * 60) return 0;
  const key = runSunday();
  if (!bookingsClosed(key)) return 0;
  let row = null;
  try { row = await getRotaRow(env, key); } catch (e) { return 0; }
  if (!row) return 0;
  const raw = await getStops(env, key, { noSplit: true });
  let n = 0;
  for (const rt of routeNames(pickupsAndArrivals(raw))) {
    if (routeCancelled(row, rt)) continue;
    if (await routeBooked(env, key, rt, raw)) continue;
    n += await trail(env, { once: "p|nobody|" + key + "|" + rt, plain: true, kind: "bookings",
                            go: "sunday/" + key, title: rt + ": nobody booked", body: shortDay(key) + "." });
  }
  return n;
}

/* WHICH ROUTE HE IS ON TODAY, asked of the record and never of the
   subscription.

   push_subs.route is written once, when he first taps Turn on, and is never
   refreshed. So a man who turned alerts on during a North Sunday was answered
   about North for the rest of his life on this app.

   With one message that was a wrong route name inside an otherwise true
   sentence. With four it is a bus that was never stopped, a run that did
   start, and a departure time belonging to somebody else's route. The same
   fault, four times as loud.

   Asked in order of authority. A run he is actually driving beats the rota,
   because he may be covering and the column may not be filled. The rota beats
   a stale subscription. The subscription is the last resort and only because
   answering nothing at all is worse: a push that shows no notification is
   counted against the site until the browser stops delivering them. */
/* WHICH ROUTE IS THIS DRIVER'S TODAY, AND IS IT ACTUALLY HIS.

   Two answers, because the fallback is a guess and the caller has to know it
   was one. When the name matches nobody — not the man out on a run, not the
   rota, not a cover — this returns the route the PHONE registered with, which
   is right for a message about a route and wrong for every message that says
   "your".

   The second answer was thrown away, and the words paid for it: a driver who
   was stood down after the eight o'clock push still read "You are driving
   today. North. Depart 09:52 after vehicle check." Sent to a bus he had just
   been taken off, by the one mechanism written to stop stale words arriving.

   THE TRIP IS ASKED BEFORE THE ROTA, and that order is not tidiness. A man can
   drive a morning the rota never named him for — it is recorded as Cover and
   it happens — and he is as much the driver of that run as anybody. */
async function driverRouteToday(env, sub, key, stops) {
  const me = String(sub.driver || "").trim().toLowerCase();
  const routes = routeNames(stops);

  if (me) {
    for (const rt of routes) {
      let t = null;
      try { t = await tripState(env, key, rt); } catch (e) { continue; }
      if (t && t.started && !t.ended &&
          String(t.driver || "").trim().toLowerCase() === me) return { route: rt, mine: true };
    }
    let rotaRow = null;
    try { rotaRow = await getRotaRow(env, key); } catch (e) {}
    if (rotaRow) {
      for (const rt of routes) {
        if (rotaDriverFor(rotaRow, rt).trim().toLowerCase() === me) return { route: rt, mine: true };
      }
    }
  }
  return { route: String(sub.route || "").trim() || routes[0] || "North", mine: false };
}

/* ---- what a woken phone is told ---------------------------------------- */

/* The service worker asks this the moment a push lands, naming itself by its
   own endpoint. Everything a passenger is told comes straight off tripPayload,
   the function that draws their screen, so the notification and the page are
   the same sentence. */
/* This phone's seat on the Sunday bookings are currently open for, or null.

   Asked of the same cutoff the booking page obeys, so it can never answer
   about a Sunday nobody can book. Matched on the same two handles a booking
   is: the device reference and the salted phone fingerprint. */
/* A phone's seat on the Sunday that is currently bookable, AND WHICH SUNDAY
   THAT IS.

   The key was worked out here and kept private, which is how the caller came to
   guess at it: it compared today against the PAYLOAD's date, which is always
   this Sunday, while the seat it was describing could be next Sunday's. Booked
   for the 4th, and told on the 27th that your bus was today at 10:15 and to get
   to your stop. The answer has to carry its own date or the caller has nothing
   honest to compare. */
async function seatFor(env, sub, afterRun) {
  if (!sub) return null;
  /* The morning over (the run ended): next week's, as before w2.128.0. */
  let target = afterRun && bookingsClosed(runSunday()) ? keyAddWeeks(runSunday(), 1) : seatSunday();
  const mineOn = async (k) => {
    let rows = [];
    try { rows = await liveBookings(env, k); } catch (e) { return null; }
    return rows.find((b) => Number(b.seats) > 0 &&
      ((sub.ref && !b.pid && b.device === sub.ref) || (sub.pid && b.pid === sub.pid))) || null;
  };
  let mine = await mineOn(target);
  /* No seat this morning: one already booked for next week is his. */
  if (!mine && target === runSunday() && bookingsClosed(target)) {
    const nx = keyAddWeeks(target, 1);
    mine = await mineOn(nx);
    if (mine) target = nx;
  }
  if (!mine) return null;
  let stop = null;
  try {
    stop = (await getStops(env, target)).find((x) => String(x.id) === String(mine.stopId)) || null;
  } catch (e) {}
  return { stop: (stop && stop.stop) || mine.stopId, time: (stop && stop.time) || "",
           seats: Number(mine.seats) || 0, key: target, route: (stop && stop.route) || "" };
}

/* A route called off, said about one stop on one Sunday.

   "TODAY" ONLY WHEN IT IS TODAY. The sweep that sends this runs every five
   minutes all week, so a route called off on the Friday is pushed on the
   Friday, and "no bus today" on a Friday is a sentence about the wrong day,
   read by somebody who never asked about Friday. */
function offWords(stop, route, date) {
  const itsToday = londonKey(new Date()) === String(date || "");
  return { ok: true, tag: "bus", url: "./",
           title: "No bus to " + String(stop || "your stop") + (itsToday ? " today" : " on Sunday"),
           body: "The " + String(route || "") + " bus is not running" +
                 (itsToday ? "" : " this Sunday") + "." };
}

/* WHAT TO SAY TO A PHONE WHEN THERE IS NO BUS ON THE ROAD FOR IT.

   Three situations, one set of words, because they are the same situation seen
   at different hours: before the morning, after it, and on a Sunday that is not
   this one. Written once and called from all three, after the third separate
   copy of this decision got the day wrong in its own particular way.

   The day comes off the SEAT, never off the clock and never off the payload.
   That is the whole lesson of the three faults this replaced. */
function seatWords(seat) {
  if (!seat) {
    /* WHEN IT CLOSES, IN EVERY ONE OF THESE. A nudge to book that does not say
       by when is a nudge to do it later, and later is a morning where the list
       has already gone to the driver. Built from BOOKING_CUTOFF_* rather than
       typed, so the one place the cutoff is set is the one place it is
       described.

       AND THE LAST ONE SAYS SO. Inside the final day the sentence stops being a
       fact about Sundays in general and becomes a deadline. Worked out from the
       clock, not from the tag, so a push that sat in a tunnel until Sunday
       morning still arrives saying what is true when it is read. */
    const cut = nextCutoffMs();
    if (cut && cut - Date.now() <= 24 * 3600000) {
      const today = londonParts(new Date()).dow === BOOKING_CUTOFF_DAY;
      return { ok: true, tag: "book", url: "./",
               title: "Book your seat(s) for Sunday",
               body: "Bookings close at " + cutoffClock() + " " +
                     (today ? "today" : "tomorrow") + "." };
    }
    /* Asim's own words, 18 Oct 2026, with the Sunday it is for. */
    const cp = cut ? keyParts(londonKey(new Date(cut))) : null;
    return { ok: true, tag: "book", url: "./",
             title: "Book your seat(s) for Sunday" + (cp ? " " + cp.d + " " + MON_SHORT[cp.mo - 1] : ""),
             body: "Bookings close on Sunday morning " + cutoffClock() + "." };
  }

  /* HIS SEAT'S OWN SUNDAY, COMPARED WITH TODAY. On the day it is a time to be
     somewhere and the message says so — that is the whole job of the morning
     push, which used to say "You are booked for Sunday" on a Sunday morning and
     never once told anybody to be there early. On any other day it is a fact
     about a Sunday, and saying "today" about it would send somebody to a kerb a
     week early. */
  const itsToday = seat.key && londonKey(new Date()) === String(seat.key);
  if (itsToday && seat.time) {
    return { ok: true, tag: "bus", url: "./",
             title: "Your bus today at " + seat.time,
             body: seat.stop + ". Be at your stop a few minutes early." };
  }
  /* What he booked, all of it, and what he can do about it. The Sunday is
     one whose bookings are still open (seatFor asks the cutoff), so changing
     it or giving the seat back is always possible from here. */
  const n = Number(seat.seats) || 0;
  return { ok: true, tag: "book", url: "./",
           title: "You are booked for Sunday",
           body: seat.stop + (seat.time ? ", " + seat.time : "") + "." +
                 (n ? " " + n + (n === 1 ? " seat." : " seats.") : "") };
}

/* ==========================================================================
   THE COORDINATORS' PHONES

   From w2.23.0 every alert that emails the coordinator also reaches the
   phone of everybody holding a coordinator title, so a stopped bus on a
   Sunday morning is not waiting on one person reading one inbox.

   Apps Script decides WHEN, exactly as it decides when to email, and posts
   the alert here (coordAlert). This server decides WHO: every phone signed
   into the driver app, with alerts on, under a name on the Drivers tab whose
   Role is one of the coordinator titles. There is no separate sign-up. The
   person the alert is about (the driver who did the check, the coordinator
   who authorised it) is left out: they already know.

   A push carries nothing, so each phone keeps a small box of alerts here
   (calert:<endpoint>) that pushWhat hands out, oldest first, one per wake.
   A stopped bus goes at any hour. Anything else that arrives in the quiet
   hours (passenger_rules, 21:00 to 08:00) is held and goes on the first
   clock tick after them.

   The words say what happened and to which bus or Sunday, never why: a
   phone joins this list by typing a name, with no PIN, so the details stay
   behind the coordinator's app, which is where the alert sends him.
   ========================================================================== */
const COORD_HELD_KEY = "calert_held";
const COORD_SEEN_KEY = "calert_seen";
const COORD_BOX_MAX = 10;
const COORD_ALERT_MAX_AGE_MS = 24 * 3600 * 1000;
const coordBoxKey = (endpoint) => "calert:" + String(endpoint || "");

/* Every coordinator's phone, less whoever the alert is about. */
async function coordinatorSubs(env, not, every) {
  const rules = await authRules(env);
  if (!rules.roles.length) return [];
  await ensurePushApp(env);
  const marks = rules.roles.map(() => "?").join(",");
  const { results } = await env.DB.prepare(
    "SELECT p.* FROM push_subs p JOIN drivers d ON lower(trim(d.name)) = lower(trim(p.driver)) " +
    "WHERE p.role = 'driver' AND d.active = 1 AND lower(trim(d.role)) IN (" + marks + ")"
  ).bind(...rules.roles).all();
  const skip = (Array.isArray(not) ? not : [])
    .map((n) => String(n || "").trim().toLowerCase()).filter(Boolean);
  const seen = {};
  const subs = (results || []).filter((sub) => {
    if (seen[sub.id]) return false;
    seen[sub.id] = 1;
    return skip.indexOf(String(sub.driver || "").trim().toLowerCase()) === -1;
  });
  /* From w2.43.0: once, to the coordinator app, when this person has it;
     from w2.62.0 only its own install's phones when it has one. Every one
     of them, best first, for a notice that falls back (w2.70.0). */
  return every ? subs : oneAppEach(subs, APP_RANK_COORD);
}

/* WHERE A TAP ON AN ALERT OPENS, from w2.151.0 (Asim, 20 Dec 2026: "open to
   their source rather than just home"). The Coordinator App screen an
   alert is about, by its kind; "" is the first screen, which is where a
   stopped bus, a hand over asked, parked mileage and the jobs are answered.
   Given as the Coordinator App's route ("bookings", "bus/YS70 PWE"). */
const COORD_GO = {
  request: "requests", decide: "requests", rota: "rota",
  bookings: "bookings", overbooked: "bookings",
  split: "sunday", late: "sunday", morning: "sunday", unchecked: "sunday",
  defect: "defects", advisory: "defects", authorised: "defects",
  message: "alerts", contact: "alerts", mail: "alerts"
};
/* A change by another coordinator, by what was changed (CHANGE_TOLD). */
const CHANGE_GO = {
  rota: "rota", rotaplan: "rota", bus: "rota", handno: "rota", decide: "requests",
  stop: "stops", stopmove: "stops", driver: "drivers", pin: "drivers",
  defect: "defects", tripsplit: "sunday", special: "special"
};
function coordGo(a) {
  const given = String((a && a.go) || "").trim();
  if (given) return /^[a-z]+(\/[A-Za-z0-9%-]{1,30})?$/.test(given) ? given : "";
  const kind = String((a && a.kind) || "").trim();
  const reg = String((a && a.reg) || "").trim().toUpperCase();
  if (kind === "renewal") return reg ? "bus/" + encodeURIComponent(reg) : "buses";
  if (kind === "rota" && /^\d{4}-\d{2}-\d{2}$/.test(String((a && a.sunday) || ""))) return "sunday/" + a.sunday;
  return COORD_GO[kind] || "";
}
/* The Driver App's screen for a driver's copy: the Rota, Stops and bookings
   ("stops"), the vehicle check ("check"), or the first screen. */
function driverUrl(go) { return go ? "./#" + go : "./"; }
const CHANGE_DRIVER_GO = {
  rota: "rota", rotaplan: "rota", bus: "rota", decide: "rota",
  handno: "stops", stop: "stops", stopmove: "stops", tripsplit: "stops"
};

function coordAlertOf(a) {
  if (!a || typeof a !== "object") return null;
  const id = String(a.id || "").trim().slice(0, 120);
  const title = String(a.title || "").trim().slice(0, 120);
  if (!id || !title) return null;
  return {
    id, title,
    kind: String(a.kind || "").trim().slice(0, 20),
    body: String(a.body || "").trim().slice(0, 300),
    reg: String(a.reg || "").trim().slice(0, 20),
    go: coordGo(a),
    urgent: a.urgent === true,
    not: (Array.isArray(a.not) ? a.not : []).map((n) => String(n || "").slice(0, 60)).slice(0, 5),
    at: Date.now()
  };
}

/* Into each phone's box, and the phone woken. pushOne, not wake(): wake
   keeps one tag per phone for the driver's own alerts, and a coordinator who
   is also driving that Sunday would have his driver alert sent twice once
   this had written over it. Duplicates are refused before this, by id. */
/* heard, when given, collects the name on each phone the push service took. */
async function deliverCoordAlert(env, msg, heard) {
  const subs = await coordinatorSubs(env, msg.not);
  if (!subs.length) return 0;
  const keys = await vapidKeys(env);
  let sent = 0;
  for (const sub of subs) {
    const box = ((await cacheGet(env, coordBoxKey(sub.endpoint))) || [])
      .filter((m) => m && Date.now() - (Number(m.at) || 0) < COORD_ALERT_MAX_AGE_MS);
    box.push(msg);
    while (box.length > COORD_BOX_MAX) box.shift();
    await cachePut(env, coordBoxKey(sub.endpoint), box).run();
    if (await pushOne(env, sub, keys)) {
      sent++;
      const n = String(sub.driver || "").trim();
      if (heard && n && heard.indexOf(n) === -1) heard.push(n);
    }
  }
  return sent;
}

async function handleCoordAlert(env, body) {
  const msg = coordAlertOf(body && body.alert);
  if (!msg) return json({ ok: false, error: "no alert" });

  /* Once each. Apps Script can send the same one twice: a drain that did not
     hear its answer runs again, and an email that failed is tried again on
     the next tick with its phone alert in front of it. */
  const seen = (await cacheGet(env, COORD_SEEN_KEY)) || [];
  if (seen.indexOf(msg.id) !== -1) {
    /* Sent from here while the sheet was silent (w2.201.0): no phone is
       woken again, but the sheet is told who has none, so its email goes. */
    const fell = (await cacheGet(env, COORD_FELL_KEY)) || [];
    if (fell.indexOf(msg.id) !== -1) {
      await cachePut(env, COORD_FELL_KEY, fell.filter((x) => x !== msg.id)).run();
      let un = [];
      try { if (msg.kind !== "test") un = await coordUnalerted(env, msg.not); } catch (e) {}
      return json({ ok: true, sent: 0, unalerted: un });
    }
    return json({ ok: true, duplicate: true });
  }
  seen.push(msg.id);
  while (seen.length > 200) seen.shift();
  await cachePut(env, COORD_SEEN_KEY, seen).run();

  try { await coordLogAdd(env, msg); } catch (e) { /* the phones still go */ }
  let unalerted = [];
  try { if (msg.kind !== "test") unalerted = await coordUnalerted(env, msg.not); } catch (e) {}

  /* Held overnight until w2.120.0. Now at once (audit 30 Nov 2026, Asim:
     only reminders keep set times; anything else is happening now or needs
     acting on now). releaseCoordAlerts still sends any held before. */
  if (false) {
    const held = ((await cacheGet(env, COORD_HELD_KEY)) || []).slice(-49);
    held.push(msg);
    await cachePut(env, COORD_HELD_KEY, held).run();
    return json({ ok: true, held: true, unalerted });
  }
  return json({ ok: true, sent: await deliverCoordAlert(env, msg), unalerted });
}

/* ---- WHAT THE COORDINATOR'S APP SHOWS, from w2.40.0 ----------------------

   Copied from the Ushers app's bell (its PR #18). The box above is per
   phone and is emptied as each phone reads it, so it cannot say what a
   coordinator has not yet looked at. This keeps the last week of
   coordinator alerts in one list, and for each coordinator the moment they
   last opened Alerts in the coordinator's app. Whatever came after that,
   and was not about them, is their unread count: on the bell, on the
   first screen, and on the home-screen icon where the phone allows it.

   Logged as they arrive, held or not, so a coordinator looking at the app
   in the quiet hours sees what is waiting even though no phone was woken. */
const COORD_LOG_KEY = "calert_log";
/* A week, from w2.52.0 (Asim, 10 Oct 2026: two days lost Wednesday's
   booking reminders before Saturday's went missing). */
const COORD_LOG_MAX = 150;
const COORD_LOG_AGE_MS = 7 * 24 * 3600 * 1000;
const coordReadKey = (name) => "calert_read:" + String(name || "").trim().toLowerCase();

async function coordLogAdd(env, msg) {
  const log = ((await cacheGet(env, COORD_LOG_KEY)) || [])
    .filter((m) => m && Date.now() - (Number(m.at) || 0) < COORD_LOG_AGE_MS);
  log.push({ id: msg.id, kind: msg.kind, title: msg.title, body: msg.body, reg: msg.reg, go: msg.go || "",
             urgent: msg.urgent, not: msg.not, at: msg.at });
  while (log.length > COORD_LOG_MAX) log.shift();
  await cachePut(env, COORD_LOG_KEY, log).run();
}

/* One coordinator's view of the list, newest first. The menu's test alert
   is left out: it proves the phones and is not news. */
async function coordAlertsFor(env, name) {
  const me = String(name || "").trim().toLowerCase();
  const read = Number(await cacheGet(env, coordReadKey(me))) || 0;
  const list = ((await cacheGet(env, COORD_LOG_KEY)) || [])
    .filter((m) => m && m.kind !== "test" && Date.now() - (Number(m.at) || 0) < COORD_LOG_AGE_MS)
    .filter((m) => (m.not || []).map((n) => String(n || "").trim().toLowerCase()).indexOf(me) === -1)
    .reverse()
    /* An email's own alert (w2.115.0) carries the Email tag like its line. */
    .map((m) => ({ id: m.id, kind: m.kind === "mail" ? "sent" : (m.kind || ""), mail: m.kind === "mail",
                   title: m.title, body: m.body || "", at: m.at, go: m.go || "",
                   urgent: !!m.urgent, unread: (Number(m.at) || 0) > read }));
  /* Who was shown it and who opened it (w2.156.0). */
  try {
    const seen = await coordSeen(env);
    for (const m of list) if (seen[m.id]) m.seen = seen[m.id];
  } catch (e) {}
  const unread = list.filter((m) => m.unread).length;
  const all = list.slice(0, 20).concat(await sentList(env))
    .sort((x, y) => (Number(y.at) || 0) - (Number(x.at) || 0));
  return { unread, list: all.slice(0, 80) };
}

/* ---- WHAT WENT OUT, from w2.45.0 (Asim) ----------------------------------

   Every alert a passenger's or a driver's phone was sent, and every email
   the sheet sends, listed on the coordinator's Alerts screen as it goes, so
   a coordinator can see what was sent without having to ask. One line per
   message: the same message to more phones within the hour adds to its
   line. Never unread, so never on the bell's count, in the strip or a push
   of its own. Coordinator alerts are on the list already, as themselves.

   Taken after the push service has accepted the push, so a phone that
   could not be reached is not listed as told. */
const SENT_LOG_KEY = "sent_log";
const SENT_LOG_MAX = 400;
const SENT_JOIN_MS = 60 * 60000;

/* Each stop tapped is its own line of "on its way"; everything else is one
   line for the route, or for the reminder. Behind "d|" for drivers' phones
   and "p|" for passengers'. */
function sentGroup(tag, where) {
  const p = String(tag || "").split("|");
  return p[0] + "|" + (p[1] || "") + "|" + ((where && where.route) || p[2] || "") +
         (p[0] === "next" ? "|" + (p[4] || "") : "") +
         (p[0] === "near" ? "|" + (p[2] || "") : "") +
         /* One line for each booking a coordinator made (w2.120.0). */
         (p[0] === "cbooked" ? "|" + (p[2] || "") + "|" + (p[3] || "") : "");
}

/* How many coordinator phones took the notice about a line, from w2.70.0,
   so a notice that went nowhere shows on the line it is about. */
async function sentCoord(env, g, n) {
  const now = Date.now();
  const log = (await cacheGet(env, SENT_LOG_KEY)) || [];
  let e = null;
  for (const m of log) if (m && m.g === g && now - (Number(m.at) || 0) < 30 * 60000) e = m;
  if (!e) return;
  e.coord = (Number(e.coord) || 0) + (Number(n) || 0);
  await cachePut(env, SENT_LOG_KEY, log).run();
}

async function sentNote(env, n) {
  const now = Date.now();
  const log = ((await cacheGet(env, SENT_LOG_KEY)) || [])
    .filter((m) => m && now - (Number(m.at) || 0) < COORD_LOG_AGE_MS);
  /* The parked mileage reminders, 14:00 to 15:00, are one line for the day
     and keep the first one's time (w2.155.0, audit 22 Dec 2026): the hour's
     join let 15:00 start a line of its own, which took the 14:05 "shown". */
  const park = /^d\|parkask\|/.test(String(n.g || ""));
  let e = log.find((m) => m.g === n.g && (park || now - (Number(m.first) || 0) < SENT_JOIN_MS));
  if (!e) {
    e = { id: "s" + now.toString(36) + Math.random().toString(36).slice(2, 6), g: n.g,
          title: String(n.title || "").slice(0, 140), mail: !!n.mail, first: now, at: now,
          phones: 0, who: [], stops: [] };
    log.push(e);
  }
  if (!park) e.at = now;
  /* Each phone once on a line (w2.150.0, audit 20 Dec 2026): North's "Be at
     your stop" read "16 passenger phones" with 7 booked, every stop's push
     and every update adding its phones again. Callers that name no phones
     still add their count. */
  if (!Array.isArray(e.ids)) { e.ids = []; e.px = Number(e.phones) || 0; }
  if (Array.isArray(n.ids)) {
    for (const x of n.ids) { const v = String(x || ""); if (v && e.ids.indexOf(v) === -1 && e.ids.length < 200) e.ids.push(v); }
  } else {
    e.px = (Number(e.px) || 0) + (Number(n.phones) || 0);
  }
  e.phones = (Number(e.px) || 0) + e.ids.length;
  const add = (into, xs) => {
    for (const x of xs || []) {
      const v = String(x || "").trim();
      if (v && into.length < 40 && into.indexOf(v) === -1) into.push(v);
    }
  };
  add(e.who, n.who);
  add(e.stops, n.stops);
  if (n.words && !e.words) e.words = String(n.words).slice(0, 300);
  log.sort((x, y) => (Number(x.at) || 0) - (Number(y.at) || 0));
  while (log.length > SENT_LOG_MAX) log.shift();
  await cachePut(env, SENT_LOG_KEY, log).run();
}

/* WHAT THE DRIVER WAS TOLD (w2.141.0, Asim, 20 Dec 2026: "should I not be
   able to tell it just by looking at the notifications list?"). A driver
   push carries no words; the phone asks pushWhat for them. The first driver
   phone to ask puts what it was shown on that push's line in What went out. */
async function sentWordsFor(env, endpoint, said) {
  if (!said || !said.body || said.tag === "test" || said.tag === "end") return;
  const sub = await env.DB.prepare("SELECT role, last FROM push_subs WHERE endpoint=?")
    .bind(String(endpoint || "")).first();
  if (!sub || !sub.last || (sub.role !== "driver" && sub.role !== "passenger")) return;
  /* Passengers too (w2.143.0, Asim, 20 Dec 2026: "whether it is driver or
     passenger, I just want to be sure that was received"). A line that
     covers several stops shows the first phone's words. */
  const pre = sub.role === "driver" ? "d|" : "p|";
  const g = pre + sentGroup(sub.last);
  const p = String(sub.last).split("|");
  const near = pre + p[0] + "|" + (p[1] || "") + "|";
  /* Asked again a moment later when the line is not there yet (w2.150.0,
     audit 20 Dec 2026): at 07:00 the drivers' phones answered before the
     big morning batch had been noted, and both lines stayed without words.
     First words win, in a row of their own, so phones answering together
     cannot write over the list. */
  for (const wait of [0, 3000, 8000]) {
    if (wait) await new Promise((res) => setTimeout(res, wait));
    const log = (await cacheGet(env, SENT_LOG_KEY)) || [];
    let e = sentLineFor(log, g);
    if (!e) for (const m of log) if (m && String(m.g || "").indexOf(near) === 0 && (!e || (Number(m.at) || 0) > (Number(e.at) || 0))) e = m;
    if (!e) continue;
    if (e.words || Date.now() - (Number(e.at) || 0) > SENT_JOIN_MS) return;
    await env.DB.prepare("INSERT OR IGNORE INTO settings (k,v) VALUES (?,?)")
      .bind(WORDS_ROW + e.id, JSON.stringify({ w: String(said.body).slice(0, 300), p: sub.role !== "driver", at: Date.now() })).run();
    return;
  }
}

/* SHOWN AND OPENED (w2.149.0, Asim, 20 Dec 2026: "I want to be certain
   that he received that notification"). Each push that goes on a line of
   What went out is queued against the phone it went to. When that phone
   asks pushwhat, the push has come up on it: the line gets "Shown" (by name
   for a driver or coordinator, a count for passengers). The answer carries
   a receipt id the phone keeps on the notification; tapping it says
   pushopen, and the line gets "Opened". A glance at a lock screen with no
   tap stays Shown: the phone can prove nothing more. */
const RCPT_WAIT_MS = 15 * 60000;
const rcptKey = (endpoint) => "rq|" + String(endpoint || "").slice(-120);
async function rcptQueue(env, sub, g, who) {
  if (!sub || !sub.endpoint || !g) return;
  try {
    const k = rcptKey(sub.endpoint);
    const now = Date.now();
    const r = (await cacheGet(env, k)) || {};
    const q = (r.q || []).filter((x) => x && now - (Number(x.at) || 0) < RCPT_WAIT_MS);
    q.push({ rid: now.toString(36) + Math.random().toString(36).slice(2, 6), g, who: String(who || ""), at: now,
             ph: phoneId(sub.endpoint) });
    while (q.length > 12) q.shift();
    await cachePut(env, k, { q, done: (r.done || []).slice(-12) }).run();
  } catch (e) {}
}
/* The phone asked for the words: the oldest push still waiting is the one
   now on its screen. Returns its receipt, or null. */
async function rcptShown(env, endpoint, said) {
  const tag = String((said && said.tag) || "");
  if (!said || !said.ok || tag === "test") return null;
  const k = rcptKey(endpoint);
  const now = Date.now();
  const r = await cacheGet(env, k);
  if (!r || !Array.isArray(r.q)) return null;
  const q = r.q.filter((x) => x && now - (Number(x.at) || 0) < RCPT_WAIT_MS);
  /* A message from a phone's box ("c|" + its id) is the push that put it
     there; anything else is the oldest ordinary push waiting. A coordinator
     alert that is no line of What went out matches nothing. */
  const id = tag.indexOf("c|") === 0 ? tag.slice(2) : "";
  const at = id ? q.findIndex((x) => x.g.slice(-(id.length + 1)) === "|" + id)
                : q.findIndex((x) => /^[dp]\|/.test(x.g));
  if (at < 0) return null;
  const x = q.splice(at, 1)[0];
  const done = (r.done || []).concat([Object.assign({}, x, { shown: now })]);
  while (done.length > 12) done.shift();
  await cachePut(env, k, { q, done }).run();
  return x;
}
/* Each receipt in a row of its own, one per line and phone (w2.150.0, audit
   20 Dec 2026): the list itself is only ever read here, so sixteen phones
   answering in the same second cannot write over each other or over a line
   being added. Folded in when the list is read (sentList). */
const phoneId = (endpoint) => String(endpoint || "").slice(-24);
/* SILENT PASSENGER PHONES, from w2.155.0 (audit, 22 Dec 2026: Sunday's
   booking reminder showed on 8 of 24 phones). A row per phone, "sh|" and its
   id, with when it last asked for an alert's words, which is when it showed
   one; written at most every six hours. A passenger phone signed up four
   weeks or more that has shown nothing in four weeks is silent: most likely
   a phone the app was taken off, which its push service still answers for. */
const SHOWN_ROW = "sh|";
const SILENT_MS = 28 * 86400000;
async function shownStamp(env, endpoint) {
  if (!endpoint) return;
  const k = SHOWN_ROW + phoneId(endpoint);
  const now = Date.now();
  const r = await cacheGet(env, k);
  if (r && now - (Number(r.at) || 0) < 6 * 3600000) return;
  await cachePut(env, k, { at: now }).run();
}
async function silentPhones(env, now) {
  now = now || Date.now();
  const subs = (await env.DB.prepare("SELECT endpoint, made FROM push_subs WHERE role <> 'driver'").all()).results || [];
  const last = {};
  const q = (await env.DB.prepare("SELECT k, v FROM settings WHERE k LIKE 'sh|%' OR k LIKE 'rq|%'").all()).results || [];
  for (const row of q) {
    let v = null;
    try { v = JSON.parse(row.v); } catch (e) {}
    if (!v) continue;
    const k = String(row.k);
    const id = k.indexOf(SHOWN_ROW) === 0 ? k.slice(SHOWN_ROW.length) : k.slice(-24);
    let at = Number(v.at) || 0;
    if (k.indexOf("rq|") === 0) {
      at = 0;
      for (const d of (v.done || [])) at = Math.max(at, Number(d && d.shown) || 0);
    }
    if (at > (last[id] || 0)) last[id] = at;
  }
  let n = 0;
  for (const s of subs) {
    if (now - (Number(s.made) || 0) < SILENT_MS) continue;
    if (now - (last[phoneId(s.endpoint)] || 0) >= SILENT_MS) n++;
  }
  return n;
}
const RCPT_ROW = "rc|";
const WORDS_ROW = "rw|";
function sentLineFor(log, g) {
  let e = null;
  for (const m of log) if (m && m.g === g && (!e || (Number(m.at) || 0) > (Number(e.at) || 0))) e = m;
  return e;
}
async function rcptMark(env, g, who, field, phone) {
  const e = sentLineFor((await cacheGet(env, SENT_LOG_KEY)) || [], g);
  if (!e) return false;
  const k = RCPT_ROW + e.id + "|" + (who ? "n:" + who : "p:" + String(phone || ""));
  const now = Date.now();
  const r = (await cacheGet(env, k)) || { who: String(who || ""), at: now };
  if (!r[field]) {
    r[field] = now;
    await cachePut(env, k, r).run();
  }
  return true;
}
/* Every receipt and first words, by line id. */
async function sentRows(env) {
  const out = {};
  try {
    const q = await env.DB.prepare("SELECT k, v FROM settings WHERE k LIKE 'rc|%' OR k LIKE 'rw|%'").all();
    for (const row of (q.results || [])) {
      let v = null;
      try { v = JSON.parse(row.v); } catch (e) { continue; }
      if (!v) continue;
      const k = String(row.k);
      if (k.indexOf(WORDS_ROW) === 0) {
        const id = k.slice(WORDS_ROW.length);
        (out[id] = out[id] || { rc: [] }).w = v;
      } else {
        const id = k.slice(RCPT_ROW.length).split("|")[0];
        (out[id] = out[id] || { rc: [] }).rc.push(v);
      }
    }
  } catch (e) {}
  return out;
}
/* Shown: marked a moment later, so a line still being written (the driver
   pushes are noted once every phone has been tried) is there to mark. */
async function rcptShownMark(env, x) {
  if (!x) return;
  for (const wait of [3000, 8000]) {
    await new Promise((res) => setTimeout(res, wait));
    try { if (await rcptMark(env, x.g, x.who, "shown", x.ph || x.rid)) return; } catch (e) {}
  }
}
/* SHOWN AND OPENED ON COORDINATOR ALERTS (w2.156.0, Asim, 27 Dec 2026: he
   could not tell whether "North: Two trips" reached his phone at 06:01).
   A row per alert and person, "ca|" + alert id + "|" + name: shown when
   that person's phone asked for the alert's words, opened when it was
   tapped. Read onto the alert's line on the Alerts list (coordSeen). */
const COORD_SEEN_ROW = "ca|";
async function coordShownMark(env, endpoint, id, field) {
  if (!id) return false;
  const own = await env.DB.prepare("SELECT driver FROM push_subs WHERE endpoint=?").bind(String(endpoint || "")).first();
  const who = String((own && own.driver) || "").trim();
  if (!who) return false;
  const k = COORD_SEEN_ROW + id + "|" + who.toLowerCase();
  const now = Date.now();
  const r = (await cacheGet(env, k)) || { who, at: now };
  if (!r[field]) {
    r[field] = now;
    await cachePut(env, k, r).run();
  }
  return true;
}
async function coordSeen(env) {
  const out = {};
  try {
    const q = await env.DB.prepare("SELECT k, v FROM settings WHERE k LIKE 'ca|%'").all();
    for (const row of (q.results || [])) {
      let v = null;
      try { v = JSON.parse(row.v); } catch (e) { continue; }
      if (!v || !v.who) continue;
      const id = String(row.k).slice(COORD_SEEN_ROW.length).split("|")[0];
      (out[id] = out[id] || []).push(v);
    }
  } catch (e) {}
  const words = {};
  const hm = (t) => londonHHMM(new Date(Number(t)));
  for (const id of Object.keys(out)) {
    words[id] = out[id].sort((a, b) => String(a.who).localeCompare(String(b.who))).map((v) => {
      const bits = [];
      if (v.shown) bits.push("shown " + hm(v.shown));
      if (v.opened) bits.push("opened " + hm(v.opened));
      return v.who + ": " + bits.join(", ");
    }).join(". ") + ".";
  }
  return words;
}

async function handlePushOpen(env, body) {
  const rid = String((body && body.rid) || "");
  const k = rcptKey(body && body.endpoint);
  if (!rid) return { ok: true };
  if (rid.indexOf("c:") === 0) {
    try { await coordShownMark(env, body && body.endpoint, rid.slice(2), "opened"); } catch (e) {}
    return { ok: true };
  }
  const r = await cacheGet(env, k);
  const x = r && (r.done || []).find((y) => y && y.rid === rid);
  if (!x || x.opened) return { ok: true };
  x.opened = Date.now();
  await cachePut(env, k, r).run();
  try { await rcptMark(env, x.g, x.who, "opened", x.ph || x.rid); } catch (e) {}
  return { ok: true };
}
function rcptWords(m, rows) {
  const hm = (t) => londonHHMM(new Date(Number(t)));
  const parts = [];
  const shown = Object.assign({}, m.shown || {}), opened = Object.assign({}, m.opened || {});
  let shownN = Number(m.shownN) || 0, openedN = Number(m.openedN) || 0;
  for (const r of rows || []) {
    if (r.who) {
      if (r.shown && !shown[r.who]) shown[r.who] = r.shown;
      if (r.opened && !opened[r.who]) opened[r.who] = r.opened;
    } else {
      if (r.shown) shownN++;
      if (r.opened) openedN++;
    }
  }
  const names = Object.keys(Object.assign({}, shown, opened));
  for (const n of names) {
    const bits = [];
    if (shown[n]) bits.push("shown " + hm(shown[n]));
    if (opened[n]) bits.push("opened " + hm(opened[n]));
    parts.push(n + ": " + bits.join(", "));
  }
  if (shownN || openedN) {
    const n = Math.max(Number(m.phones) || 0, shownN);
    parts.push("Shown on " + shownN + " of " + n + " phone" + (n === 1 ? "" : "s") +
               (openedN ? ", opened " + openedN : ""));
  }
  return parts.length ? parts.join(". ") + "." : "";
}

/* The words for one line, after the push's own title (pushWhat), which is
   worked out on each phone and so cannot be copied from here. */
function sentTitle(tag, driver, where) {
  const p = String(tag || "").split("|");
  const k = p[0];
  if (driver) {
    const rt = p[2] || "";
    if (k === "off") return rt + " is not running today";
    if (k === "stopped") return rt + " was stopped by today\u2019s check";
    if (k === "clear") return rt + " is authorised to run";
    if (k === "go") return rt + ": Time to set off";
    if (k === "starta" || k === "startb") return rt + ": The bus has not gone out";
    if (k === "duty") return rt + ": You are driving today";
    if (k === "chk") return rt + ": Time for the vehicle check";
    if (k === "chkl") return rt + ": Vehicle check not started";
    if (k === "ended") return rt + ": Trip ended";
    if (k === "parkask") return rt + ": Parked mileage not received";
    if (k === "usedask") return rt + ": " + USED_ASK_TITLE;
    if (k === "church") return rt + ": Are you at Church?";
    if (k === "hidden") return rt + ": Open the Driver App";
    if (k === "parkok") return rt + ": Parked mileage received";
    return "Driver alert";
  }
  const route = (where && where.route) || "";
  const pre = (t) => (route ? route + ": " : "") + t;
  if (k === "off") {
    const sp = specialFor(p[1] || "");
    if (sp) return pre(p[1] === londonKey(new Date()) ? "No bus " + spDayWord(p[1]) : "No bus for " + String(sp.name || ""));
    return pre(p[1] === londonKey(new Date()) ? "No bus today" : "No bus on Sunday");
  }
  if (k === "late") return pre("No word yet that the bus has left Church");
  if (k === "left") return pre("The bus has left Church");
  if (k === "next") return pre("Be at your stop");
  if (k === "near") return pre("Be at your stop now");
  if (k === "past") return pre("The bus has gone past");
  if (k === "empty") return pre("Nobody there");
  if (k === "fix") return pre("Corrected after an Undo");
  if (k === "morn") return pre(isSundayKey(p[1] || "") || !p[1] ? "Your bus today" : "Your bus " + spDayWord(p[1]));
  if (k === "after") return pre("Remember your bus immediately after service");
  if (k === "bon") return pre("Bus back on");
  if (k === "plan") return pre("New time today");
  if (k === "book") return "Book your seat(s) for Sunday";
  if (k === "spbook") {
    const sp = specialList().find((x) => x && x.key === p[1]) || null;
    return "Book your seat(s) for " + ((sp && sp.name) || shortDay(p[1] || ""));
  }
  if (k === "booked") return "You are booked for Sunday";
  /* Audit 30 Nov 2026 (Asim): the seats and the Sunday, not "Passenger alert". */
  if (k === "cbooked") {
    const n = Number((where && where.seats) || p[3]) || 0;
    return pre((n ? n + (n === 1 ? " seat" : " seats") + " booked for " : "Booked for ") + shortDay(p[1] || ""));
  }
  if (k === "tochurch") return pre("The bus is on its way to Church");
  if (k === "skip") return pre("The bus will come back");
  return pre("Passenger alert");
}

async function sentPushes(env, tag, subs, where) {
  const drivers = subs.filter((s) => s.role === "driver");
  const riders = subs.filter((s) => s.role !== "driver");
  const g = sentGroup(tag, where);
  if (drivers.length) {
    await sentNote(env, { g: "d|" + g, title: sentTitle(tag, true, where),
                          who: drivers.map((s) => s.driver) });
    for (const s of drivers) await rcptQueue(env, s, "d|" + g, s.driver);
  }
  if (riders.length) {
    await sentNote(env, { g: "p|" + g, title: sentTitle(tag, false, where), ids: riders.map((s) => phoneId(s.endpoint)),
                          stops: where && where.stop ? [where.stop] : [] });
    for (const s of riders) await rcptQueue(env, s, "p|" + g, "");
  }
}

/* An email the sheet has just sent (Code.gs sendMail). */
async function handleSentMail(env, body) {
  const m = (body && body.mail) || {};
  const subject = String(m.subject || "").trim();
  if (!subject) return json({ ok: false, error: "no subject" });
  const to = (Array.isArray(m.to) ? m.to : []).map((x) => String(x || "").slice(0, 80));
  /* ONE ALERT FOR AN EMAIL, from w2.115.0 (Asim, 29 Nov 2026: "let my email
     go and my phone buzz that an email has gone"). An email the sheet marks
     buzz (the run report) is one coordinator alert, its Email line, in place
     of a silent line plus an alert that said only "Sent by email.". */
  if (m.buzz === true) {
    const body = "Email to " + (to.join(", ") || "the coordinator") + ".";
    const r = await handleCoordAlert(env, { alert: { id: "mail|" + subject, kind: "mail", title: subject, body } });
    let out = {};
    try { out = await r.json(); } catch (e) {}
    if (out && out.ok) return json({ ok: true, buzz: true });
  }
  await sentNote(env, { g: "m|" + subject, title: subject, mail: true, who: to });
  /* To a driver, on the trail too (from w2.48.0). Code.gs says which:
     an email only to coordinator addresses is theirs already. */
  if (m.outward === true) {
    await trail(env, { title: subject, body: "Email to " + (to.join(", ") || "a driver") + ".",
                       not: to });
  }
  return json({ ok: true });
}

async function sentList(env) {
  const rows = await sentRows(env);
  return ((await cacheGet(env, SENT_LOG_KEY)) || [])
    .filter((m) => m && Date.now() - (Number(m.at) || 0) < COORD_LOG_AGE_MS)
    .map((m) => {
      const n = Number(m.phones) || 0;
      const stops = (m.stops || []).join(", ");
      const who = (m.who || []).join(", ");
      const phones = n + " passenger phone" + (n === 1 ? "" : "s");
      /* Both, for a coordinator's message to drivers and passengers (w2.57.0). */
      const to = m.mail ? "Email to " + (who || "the coordinator") + "."
        : who && n ? "To " + who + " and " + phones + "."
        : who ? "To " + who + "."
        : "To " + phones + (stops ? ": " + stops : "") + ".";
      /* From w2.70.0, on a line a "Sent:" notice is about. */
      const told = typeof m.coord === "number"
        ? " Coordinator notice: " + m.coord + " phone" + (m.coord === 1 ? "" : "s") + "." : "";
      /* A passenger line that covers several stops shows no words
         (w2.149.0, audit 20 Dec 2026): they would be one stop's. */
      const r = rows[m.id] || { rc: [] };
      const w = m.words ? { w: m.words, p: !!m.wordsP } : (r.w || {});
      const words = w.p && (m.stops || []).length > 1 ? "" : String(w.w || "");
      /* NOT SHOWN (w2.161.0, Asim, 27 Dec 2026): a driver line whose phone
         never asked for its words five minutes on was not shown there. */
      let seen = rcptWords(m, r.rc);
      if (!m.mail && who && !n && !words && !seen && Date.now() - (Number(m.at) || 0) >= 5 * 60000) {
        seen = (m.who || []).map((x) => "Not shown on " + x + "\u2019s phone.").join(" ");
      }
      return { id: m.id, kind: "sent", mail: !!m.mail, title: m.title, body: to + told, words, seen, at: m.at,
               urgent: false, unread: false };
    });
}

/* ---- THE TRAIL, from w2.48.0 (Asim) -------------------------------------

   Each batch that goes to passengers or drivers also puts one notification
   on every coordinator's phone: what went and how many it reached, a batch
   that reached nobody included. The booking reminders, the Sunday morning
   reminders, each driver reminder, a route called off, and every email to
   a driver. Of the live updates during a run, only the two critical ones:
   no word yet that the bus has left, and the bus gone past a booked stop
   unmarked. The bus has left and on its way are for the passengers (Asim).

   Not on the coordinator's Alerts list as an alert of its own: the line in
   What went out is already there. Not held for the quiet hours, because the
   send it reports was not. Never the reason a send fails. Whoever the send
   went to (a coordinator driving that Sunday) is left out.

   once is the batch's own name, so a batch that is swept again on the next
   minute (a window, a retried tap) is reported only the first time. */
const TRAIL_ONCE_KEY = "trail_once";
const TRAIL_ONCE_MAX = 300;

async function trailClaim(env, once) {
  const done = (await cacheGet(env, TRAIL_ONCE_KEY)) || [];
  if (done.indexOf(once) !== -1) return false;
  done.push(once);
  while (done.length > TRAIL_ONCE_MAX) done.shift();
  await cachePut(env, TRAIL_ONCE_KEY, done).run();
  return true;
}

async function trail(env, t) {
  try {
    if (!t || !t.title) return 0;
    /* RECEIPTS WAKE NOBODY, from w2.114.0 (Asim, 25 Nov 2026). A "Sent:"
       line is what What went out already shows; only a coordinator alert in
       its own words (plain: Not started yet, second trip) is pushed. */
    if (!t.plain) return 0;
    if (t.once && !(await trailClaim(env, String(t.once)))) return 0;
    const msg = coordAlertOf({
      id: "t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      kind: t.kind || "trail", title: (t.plain ? "" : "Sent: ") + t.title, body: t.body || "",
      not: Array.isArray(t.not) ? t.not : [], go: t.go || ""
    });
    if (!msg) return 0;
    /* A coordinator alert in its own words (plain) is on the Alerts list too. */
    if (t.plain) { try { await coordLogAdd(env, msg); } catch (e) {} }
    const r = await deliverTrail(env, msg);
    if (r.missed.length) {
      await trailKeep(env, TRAIL_RETRY_KEY, { msg, names: r.missed, line: t.line || "", at: Date.now() });
    }
    /* NOBODY SIGNED IN (w2.159.0, Asim, 27 Dec 2026): an alert that opens a
       screen, when no coordinator has a phone with alerts on, is emailed
       with its one-tap button. */
    if (msg.go && !r.sent && !r.missed.length) {
      await trailKeep(env, TRAIL_MAIL_KEY, { id: msg.id, title: msg.title, body: msg.body, go: msg.go, names: [], at: Date.now() });
    }
    /* Not on a line when no coordinator has alerts on at all. */
    if (t.line && (r.sent || r.missed.length)) await sentCoord(env, t.line, r.sent);
    return r.sent;
  } catch (e) { return 0; }
}

/* A NOTICE NO PHONE TOOK, from w2.70.0 (Asim, 21 Oct 2026: the Wednesday
   booking reminders went out and "Sent: Booking reminders" never reached
   his coordinator app, though its test did).

   Each coordinator's phones are tried best first: the coordinator app, then
   a shared one, then the driver app, moving on only when no phone of the
   kind before was taken by its push service. A coordinator none of whose
   phones took it is tried again on the next tick a minute later, and after
   that emailed, once, by the sheet. A coordinator with alerts on no phone
   at all is not emailed every notice: that is as before. */
const TRAIL_RETRY_KEY = "trail_retry";
const TRAIL_MAIL_KEY = "trail_mail";
const TRAIL_RETRY_MS = 60000;

async function deliverTrail(env, msg, only) {
  const subs = await coordinatorSubs(env, msg.not, true);
  const people = {};
  for (const sub of subs) {
    const k = String(sub.driver || "").trim().toLowerCase();
    if (!k || (only && only.indexOf(k) === -1)) continue;
    (people[k] = people[k] || { name: String(sub.driver || "").trim(), subs: [] }).subs.push(sub);
  }
  const rank = (sub) => (String(sub.app || "") in APP_RANK_COORD) ? APP_RANK_COORD[String(sub.app || "")] : 9;
  const keys = Object.keys(people).length ? await vapidKeys(env) : null;
  let sent = 0;
  const missed = [];
  for (const k of Object.keys(people)) {
    const p = people[k];
    const ranks = p.subs.map(rank).filter((r, i, a) => a.indexOf(r) === i).sort((a, b) => a - b);
    let took = 0;
    for (const r of ranks) {
      for (const sub of p.subs.filter((x) => rank(x) === r)) {
        if (await boxAndPush(env, sub, msg, keys)) took++;
      }
      if (took) break;
    }
    if (took) sent += took; else missed.push(p.name);
  }
  return { sent, missed };
}

/* Into the phone's box and woken; out of the box again if its push service
   refused, so the next thing that phone is woken for is not this. */
async function boxAndPush(env, sub, msg, keys) {
  const k = coordBoxKey(sub.endpoint);
  const box = ((await cacheGet(env, k)) || [])
    .filter((m) => m && Date.now() - (Number(m.at) || 0) < COORD_ALERT_MAX_AGE_MS && m.id !== msg.id);
  box.push(msg);
  while (box.length > COORD_BOX_MAX) box.shift();
  await cachePut(env, k, box).run();
  /* Not tried again: refused, the message comes out of the box and goes by email. */
  if (await pushOne(env, sub, keys, null)) return true;
  const left = ((await cacheGet(env, k)) || []).filter((m) => m && m.id !== msg.id);
  if (left.length) await cachePut(env, k, left).run();
  else await env.DB.prepare("DELETE FROM settings WHERE k=?").bind(k).run();
  return false;
}

async function trailKeep(env, key, item) {
  const list = ((await cacheGet(env, key)) || []).slice(-49);
  list.push(item);
  await cachePut(env, key, list).run();
}

/* On the clock: each notice a minute after it missed, once more, then the
   names still missed are handed to the sheet to email. */
async function retryTrails(env) {
  const list = (await cacheGet(env, TRAIL_RETRY_KEY)) || [];
  if (!list.length) return 0;
  const now = Date.now();
  const due = list.filter((x) => x && now - (Number(x.at) || 0) >= TRAIL_RETRY_MS);
  if (!due.length) return 0;
  const wait = list.filter((x) => x && now - (Number(x.at) || 0) < TRAIL_RETRY_MS);
  if (wait.length) await cachePut(env, TRAIL_RETRY_KEY, wait).run();
  else await env.DB.prepare("DELETE FROM settings WHERE k=?").bind(TRAIL_RETRY_KEY).run();
  let sent = 0;
  for (const x of due) {
    if (!x.msg || now - (Number(x.at) || 0) >= COORD_ALERT_MAX_AGE_MS) continue;
    const names = (x.names || []).map((n) => String(n || "").trim().toLowerCase());
    const r = await deliverTrail(env, x.msg, names);
    sent += r.sent;
    if (x.line && r.sent) await sentCoord(env, x.line, r.sent);
    if (r.missed.length) {
      await trailKeep(env, TRAIL_MAIL_KEY, { id: x.msg.id, title: x.msg.title, body: x.msg.body, go: x.msg.go || "",
                                             names: r.missed, at: now });
    }
  }
  return sent;
}

/* For the sheet's drain, which emails them. Taken as they are handed over:
   an email lost on the way is better than the same one twice. */
async function takeTrailMail(env) {
  const list = (await cacheGet(env, TRAIL_MAIL_KEY)) || [];
  if (!list.length) return [];
  await env.DB.prepare("DELETE FROM settings WHERE k=?").bind(TRAIL_MAIL_KEY).run();
  return list.filter((x) => x && Date.now() - (Number(x.at) || 0) < COORD_ALERT_MAX_AGE_MS)
    .map((x) => ({ id: String(x.id || ""), title: String(x.title || ""), body: String(x.body || ""), go: String(x.go || ""),
                   names: (x.names || []).map(String) }));
}

const trailPhones = (n, who) => n + " " + (who ? who + " " : "") + "phone" + (n === 1 ? "" : "s");

/* An email the sheet has sent, or its batch of duty emails (Code.gs). */
async function handleTrail(env, body) {
  const t = (body && body.trail) || {};
  const title = String(t.title || "").trim().slice(0, 110);
  if (!title) return json({ ok: false, error: "no title" });
  const sent = await trail(env, {
    once: t.once ? String(t.once).slice(0, 120) : "",
    title, body: String(t.body || "").slice(0, 300),
    not: (Array.isArray(t.not) ? t.not : []).map((n) => String(n || "").slice(0, 60))
  });
  return json({ ok: true, sent });
}

/* A DRIVER'S ALERT FROM THE SHEET, from w2.114.0 (Asim, 25 Nov 2026): a
   rota request decided, or a duty changed on the Rota tab, goes to the
   Driver App, and the sheet emails only a name no phone of his took. */
async function handleDriverTell(env, body) {
  const list = (Array.isArray(body && body.list) ? body.list : []).slice(0, 20)
    .map((x) => ({ name: String((x && x.name) || "").trim().slice(0, 60),
                   title: String((x && x.title) || "").trim().slice(0, 110),
                   body: String((x && x.body) || "").trim().slice(0, 300) }))
    .filter((x) => x.name && x.title);
  if (!list.length) return json({ ok: true, pushed: [] });
  /* Already told from here while the sheet was silent (w2.201.0): taken
     as pushed, so neither a phone nor an email has it twice. */
  const told = [], rest = [];
  for (const x of list) {
    let hit = false;
    try {
      const q = await env.DB.prepare("SELECT k FROM settings WHERE k LIKE ?")
        .bind(driverToldKey(x.name, x.title, "").replace(/[%_]/g, "_") + "%").all();
      hit = (q.results || []).some((r) => { const day = String(r.k).split("|").slice(3).join("|"); return day && x.body.indexOf(day) !== -1; });
    } catch (e) {}
    (hit ? told : rest).push(x);
  }
  const r = rest.length ? await tellDriversEach(env, { name: "" }, rest, "sheet", true) : { pushed: [] };
  return json({ ok: true, pushed: (r.pushed || []).concat(told.map((x) => x.name)) });
}

/* EVERY COORDINATOR WITH ALERTS ON NO PHONE, by name, for the sheet to
   email. From w2.40.0, after the Ushers app's "nobody left unalerted". The
   same question the waking asks (DRIVER_SUB_MATCH), so a coordinator is
   emailed exactly when no phone of theirs was going to be woken. Whoever the
   alert is about is left out, as they are from the phones. */
async function coordUnalerted(env, not) {
  const rules = await authRules(env);
  if (!rules.roles.length) return [];
  const marks = rules.roles.map(() => "?").join(",");
  const { results } = await env.DB.prepare(
    "SELECT name FROM drivers WHERE active = 1 AND lower(trim(role)) IN (" + marks + ") ORDER BY ord, name"
  ).bind(...rules.roles).all();
  const skip = (Array.isArray(not) ? not : []).map((n) => String(n || "").trim().toLowerCase());
  const out = [];
  for (const r of results || []) {
    const name = String(r.name || "");
    if (!name || skip.indexOf(name.trim().toLowerCase()) !== -1) continue;
    const hit = await env.DB.prepare(
      "SELECT 1 AS n FROM push_subs WHERE " + DRIVER_SUB_MATCH + " LIMIT 1").bind(name).first();
    if (!hit) out.push(name);
  }
  return out;
}

/* EVERY ACTIVE DRIVER WITH ALERTS ON NO PHONE, by name, from w2.88.0
   (Asim, 10 Nov 2026, after the Ushers app's "chase the ones who have not").
   Coordinators are on the Drivers tab too, so they are counted the same
   way. The same question the waking asks (DRIVER_SUB_MATCH). For the health
   report and the sheet's weekly email. */
async function driversUnalerted(env) {
  const { results } = await env.DB.prepare(
    "SELECT name FROM drivers WHERE active = 1 ORDER BY ord, name").all();
  const out = [];
  for (const r of results || []) {
    const name = String(r.name || "").trim();
    if (!name) continue;
    const hit = await env.DB.prepare(
      "SELECT 1 AS n FROM push_subs WHERE " + DRIVER_SUB_MATCH + " LIMIT 1").bind(name).first();
    if (!hit) out.push(name);
  }
  return out;
}

/* On the clock: whatever the quiet hours held, once they are over. Taken off
   the list before it is sent, so two ticks cannot both send it. */
async function releaseCoordAlerts(env) {
  if (quietNow(await passengerRules(env))) return 0;
  const held = (await cacheGet(env, COORD_HELD_KEY)) || [];
  if (!held.length) return 0;
  await env.DB.prepare("DELETE FROM settings WHERE k=?").bind(COORD_HELD_KEY).run();
  let sent = 0;
  for (const msg of held) {
    if (Date.now() - (Number(msg.at) || 0) >= COORD_ALERT_MAX_AGE_MS) continue;
    sent += await deliverCoordAlert(env, msg);
  }
  return sent;
}

/* The oldest alert in this phone's box, taken out, in the words that are true
   now. A stopped bus that has since been authorised says so, so a phone that
   was out of signal is not sent to deal with something already dealt with. */
async function coordAlertNext(env, endpoint) {
  const k = coordBoxKey(endpoint);
  const box = ((await cacheGet(env, k)) || [])
    .filter((m) => m && Date.now() - (Number(m.at) || 0) < COORD_ALERT_MAX_AGE_MS);
  const m = box.shift();
  if (box.length) await cachePut(env, k, box).run();
  else await env.DB.prepare("DELETE FROM settings WHERE k=?").bind(k).run();
  if (!m) return null;

  let title = m.title, text = m.body;
  if (m.kind === "stopped" && m.reg) {
    try {
      const checks = await checksToday(env);
      const rec = Object.keys(checks).find((reg) => reg.toUpperCase() === m.reg.toUpperCase());
      if (rec && checks[rec].state === "authorised") {
        title = m.reg + " is authorised to run";
        text = (checks[rec].by ? checks[rec].by + " authorised it. " : "") + "The defect stays open.";
      }
    } catch (e) { /* the words as sent */ }
  }
    /* "#open:" so a Coordinator App opened from the alert goes to that screen
     once signed in, and an ordinary reload does not (w2.151.0). */
  const out = { ok: true, tag: "c|" + m.id, url: m.url || ("coord/" + (m.go ? "#open:" + m.go : "")), title, body: text };
  /* A driver's copy (from w2.42.0) carries no coordinator count. */
  if (m.url) Object.defineProperty(out, "forDriver", { value: true, enumerable: false });
  return out;
}

async function pushWhat(env, endpoint, opts) {
  /* A TEST ASKED FOR FROM THE APP, answered before anything about the bus.

     The push carries no payload, so without this a test would wake the phone
     and this function would dutifully tell it where the bus is. The person
     doing the testing would then be reading a real sentence about a real
     Sunday and have no way to tell it apart from the thing he was testing.

     Cleared as it is read, so the next push is the ordinary one again. Five
     minutes, because a push held longer than that has failed the test. */
  const tkey = "test:" + String(endpoint || "");
  const test = await cacheGet(env, tkey);
  if (test) {
    await env.DB.prepare("DELETE FROM settings WHERE k=?").bind(tkey).run();
    /* PROOF THE PHONE WOKE, from w2.86.0 (Asim, 8 Nov 2026: an Android
       passenger was told "Sent" and saw nothing). Only the phone's own
       service worker asks this, so the page can say whether it did. */
    try { await cachePut(env, "testwoke:" + String(endpoint || ""), { at: Date.now() }).run(); } catch (e) {}
    if (Date.now() - (Number(test.at) || 0) < 5 * 60000) {
      return { ok: true, tag: "test", url: "./",
               title: "Alerts are working",
               body: "Test." };
    }
  }

  /* A COORDINATOR ALERT, when this phone has one waiting. Before the driver's
     own words, because it is the reason this phone was woken: a coordinator
     who is not driving today would otherwise be told "Nothing outstanding". */
  try {
    const c = await coordAlertNext(env, endpoint);
    if (c) {
      /* The unread count, for the home-screen icon, from w2.40.0. */
      try {
        const own = await env.DB.prepare("SELECT driver FROM push_subs WHERE endpoint=?")
          .bind(String(endpoint || "")).first();
        if (own && own.driver && !c.forDriver) c.unread = (await coordAlertsFor(env, own.driver)).unread;
      } catch (e) {}
      return c;
    }
  } catch (e) { /* the ordinary answer, below */ }

  const sub = await env.DB.prepare(
    "SELECT * FROM push_subs WHERE endpoint=?").bind(String(endpoint || "")).first();

  /* Not a phone we know. Still answer with something showable: a push event
     that shows no notification at all is held against the site, and the
     browser eventually stops delivering them. */
  if (!sub) {
    return { ok: true, title: "Church Bus", body: "Open the app for the latest.", tag: "bus", url: "./" };
  }

  if (sub.role === "driver") {
    const key = runDay();

    let all = [];
    try { all = await getStops(env); } catch (e) {}
    const todays = await driverRouteToday(env, sub, key, pickupsAndArrivals(all));
    const route = todays.route;

    /* A CHECK OPEN ON THIS PHONE, from v1.117.0: the service worker says so
       when the page has one under way, which covers a start the phone could
       not send for want of signal. Recorded before the words below are
       chosen, so neither check push is what it reads. */
    if (opts && opts.checking && sub.driver) {
      try { await markCheckStarted(env, sub.driver, ""); } catch (e) {}
    }

    /* NOT HIS MORNING, NOTHING TO SAY.

       Every sentence below this line says "your" — your run, your bus, the bus
       has not gone out. The sweep only ever wakes the man the record names, so
       this is not about pushes: it is about what a phone reads when it asks,
       and the record may have changed since it was woken. A driver who is
       nobody's driver today is told nothing, which is what the sweep would
       have told him. */
    /* HIS RUN HAS ENDED, from w2.65.0: the end, and the parked mileage
       while it is still to be keyed (see wakeRunEnded). Asked before the
       rota, because a run he drove as cover is not on his rota line, and
       once it has ended driverRouteToday no longer finds it. Today only,
       and not while he has another run going. */
    /* Only when that is what this phone was last woken for: these words
       must not stand in for a check, set-off or stopped-bus push. */
    const woke = String(sub.last || "").split("|")[0];
    /* Record Bus used after a special event's night (w2.172.0). */
    if (woke === "usedask") {
      const bits = String(sub.last).split("|");
      const sp = specialList().find((x) => x && x.key === bits[1]) || null;
      return { ok: true, tag: "usedask", url: "./#used/" + bits[1] + "/" + encodeURIComponent(bits[2] || ""),
               title: USED_ASK_TITLE,
               body: (bits[2] || "") + ", " + (sp && sp.name ? sp.name + " " : "") + shortDay(bits[1]) + "." };
    }
    try {
      const pk = await parkedWordsFor(env, sub.driver, woke);
      if (pk) return pk;
    } catch (e) { /* the ordinary answer, below */ }
    if (woke === "handno") {
      try {
        const ask = askOf(await (async () => { await ensureHandAsks(env);
          return env.DB.prepare("SELECT * FROM handasks WHERE id=?").bind(String(sub.last || "").split("|")[3] || "").first(); })());
        if (ask && ask.status === "declined" && sameName(ask.from, sub.driver)) {
          return { ok: true, tag: "handno", url: "./#stops", title: ask.route + ": hand over turned down",
                   body: "Hand over to " + ask.to + " turned down." };
        }
      } catch (e) { /* the ordinary answer, below */ }
    }
    if (woke === "handed") {
      try {
        const hb = String(sub.last || "").split("|");
        const h = await handedWords(env, /^\d{4}-\d{2}-\d{2}$/.test(hb[1] || "") ? hb[1] : key, hb[2] || "", sub.driver, all);
        if (h) return h;
      } catch (e) { /* the ordinary answer, below */ }
    }
    if (woke === "church") {
      try {
        const ask = await churchAskWords(env, key, String(sub.last || "").split("|")[2] || "", sub.driver, all);
        if (ask) return ask;
      } catch (e) { /* the ordinary answer, below */ }
    }
    if (woke === "hidden") {
      try {
        const h = await appHiddenWords(env, key, String(sub.last || "").split("|")[2] || "", sub.driver);
        if (h) return h;
      } catch (e) { /* the ordinary answer, below */ }
    }
    if (woke === "ended") {
      try {
        const ended = await runEndedToday(env, key, sub.driver, pickupsAndArrivals(all));
        if (ended) return ended;
      } catch (e) { /* the ordinary answer, below */ }
    }

    /* WOKEN FOR A STOPPED BUS, ANY DAY (w2.201.0, grid test part two). On
       a special event's day the rota row is not his, and a "stopped"
       push read "Nothing outstanding". The bus it named, as the record
       has it now. */
    if ((woke === "stopped" || woke === "clear") && !todays.mine) {
      try {
        const reg = String(sub.last || "").split("|")[2] || "";
        const checks = await checksToday(env);
        const rec = Object.keys(checks).find((r) => r.toUpperCase() === reg.toUpperCase());
        const state = rec ? checks[rec].state : "";
        if (state === "stopped") return { ok: true, tag: "stopped", url: "./", title: reg + " was stopped by today\u2019s check", body: "Do not take it out." };
        if (state === "authorised") {
          const by = String(checks[rec].by || "");
          return { ok: true, tag: "stopped", url: "./", title: reg + " is authorised to run",
                   body: (by ? by + " authorised it. " : "") + "The defect stays open. You can take it out." };
        }
      } catch (e) { /* the ordinary answer, below */ }
    }
    if (!todays.mine) {
      return { ok: true, tag: "end", url: "./", title: "Dominion Assembly Transport",
               body: "Nothing outstanding." };
    }

    /* THE WORDS COME FROM THE RECORD, NEVER FROM THE TAG.

       This read the tag wake() had just written, and it was wrong in a way
       the tests caught and a Sunday would not have. The tag is one value per
       subscription. Two things worth saying in one five minute sweep meant
       two buzzes that both resolved to whichever had been written last, so
       the more important one went out over the wire and arrived as nothing.

       The tag is now for dedup only, which is all it was ever good for. What
       the phone is TOLD is worked out here, from the live record, in the same
       order of importance the sweep uses to decide whether to wake him at
       all. A push that sat in a tunnel for ten minutes therefore says what is
       true when he reads it, and two pushes say the one thing that matters
       most rather than the last thing that happened. */
    let t = null;
    try { t = await tripDriverPayload(env, route); } catch (e) {}

    const d = departStopFor(all, route);
    const due = d && d.time ? londonMoment(key, d.time) : null;
    const when = d && d.time ? d.time : "";
    const now = Date.now();

    if (t && !t.started) {
      let rotaNow = null;
      try { rotaNow = await getRotaRow(env, key); } catch (e) {}
      if (routeCancelled(rotaNow, route)) {
        return { ok: true, tag: "off", url: "./",
                 title: route + " is not running today",
                 body: "Do not take the bus out." };
      }

      /* His bus, stopped by somebody's walkaround. The worst of the four to
         not know, because he finds out at the gate with a bus full of people
         watching him find out. */
      try {
        const buses = await getBuses(env);
        const rotaRow = await getRotaRow(env, key);
        const mine = (await busFor(env, key, route, buses, rotaRow)).reg || "";
        if (mine) {
          const checks = await checksToday(env);
          const rec = Object.keys(checks).find(
            (reg) => reg.toUpperCase() === mine.toUpperCase());
          const state = rec ? checks[rec].state : "";
          if (state === "stopped") {
            return { ok: true, tag: "stopped", url: "./",
                     title: mine + " was stopped by today\u2019s check",
                     /* The same instruction the app itself gives, and for the
                        same reason: which bus goes out when one is condemned
                        is the coordinator's call, not this server's. Generic
                        rather than named, because the coordinator's name lives
                        in config.js on the phone and nothing here has it. */
                     body: "Do not take it out." };
          }
          /* AND THE ANSWER, when it comes. He was told not to drive; this is
             the only way he hears that he may. Worked out from the record
             like everything else here, so a push that sat in a tunnel for ten
             minutes says what is true when he reads it — including, if the
             bus has been stopped again since, that it is stopped again. */
          if (state === "authorised") {
            const by = String((rec && checks[rec].by) || "");
            return { ok: true, tag: "stopped", url: "./",
                     title: mine + " is authorised to run",
                     body: (by ? by + " authorised it. " : "") +
                           "The defect stays open. You can take it out." };
          }
        }
      } catch (e) { /* fall through to whatever else is true */ }

      if (due && now >= due.getTime() && now - due.getTime() < 10 * 60000) {
        return { ok: true, tag: "start", url: "./#stops",
                 title: "Time to set off",
                 body: "Your " + route + " run is due to leave Church" + (when ? " at " + when : " now") +
                       "." };
      }
      if (due && now - due.getTime() >= 10 * 60000) {
        return { ok: true, tag: "start", url: "./#stops",
                 title: "The bus has not gone out",
                 body: "Your " + route + " run" + (when ? " was due at " + when + "." : ".") +
                       " Nothing has started." };
      }

      /* Nothing wrong. Just the morning, said on the morning. Held to before
         the bus is due, so a phone opened at noon is not told to go and drive
         a run that is hours behind it. */
      /* AND IT IS ACTUALLY HIS MORNING.

         driverRouteToday falls back to the route a phone REGISTERED with when
         the man's name matches nobody on the rota — which is right for the
         messages about a route, and wrong for this one, because this sentence
         is about HIM.

         The reachable case is a stand-down. He is rostered, the sweep wakes
         him at eight, the coordinator swaps him off at ten past, and he opens
         the notification at twenty past: "You are driving today. North. Depart
         09:52 after vehicle check." A man sent to a bus he has just been taken
         off, by the very mechanism written to stop stale words arriving —
         everything else in this section is worked out from the record, and
         this one sentence was not.

         Asked of the record, so a rota edited between the push and the tap is
         the rota that answers. */
      /* THE VEHICLE CHECK, from w2.60.0: due, then not started, while no
         check is in or under way. Asked of the record, like the rest. */
      let ck = null;
      try { ck = await checkTimesFor(env, all, route, sub.driver); } catch (e) {}
      if (ck && todays.mine) {
        let reg = "";
        try { reg = (await busFor(env, key, route, await getBuses(env), await getRotaRow(env, key))).reg || ""; } catch (e) {}
        const nudge = await checkNudgeFor(env, key, route, all, sub.driver, reg);
        if (nudge) {
          return { ok: true, tag: "check", url: "./#check",
                   title: nudge === "late" ? "Vehicle check not started" : "Time for the vehicle check",
                   body: route + ". Depart " + ck.depart + "." };
        }
      }

      const lp = londonParts(new Date());
      if (lp.dow === 0 && (!due || now < due.getTime())) {
        /* One sentence carrying the ORDER of the morning, not two facts
           listed. The check comes first and the departure follows it, which
           is the thing a label like "North, out at 09:52" never said. The
           title has already said he is driving, so nothing here repeats it.

           It shortens on its own when the spreadsheet has no Depart row for
           the route, and the short form is still a sentence. */
        /* "Two trips." on a split route (w2.135.0, Asim, 19 Dec 2026). */
        let two = false, t2w = "", nobody = false;
        /* Nobody booked on his route (w2.180.0, week audit 28 Dec 2026). */
        try { nobody = bookingsClosed(key) && !(await routeBooked(env, key, route, await getStops(env, key, { noSplit: true }))); } catch (e) {}
        try {
          const rec = await splitActive(env, key, route);
          two = !!rec;
          /* Trip 2's stops and its time from Church (w2.143.0, Asim, 20 Dec
             2026: the facts about Trip 2, on the alert and its Alerts row). */
          if (rec) {
            const counts = bookingCounts(await liveBookings(env, key));
            const raw = await getStops(env, key, { noSplit: true });
            const names = stopsOnRoute(raw, route)
              .filter((s) => (rec.t2 || []).indexOf(s.id) !== -1 && (Number(counts[s.id]) || 0) > 0)
              .map((s) => s.stop);
            if (names.length) t2w = " Trip 2: " + names.join(", ") + (rec.dep ? ", from Church about " + rec.dep : "") + ".";
          }
        } catch (e) {}
        return { ok: true, tag: "duty", url: "./#stops",
                 title: "You are driving today",
                 body: route + "." + (nobody ? " Nobody booked." : "") + (two ? " Two trips." + t2w : "") + (ck && ck.check ? " Vehicle check " + ck.check + "." : "") +
                       (when ? " Depart " + when + "." : "") };
      }

      return { ok: true, tag: "end", url: "./", title: "Dominion Assembly Transport", body: "Nothing outstanding." };
    }

    if (t && t.started && !t.ended) {
      return { ok: true, tag: "end", url: "./",
               title: "Your run is running", body: "Nothing outstanding." };
    }


    return { ok: true, tag: "end", url: "./", title: "Dominion Assembly Transport", body: "Nothing outstanding." };
  }

  /* Booked for them by a coordinator (w2.117.0, Asim, 29 Nov 2026): that
     seat, on its Sunday, said as booked for them. Once per booking. */
  if (String(sub.last || "").split("|")[0] === "spbook") {
    try {
      const bits = String(sub.last).split("|");
      const w = await specialNudgeWords(env, sub, bits[1], bits[2]);
      if (w) return w;
    } catch (e) { /* the ordinary answer, below */ }
  }
  if (String(sub.last || "").split("|")[0] === "cbooked") {
    try {
      const bits = String(sub.last).split("|");
      const row = await env.DB.prepare("SELECT * FROM bookings WHERE id=?").bind(Number(bits[2]) || 0).first();
      if (row && Number(row.seats) > 0 && String(row.status || "").toLowerCase() !== "cancelled" &&
          row.pid && row.pid === sub.pid && (String(row.sunday) >= runSunday() || specialFor(String(row.sunday)))) {
        const st = (await getStops(env, row.sunday)).find((x) => String(x.id) === String(row.stop_id)) || null;
        const n = Number(row.seats) || 0;
        /* ON THE SECOND TRIP (w2.149.0, audit 20 Dec 2026): a late caller
           put on Trip 2 is told so, with Trip 2's time worked out now that
           the seat is written, not the Trip 1 timetable time. */
        if (st && st.leg === 2) {
          let when = "";
          try {
            const rt = baseRoute(st.route);
            const rec = await splitActive(env, String(row.sunday), rt);
            const phase = await splitPhase(env, String(row.sunday), rt);
            if (rec && !phase.t2) {
              const est = await splitTimes(env, String(row.sunday), rt, rec, phase, rec.legs || {});
              if (est) {
                await splitPatch(env, String(row.sunday), rt, { times: est.times, dep: est.dep, arr: est.arr });
                when = est.times[st.id] || "";
              }
            }
            if (!when) when = (rec && rec.times && rec.times[st.id]) || "";
          } catch (e) {}
          return { ok: true, tag: "book", url: "./",
                   title: n + (n === 1 ? " seat has" : " seats have") + " been booked for you for " + sundayWords(row.sunday),
                   body: st.stop + ", second trip" + (when ? ", about " + when : "") + "." };
        }
        /* Audit 30 Nov 2026 (Asim): the number and the Sunday in the title,
           "2 seats have been booked for you for Sunday 13 Dec". */
        return { ok: true, tag: "book", url: "./",
                 title: n + (n === 1 ? " seat has" : " seats have") + " been booked for you for " + sundayWords(row.sunday),
                 body: ((st && st.stop) || row.stop) + (st && st.time ? ", " + st.time : "") + "." };
      }
    } catch (e) { /* the ordinary answer, below */ }
  }

  /* A special event's route called off (w2.176.0): that night's words,
     whatever day it is read on. */
  {
    const bits = String(sub.last || "").split("|");
    if (bits[0] === "off" && specialFor(bits[1] || "")) {
      try {
        const w = await specialOffWords(env, sub, bits[1], bits[2]);
        if (w) return w;
      } catch (e) { /* the ordinary answer, below */ }
    }
  }

  /* Bus back on (w2.204.0). */
  {
    const bits = String(sub.last || "").split("|");
    if (bits[0] === "bon" && bits[1]) {
      try { return await backOnWords(env, sub, bits[1], bits[2] || ""); } catch (e) { /* the ordinary answer, below */ }
    }
  }

  /* Remember your bus (w2.194.0): at the end of the service. */
  {
    const bits = String(sub.last || "").split("|");
    if (bits[0] === "after" && bits[2]) {
      return { ok: true, tag: "bus", url: "./", title: "Remember your bus immediately after service",
               body: "The " + bits[2] + " bus home." };
    }
  }

  /* The Sunday's booking line on an event's day (w2.218.0, audit PR 1-323):
     the run day is the event's from 12:00, so the words come from the
     Sunday's seat, not the night's run. */
  {
    const bits = String(sub.last || "").split("|");
    if ((bits[0] === "book" || bits[0] === "booked") && bits[1] && bits[1] !== runDay() && specialRunning()) {
      try { return seatWords(await seatFor(env, sub)); } catch (e) { /* the ordinary answer, below */ }
    }
  }

  /* A journey's morning words (w2.191.0): no live run, so from the booking. */
  {
    const bits = String(sub.last || "").split("|");
    const jy = bits[0] === "morn" ? specialFor(bits[1] || "") : null;
    if (isJourney(jy)) {
      try {
        const mine = bookingFor(await liveBookings(env, jy.key), sub.pid || "", sub.ref || "");
        if (mine) {
          const bus = journeyBusName(mine.stopId === JOURNEY_BUS3 ? "Hired" : mine.stopId === JOURNEY_PICK.South ? "South" : "North");
          return { ok: true, tag: "bus", url: "./", title: "Your bus " + spDayWord(jy.key) + " at " + jy.church,
                   body: "Church. " + bus + "." };
        }
      } catch (e) { /* the ordinary answer, below */ }
    }
  }

  let p = null;
  try { p = await tripPayload(env, sub.ref || "", "", "", sub.pid || ""); } catch (e) {}
  if (!p) return { ok: true, title: "Church Bus", body: "Open the app for the latest.", tag: "bus", url: "./" };

  /* NOTHING IS RUNNING. Either bookings are still open for the coming Sunday,
     or they have closed and this phone has no seat. The only thing worth
     saying is about the seat.

     `why: "open"` is the tracking gate and says NOTHING about whether this
     person has booked — it is returned before the booking is even looked up.
     Reading it as "no booking" told a man with a seat to go and book one,
     which is both wrong and the sort of wrong that makes somebody book twice.
     So the booking is asked for here, directly.

     From the record, never from the tag. If he booked in the four minutes
     between the nudge going out and the phone being looked at, what lands
     says he is booked rather than asking him again for something he has
     already done. */
  if (p.why === "nobooking" || p.why === "open") {
    return seatWords(await seatFor(env, sub));
  }

  /* Before anything about a bus, because there is no bus. */
  if (p.why === "cancelled") return offWords(p.stop, p.route, p.date);

  /* THE MORNING IS OVER.

     Above every branch below, because all of them describe a bus on the road
     and once the run has been closed off there is none. Without this,
     picked-up, gone-past and the timetable went on answering all afternoon: a
     man who got off at twenty past ten was still reading "Picked up at Grace
     Rd. Have a good service." at seven in the evening, in place of the one
     thing worth saying to him — that next Sunday is open.

     tripPayload has carried `ended` on every reply it has ever made. This layer
     simply never read it: grep the file before this change and the word does
     not appear once below the payload that sets it. */
  if (p.ended) {
    return seatWords(await seatFor(env, sub, true));
  }

  const stop = String(p.stop || "your stop");

  /* Skipped, and the driver chose Go to Church (w2.116.0). */
  if (p.mine === "church") {
    return { ok: true, tag: "bus", url: "./",
             title: "The bus is on its way to Church", body: stop + "." };
  }
  if (p.mine === "passed") {
    return { ok: true, tag: "bus", url: "./",
             title: "The bus has gone past",
             body: "It was at " + (p.passedStop || "an earlier stop") +
                   (p.passedAtWords ? " at " + p.passedAtWords : "") +
                   ", and nothing was recorded at " + stop + "." };
  }
  /* The page has always told these two apart; the notification did not, and
     a stop marked Nobody there was told it had been picked up. */
  if (p.mine === "served" && p.servedEvent === "empty") {
    return { ok: true, tag: "bus", url: "./",
             title: "Nobody there at " + stop,
             body: "The driver marked nobody waiting" + (p.servedAt ? " at " + p.servedAt : "") +
                   "." };
  }
  if (p.mine === "served") {
    return { ok: true, tag: "bus", url: "./",
             title: "Picked up at " + stop, body: p.servedAt ? "At " + p.servedAt + "." : "" };
  }
  /* BE AT YOUR STOP, IN THE BOLD LINE.

     The title is the only part of a notification that is certainly read: it
     is what shows on a locked screen, in a banner that lasts three seconds,
     and in the list of things that arrived while somebody was in a service.
     Everything below it is for whoever taps.

     So the title carries the INSTRUCTION and the body carries the facts.
     "About 8 min to Breck Rd" is a fact, and a fact is something to think
     about; "Be at your stop in about 8 minutes" is a thing to do. The old
     wording survives in the body, where it belongs.

     The stop name moves out of the title for the same reason. A passenger
     knows which stop is his — he booked it — and the four words that tell
     him what to do should not be competing with it for the first line. */
  /* Skipped for later (w2.184.0, Asim, 28 Dec 2026). */
  if (p.mine === "eta" && p.skipLater && !p.imminent) {
    return { ok: true, tag: "bus", url: "./",
             title: "The bus will come back to " + stop,
             body: p.etaWords ? "Around " + p.etaWords + "." : "" };
  }
  if (p.mine === "eta" && p.imminent) {
    return { ok: true, tag: "bus", url: "./",
             title: "Be at your stop now",
             body: "The bus is a minute or two from " + stop + "." };
  }
  if (p.mine === "eta" && typeof p.minutes === "number") {
    return { ok: true, tag: "bus", url: "./",
             title: p.minutes <= 0 ? "Be at your stop now"
                                   : "Be at your stop in about " + p.minutes + " min",
             body: stop + ". " +
                   (p.etaWords ? "Around " + p.etaWords + ". " : "") +
                   /* The last stop with the time it was marked (w2.150.0, audit 20 Dec
                      2026): "It has just left" was said 20 minutes after the tap. */
                   (p.lastStop ? "Last stop: " + p.lastStop + (p.lastAtWords ? ", " + p.lastAtWords : "") + "."
                               : "It has left Church.") };
  }
  if (p.started) {
    return { ok: true, tag: "bus", url: "./",
             title: "The bus has left Church",
             body: "Yours is due " + (p.scheduled || "shortly") + " at " + stop + "." };
  }

  /* NOTHING HAS RECORDED THE BUS LEAVING, and it was due five minutes ago.
     See wakeNotLeft for why the words go no further than that. */
  if (!p.started && p.route) {
    let dueAt = null;
    try { dueAt = notLeftDue(await getStops(env), runDay(), p.route, Date.now()); } catch (e) {}
    if (dueAt) {
      return { ok: true, tag: "bus", url: "./",
               title: "No word yet that your bus has left Church",
               body: "It was due to leave at " + dueAt + "." +
                     (p.scheduled ? " Yours is due " + p.scheduled + " at " + String(p.stop || "your stop") + "." : "") };
    }
  }

  /* THE FIRST MESSAGE OF THE MORNING. The bus has not started, and he has a
     seat booked on it. Worked out from the record like everything else here,
     so a push that sat in a tunnel until half past ten arrives saying where
     the bus actually is rather than repeating a sentence about eight
     o'clock. */
  if (p.scheduled) {
    return { ok: true, tag: "bus", url: "./",
             title: (isSundayKey(String(p.date || runDay())) ? "Your bus today at " : "Your bus " + spDayWord(String(p.date || runDay())) + " at ") + p.scheduled,
             body: stop + ". Be at your stop a few minutes early." };
  }

  return { ok: true, tag: "bus", url: "./", title: "Church Bus",
           body: "Open the app for the latest." };
}

/* ---- WHO HAS NOT GOT ALERTS ON -----------------------------------------

   The thing there was no way to find out.

   Every alert in this system depends on a driver having tapped Turn on, on
   that handset, and having let the phone ask. Nothing anywhere said who had
   and who had not. The bell proves one phone at a time, by hand, and only for
   whoever is holding it. So a coordinator could train nine drivers, believe
   it was done, and discover on a Sunday that three of them never allowed
   notifications: which looks exactly like the alerts being broken.

   Both halves of the answer are already here. The drivers table is synced
   from the Drivers tab, push_subs is written when somebody taps Turn on.

   ASKED ONE DRIVER AT A TIME, WITH DRIVER_SUB_MATCH: the very query that
   wakes him. A report about whether a man will be woken has to ask the same
   question the waking asks, or it is a report about something else. It was a
   join of its own for one afternoon and disagreed with the sweep on both the
   comparison and the column.

   Nine small indexed lookups off a menu nobody runs in a loop. Cheap enough
   that being right by construction is worth more than one clever join.

   Retired drivers are left out. They are kept on the tab for their history
   and are not going to be driving.

   driversOff is null until it is known. Seeded as an empty array, every way
   this can fail — D1 down, the table gone — read to the caller as "nobody is
   missing", and the one failure this whole feature exists to catch was the
   one it rendered as a tick. onRegister is sent for the same reason: an empty
   register also produces an empty missing list, and that is a wiped Drivers
   tab, not good news. */
async function alertRoll(env) {
  const out = { ok: true, driversOff: null, driversOn: 0, onRegister: 0, passengers: 0 };
  try {
    const reg = await env.DB.prepare(
      "SELECT name FROM drivers WHERE active = 1 ORDER BY ord, name").all();
    const names = (reg.results || []).map((r) => String(r.name || "")).filter(Boolean);
    out.onRegister = names.length;

    const off = [];
    for (const name of names) {
      const hit = await env.DB.prepare(
        "SELECT 1 AS n FROM push_subs WHERE " + DRIVER_SUB_MATCH +
        " LIMIT 1").bind(name).first();
      if (hit) out.driversOn++;
      else off.push(name);
    }
    /* Assigned last, so a throw anywhere above leaves it null. */
    out.driversOff = off;

    const pax = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM push_subs WHERE role <> 'driver'").first();
    out.passengers = Number((pax && pax.n) || 0);
    try { out.passengersSilent = await silentPhones(env); } catch (e) {}
  } catch (err) {
    /* A report that cannot be built is not a reason to answer nothing: the
       version stamp on this reply is the other half of what the caller
       wanted, and json() has already put it there. But it must not come back
       looking like an answer. */
    out.driversOff = null;
    out.rollError = String((err && err.message) || err);
  }
  /* WHOSE NUMBERS IT HOLDS, for the passenger's Message button. From
     w2.29.0. Names only: the sheet already has the numbers, and asks this
     only to find out whether they arrived. null when it could not tell,
     [] when it holds none, which is the fault the check is for. */
  try {
    const book = await cacheGet(env, "driver_wa");
    out.waHeld = (book && typeof book === "object") ? Object.keys(book) : [];
  } catch (err) {
    out.waHeld = null;
  }
  /* WHAT EVERY PHONE HAS ABOUT EACH BUS, from w2.30.0: the due dates the
     driver app warns from, as the sheet last sent them, and how many Vehicle
     Log entries the coordinator's Buses screen holds for each registration.
     Dates and counts only. The sheet holds them against its own tabs, so a
     sync that stops landing is noticed rather than shown as an empty log.
     null when it could not tell. */
  try {
    const extra = (await cacheGet(env, "bus_extra")) || {};
    out.busDates = {};
    for (const r of Object.keys(extra)) out.busDates[r] = Object.assign({}, (extra[r] && extra[r].dates) || {});
  } catch (err) {
    out.busDates = null;
  }
  try {
    const shelf = await cacheGet(env, "coord_shelf");
    const log = (shelf && shelf.vehicles && shelf.vehicles.log) || {};
    out.vlogHeld = {};
    for (const r of Object.keys(log)) out.vlogHeld[r] = (log[r] || []).length;
  } catch (err) {
    out.vlogHeld = null;
  }
  return out;
}

/* ---- signing up --------------------------------------------------------- */

async function handleSubscribe(env, body) {
  const endpoint = String((body && body.endpoint) || "").trim();
  if (!endpoint || endpoint.indexOf("https://") !== 0) {
    return json({ ok: false, error: "no endpoint" });
  }
  const role = String((body && body.role) || "passenger") === "driver" ? "driver" : "passenger";
  /* WHOSE ALERTS, from w2.82.0 (audit, 4 Nov 2026). A phone signed up under
     a driver's name gets his reminders, and a coordinator's gets the
     coordinator alerts, so it takes that person's PIN: the driver app sends
     its key, the coordinator app the PIN it is signed in with. A passenger's
     phone names nobody. */
  if (role === "driver") {
    const who = String((body && body.driver) || "").trim();
    let sure = (await driverSureOf(env, who, body && body.key, false)) === "key";
    if (!sure && body && body.pin) {
      const a = await coordAuth(env, { who: who, pin: body.pin });
      sure = !a.error;
    }
    if (!sure) return json({ ok: false, error: "pin" });
  }
  if (role === "passenger" && body) { body.driver = ""; body.route = ""; }
  const k = (body && body.keys) || {};
  await env.DB.prepare(
    "INSERT INTO push_subs (endpoint,p256dh,auth,role,ref,pid,driver,route,made) " +
    "VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET " +
    "p256dh=excluded.p256dh, auth=excluded.auth, role=excluded.role, ref=excluded.ref, " +
    "pid=excluded.pid, driver=excluded.driver, route=excluded.route, fails=0"
  ).bind(endpoint, String(k.p256dh || ""), String(k.auth || ""), role,
         String((body && body.ref) || ""), String((body && body.pid) || ""),
         String((body && body.driver) || ""), String((body && body.route) || ""),
         Date.now()).run();
  if (role === "driver" && body && body.app) {
    try { await notePushApp(env, endpoint, String(body.app), body.sure === true); } catch (e) {}
  }
  return json({ ok: true });
}

/* ---- confirming a name, in a tenth of a second --------------------------

   This used to be Apps Script's job alone, and Apps Script answers in two to
   eight seconds. The app cached a hash per handset to avoid it, and on the
   coordinator's phone that cache never hit, so every PIN keyed anywhere was a
   round trip taken standing beside a bus.

   Rather than find out why one cache missed, the uncached path is now fast.
   The app still falls back to Apps Script whenever this has no hash to
   compare, so a sheet that has not synced yet behaves exactly as it did.

   The answer shape is Apps Script's, field for field, because the app reads
   one shape and must not learn a second. */
async function pinHashOf(env, name, pin) {
  /* No salt, no match. A random value, fresh every time, equals no stored
     fingerprint: not a real one, not the marker the sheet sends when it has
     no salt either, and not a NULL column, which a constant like null would. */
  if (!pinSaltOf(env)) return "no PIN_SALT " + crypto.randomUUID();
  const norm = pinSaltOf(env) + ":" + String(name || "").trim().toLowerCase() +
               ":" + String(pin || "").replace(/\D/g, "");
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(norm));
  return Array.from(new Uint8Array(buf))
    .map((b) => ("0" + b.toString(16)).slice(-2)).join("");
}

function pinTriesKey(name) {
  return "pinfail:" + String(name || "").trim().toLowerCase();
}

/* WRONG PINS ARE COUNTED PER PHONE, from w2.64.0 (audit, 16 Oct).

   Counted per name, three wrong PINs from anybody locked that name on every
   phone for five minutes. The names are in the app for anyone to read, so a
   stranger could keep a driver locked out at the kerb on a Sunday morning.

   Now each caller has its own three tries: a stranger's phone is locked and
   the driver's is not. The caller is a fingerprint of the address the request
   came from, salted, never the address itself. A caller with no address (the
   tests, a call from inside this Worker) is counted per name as before.

   Behind it, one ceiling per name for everybody together: PIN_NAME_CEILING
   wrong PINs within an hour locks the name for the rest of that hour. That is
   what stops somebody trying ten thousand PINs from ten thousand addresses.
   One caller also has PIN_CALLER_HOUR wrong PINs an hour at most, so one
   stranger on his own can never reach the ceiling: it takes four addresses
   at once. */
const PIN_NAME_CEILING = 30;
const PIN_NAME_WINDOW_MS = 3600 * 1000;
/* AND A DAY'S CEILING, from w2.80.0 (audit, 4 Nov). Thirty an hour, hour
   after hour, still covered all ten thousand four-digit PINs in about two
   weeks. Sixty wrong PINs a day per name for everybody together makes that
   months, and a coordinator's Reset PIN starts it again. A phone that has
   keyed the right PIN goes on past it, as it does past the hour's. */
const PIN_NAME_DAY_CEILING = 60;
const PIN_NAME_DAY_MS = 24 * 3600 * 1000;
function pinFloodDayKey(name) { return pinFloodKey(name) + "|day"; }
const PIN_CALLER_HOUR = 9;
/* A PHONE THAT HAS KEYED THE RIGHT PIN IS NOT HELD BY THE CEILING, from
   w2.66.0 (wrap up audit, 16 Oct). Thirty wrong PINs from four or more
   addresses locked the name everywhere for up to an hour, the coordinator
   app with it, which asks the PIN on every call. An address that had the
   right PIN for this name in the last PIN_KNOWN_DAYS still gets its own
   three tries, but goes on past the ceiling: somebody guessing does not
   have the right PIN. Written at most once a day per address. */
const PIN_KNOWN_DAYS = 30;
function pinKnownKey(env, name) {
  const caller = String((env && env.CALLER) || "");
  return caller ? "pinknown:" + String(name || "").trim().toLowerCase() + "|" + caller : "";
}

function pinFloodKey(name) {
  return "pinflood:" + String(name || "").trim().toLowerCase();
}
function pinCallerKey(env, name) {
  const caller = String((env && env.CALLER) || "");
  return caller ? pinTriesKey(name) + "|" + caller : pinTriesKey(name);
}
/* Every count kept for a name, for a reset to clear. */
function pinTriesClearStmt(env, name) {
  const k = pinTriesKey(name);
  return env.DB.prepare("DELETE FROM settings WHERE k=? OR k LIKE ? OR k=? OR k=? OR k LIKE ?")
    .bind(k, k + "|%", pinFloodKey(name), pinFloodDayKey(name),
          "pinknown:" + String(name || "").trim().toLowerCase() + "|%");
}

/* The request's caller, as a short salted fingerprint. */
async function callerOf(request, env) {
  const ip = String((request && request.headers && request.headers.get("cf-connecting-ip")) || "").trim();
  if (!ip) return "";
  const buf = await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(String(pinSaltOf(env) || saltOf(env)) + "|caller|" + ip));
  return Array.from(new Uint8Array(buf)).slice(0, 8)
    .map((b) => ("0" + b.toString(16)).slice(-2)).join("");
}

/* One gate for every PIN that carries a name: this caller's three tries, and
   the name's ceiling. { locked } or { ok } or { ok:false, left }. */
async function pinGate(env, name, check) {
  const tkey = pinCallerKey(env, name);
  const hkey = env && env.CALLER ? tkey + "|hour" : "";
  const fkey = pinFloodKey(name);
  const now = Date.now();
  const held = await cacheGet(env, tkey);
  let tries = 0;
  if (held && now - (Number(held.at) || 0) < PIN_LOCK_MINUTES * 60000) tries = Number(held.n) || 0;
  if (tries >= PIN_MAX_TRIES) return { locked: true, minutes: PIN_LOCK_MINUTES };
  const hour = hkey ? await cacheGet(env, hkey) : null;
  let hn = 0;
  if (hour && now - (Number(hour.at) || 0) < PIN_NAME_WINDOW_MS) hn = Number(hour.n) || 0;
  if (hn >= PIN_CALLER_HOUR) {
    return { locked: true, minutes: Math.max(1, Math.ceil((PIN_NAME_WINDOW_MS - (now - Number(hour.at))) / 60000)) };
  }
  const flood = await cacheGet(env, fkey);
  let fn = 0;
  if (flood && now - (Number(flood.at) || 0) < PIN_NAME_WINDOW_MS) fn = Number(flood.n) || 0;
  const kkey = pinKnownKey(env, name);
  const known = kkey ? await cacheGet(env, kkey) : null;
  const knownHere = !!(known && now - (Number(known.at) || 0) < PIN_KNOWN_DAYS * 86400000);
  if (fn >= PIN_NAME_CEILING && !knownHere) {
    return { locked: true, minutes: Math.max(1, Math.ceil((PIN_NAME_WINDOW_MS - (now - Number(flood.at))) / 60000)) };
  }
  const dkey = pinFloodDayKey(name);
  const dflood = await cacheGet(env, dkey);
  let dn = 0;
  if (dflood && now - (Number(dflood.at) || 0) < PIN_NAME_DAY_MS) dn = Number(dflood.n) || 0;
  if (dn >= PIN_NAME_DAY_CEILING && !knownHere) {
    return { locked: true, minutes: Math.max(1, Math.ceil((PIN_NAME_DAY_MS - (now - Number(dflood.at))) / 60000)) };
  }
  if (await check()) {
    if (kkey && !(known && now - (Number(known.at) || 0) < 86400000)) {
      try { await cachePut(env, kkey, { at: now }).run(); } catch (e) {}
    }
    if (held || hour) { try { await env.DB.prepare("DELETE FROM settings WHERE k=? OR k=?").bind(tkey, hkey || tkey).run(); } catch (e) {} }
    return { ok: true };
  }
  try { await cachePut(env, tkey, { n: tries + 1, at: now }).run(); } catch (e) {}
  if (hkey) { try { await cachePut(env, hkey, { n: hn + 1, at: hn ? Number(hour.at) : now }).run(); } catch (e) {} }
  try { await cachePut(env, fkey, { n: fn + 1, at: fn ? Number(flood.at) : now }).run(); } catch (e) {}
  try { await cachePut(env, dkey, { n: dn + 1, at: dn ? Number(dflood.at) : now }).run(); } catch (e) {}
  return { ok: false, left: Math.max(0, PIN_MAX_TRIES - tries - 1) };
}

/* ---- A SIGN-IN KEY FOR THE DRIVER APP, from w2.64.0 (audit, 16 Oct) -----

   Walkarounds, runs, stop taps, rota requests and MOT runs carried no PIN,
   only the shared token, which is in a file every phone downloads. Anyone
   who read the public code could send a fake all-clear for a stopped bus, or
   start a fake run and tell passengers the bus was at their stop.

   A right PIN now gets the phone a key for that name. The phone keeps it and
   sends it with each of those. It lasts until his PIN is changed or reset,
   so a phone with no signal on a Sunday still has last week's. Only a
   fingerprint of it is kept here. Ten phones a name at most; the oldest
   goes first.

   A name nobody is asked a PIN for needs no key, as it needs no PIN, but
   its walkaround cannot lift a stop: there is nothing to prove it is his. */
const DRIVER_KEYS_MAX = 10;
let keysReady = false;
async function ensureKeys(env) {
  if (keysReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS driver_keys (" +
    "hash TEXT PRIMARY KEY, name TEXT NOT NULL, made INTEGER NOT NULL)").run();
  keysReady = true;
}
async function keyHashOf(key) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("drvkey|" + String(key || "")));
  return Array.from(new Uint8Array(buf)).map((b) => ("0" + b.toString(16)).slice(-2)).join("");
}
async function keyNameOf(env, key) {
  const k = String(key || "").trim();
  if (!/^[0-9a-f]{32}$/.test(k)) return "";
  await ensureKeys(env);
  const row = await env.DB.prepare("SELECT name FROM driver_keys WHERE hash=?").bind(await keyHashOf(k)).first();
  return row ? String(row.name) : "";
}
/* The phone's own key back when it is still good for this name, a new one
   otherwise. */
async function keyFor(env, name, had) {
  const n = pinKey(name);
  if (had && (await keyNameOf(env, had)) === n) return String(had);
  await ensureKeys(env);
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const key = Array.from(bytes).map((b) => ("0" + b.toString(16)).slice(-2)).join("");
  await env.DB.prepare("INSERT INTO driver_keys (hash, name, made) VALUES (?,?,?)")
    .bind(await keyHashOf(key), n, Date.now()).run();
  /* A key now, so what was refused before it is no longer news (w2.66.0). */
  try { await env.DB.prepare("DELETE FROM settings WHERE k=?").bind("keyrefused:" + n).run(); } catch (e) {}
  await env.DB.prepare(
    "DELETE FROM driver_keys WHERE name=? AND hash NOT IN " +
    "(SELECT hash FROM driver_keys WHERE name=? ORDER BY made DESC LIMIT ?)")
    .bind(n, n, DRIVER_KEYS_MAX).run();
  return key;
}
function keysDropStmt(env, name) {
  return env.DB.prepare("DELETE FROM driver_keys WHERE name=?").bind(pinKey(name));
}

/* How sure this server is that a write in this name is his:
     "key"   his key came with it;
     "open"  an active driver nobody is asked a PIN for, so there is no key
             to have;
     "old"   no key at all, from a phone still on the app from before keys
             (it sends no key field), in the KEYLESS_DAYS after this server
             first ran. That phone cannot be told what is wrong, and refusing
             it would hold every stop tap of a run;
     ""      none of these, and a name the drivers table has never heard of.
   Runs, stop taps, rota requests and MOT runs need any of the first three.
   A walkaround needs "key" to lift a stop. */
const KEYLESS_DAYS = 14;
async function keylessStill(env) {
  try {
    let since = await cacheGet(env, "keys_since");
    if (!since || !Number(since.at)) {
      await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
        .bind("keys_since", JSON.stringify({ at: Date.now() })).run();
      since = await cacheGet(env, "keys_since");
    }
    return !!since && Date.now() - Number(since.at) < KEYLESS_DAYS * 86400000;
  } catch (e) { return false; }
}
async function driverSureOf(env, name, key, keyless) {
  const who = String(name || "").trim();
  if (!who) return "";
  const row = await env.DB.prepare(
    "SELECT name, pin_hash, active FROM drivers WHERE lower(name)=lower(?)").bind(who).first();
  if (!row) return "";
  if (key && (await keyNameOf(env, key)) === pinKey(row.name)) return "key";
  if (Number(row.active) === 0) return "";
  const own = await ownPinOf(env, row.name);
  /* A name with no PIN writes nothing, from w2.81.0 (Asim, 4 Nov 2026). */
  if (!pinWantedOf(row, own)) return "";
  if (keyless && (await keylessStill(env))) return "old";
  return "";
}
function keylessOf(body) {
  return !(body && Object.prototype.hasOwnProperty.call(body, "key"));
}

/* REFUSED FROM A PHONE ON AN OLD APP, from w2.66.0 (wrap up audit, 16 Oct).
   After KEYLESS_DAYS a phone still on an app from before v1.123.0 is
   refused, and that app does not understand the refusal: it keeps the taps
   and tries again, and nobody was told. Kept here per name, the newest, and
   said on both health checks for a week. Only a name the drivers table
   knows, so a stranger's post names nobody. */
const KEY_REFUSED_DAYS = 7;
async function keyRefused(env, name, what, keyless) {
  if (!keyless) return;
  try {
    const row = await env.DB.prepare("SELECT name FROM drivers WHERE lower(name)=lower(?)")
      .bind(String(name || "").trim()).first();
    if (!row) return;
    await cachePut(env, "keyrefused:" + pinKey(row.name), { name: row.name, what: what, at: Date.now() }).run();
  } catch (e) {}
}
/* "Bro A's stop taps at 08:12 on 18/10", newest first, for a week. */
async function keyRefusedLines(env) {
  const out = [];
  try {
    const q = await env.DB.prepare("SELECT v FROM settings WHERE k LIKE 'keyrefused:%'").all();
    const since = Date.now() - KEY_REFUSED_DAYS * 86400000;
    const rows = (q.results || []).map((r) => { try { return JSON.parse(r.v); } catch (e) { return null; } })
      .filter((r) => r && Number(r.at) > since).sort((a, b) => Number(b.at) - Number(a.at));
    for (const r of rows) {
      const when = new Date(Number(r.at));
      out.push(r.name + ": " + r.what + ", " + londonHHMM(when) + " on " + shortDay(londonKey(when)));
    }
  } catch (e) {}
  return out;
}
function keyRefusedWords(list) {
  return "Refused from a phone on an app older than v1.123.0, with no PIN key: " + list.join("; ") + ".";
}

async function handlePin(env, body) {
  const name = String((body && body.driver) || "").trim();
  const pin  = String((body && body.pin) || "").replace(/\D/g, "");
  if (!name) return json({ ok: false, error: "no driver" });

  const row = await env.DB.prepare(
    "SELECT name, pin_hash FROM drivers WHERE lower(name)=lower(?)").bind(name).first();

  /* Not a name this server has. It cannot answer, and saying so sends the
     app to its own copy on the phone rather than letting a man through on a
     shrug. */
  if (!row) return json({ ok: false, error: "unknown driver" });
  const own = await ownPinOf(env, row.name);
  /* No PIN, no sign-in, from w2.81.0 (Asim, 4 Nov 2026). */
  if (!pinWantedOf(row, own)) return json({ ok: true, valid: false, noPin: true });

  const gate = await pinTry(env, row, own, pin);
  if (gate.locked) return json({ ok: true, valid: false, locked: true, minutes: gate.minutes || PIN_LOCK_MINUTES });
  if (!gate.ok) return json({ ok: true, valid: false, left: gate.left });
  /* ONE PHONE PER RUN (w2.59.0): his run is out on another phone that is
     still talking. Asked only after a right PIN. */
  try {
    if (await runOnOtherPhone(env, row.name, phoneOf(body && body.phone))) {
      return json({ ok: true, valid: false, elsewhere: true });
    }
  } catch (e) {}
  /* askPinChange: on the default PIN and never asked, so the app asks once
     whether to keep it. Only ever on a right PIN. */
  /* The phone's key for the writes that carry his name, from w2.64.0. */
  let key = "";
  try { key = await keyFor(env, row.name, body && body.key); } catch (e) {}
  return json({ ok: true, valid: true, askPinChange: onDefaultUnasked(row, own), key: key || undefined });
}

/* ---- WHO IS BOOKED AT HIS STOPS, from w2.46.0 (Asim) --------------------

   The driver app's pickup pop-up names the stop and offers Call passenger for
   each booking there that has a number. The numbers go to one phone only:
   the one signed in as the driver of the run that is out on that route now,
   with his PIN. The board every phone can read never carries them.

   { driver, pin, route }. Answers { people: { stopId: [{ phone, seats }] } }
   for the route's bookings this Sunday, numbers or not. */
/* THE NIGHT'S LIST FOR ITS DRIVER (w2.169.0, Asim, 27 Dec 2026): a driver
   named on a special event sees that night's stops on his route, the time
   at each, who is booked with Call passenger, and Bus home. Until it is over. */
function specialsForDrivers(now) {
  const t = (now || new Date()).getTime();
  /* Kept a day past its end (w2.171.0), for Record Bus used the night after (w2.172.0). */
  return specialList().filter((s) => s && s.key && !specialOver(s, t - 86400000))
    .map((s) => ({ date: s.key, name: s.name, church: s.church, north: s.north || "", south: s.south || "", check: !!s.check,
                   /* Its own day, in ms (w2.190.0): the Driver App's run day and list. */
                   from: specialStart(s).getTime(), end: specialEnd(s).getTime(),
                   /* A journey (w2.192.0, audit 28 Dec 2026): no Start trip, a Bus used. */
                   kind: isJourney(s) ? "journey" : "", status: String(s.status || ""),
                   /* Its own closing time (w2.220.0): the Stops card names it. */
                   /* Closed by its own clock, open or not yet (w2.221.0). */
                   cutoff: cutoffWordsFor(s.key),
                   closed: specialCloseAt(s) ? t > specialCloseAt(s).getTime() : bookingsClosed(s.key),
                   closeAt: specialCloseAt(s) ? specialCloseAt(s).getTime() : 0 }));
}
/* Each special's bus per route (w2.192.0): the Driver App's Vehicles label
   names the earliest event's buses, not the coming Sunday's. */
async function specialsForDriversBuses(env, list) {
  let buses = [];
  try { buses = await getBuses(env); } catch (e) { return list; }
  for (const x of list) {
    let row = null;
    try { row = await getRotaRow(env, x.date); } catch (e) {}
    for (const rt of ["North", "South"]) {
      try { x[rt === "North" ? "northBus" : "southBus"] = (await busFor(env, x.date, rt, buses, row)).reg || ""; } catch (e) {}
    }
    /* Handed to (w2.225.0): that driver's Driver App opens the event list. */
    try { const h = await spRunHolders(env, x.date); x.northRun = h.North; x.southRun = h.South; } catch (e) {}
    /* Mileage keyed at Start trip, per bus (w2.221.0): Bus used fills it in. */
    x.taken = [];
    try {
      const held = (await cacheGet(env, "sptaken|" + x.date)) || {};
      for (const r of Object.keys(held)) {
        const t = held[r];
        if (t && Number(t.miles) > 0) x.taken.push({ reg: r, miles: Number(t.miles), driver: String(t.driver || "") });
      }
    } catch (e) {}
    /* Its driver's Depart (and Check, when ticked) on the hub button (w2.209.0). */
    try {
      const sp = specialList().find((y) => y && y.key === x.date) || null;
      if (sp) {
        const night = await nightStops(env, sp);
        for (const rt of ["North", "South"]) {
          const who = rt === "North" ? sp.north : sp.south;
          const tm = await specialDutyTimes(env, sp, night, rt, who || "");
          const pre = rt === "North" ? "north" : "south";
          x[pre + "Dep"] = tm ? tm.depart : "";
          x[pre + "Check"] = tm ? tm.check : "";
        }
      }
    } catch (e) {}
    /* A journey's Bus 2 (w2.194.0): anybody on it, so its driver is asked
       for Bus used only when it went. */
    if (x.kind === "journey") {
      const sp = specialList().find((y) => y && y.key === x.date) || null;
      try { x.bus2Booked = !!(sp && await routeBooked(env, x.date, "South", journeyStops(sp))); } catch (e) {}
    }
  }
  return list;
}
/* Who an event's runs were handed to, per route, or "" (w2.225.0). */
async function spRunHolders(env, key) {
  const out = { North: "", South: "" };
  for (const rt of ["North", "South"]) {
    try { const t = await tripState(env, key, rt); if (t && t.handed && t.handed.to) out[rt] = String(t.handed.to); } catch (e) {}
  }
  return out;
}
async function handleSpecialPeople(env, body) {
  const name = String((body && body.driver) || "").trim();
  const pin  = String((body && body.pin) || "").replace(/\D/g, "");
  const date = String((body && body.date) || "");
  if (!name) return json({ ok: false, error: "no driver" });
  const row = await env.DB.prepare(
    "SELECT name, pin_hash FROM drivers WHERE lower(name)=lower(?)").bind(name).first();
  if (!row) return json({ ok: false, error: "unknown driver" });
  const own = await ownPinOf(env, row.name);
  if (pinWantedOf(row, own)) {
    const gate = await pinTry(env, row, own, pin);
    if (gate.locked) return json({ ok: false, error: "locked", minutes: PIN_LOCK_MINUTES });
    if (!gate.ok) return json({ ok: false, error: "bad pin" });
  }
  const t = Date.now();
  /* Until 06:00 the morning after (w2.188.0, Asim, 28 Dec 2026): the bus
     home goes after midnight, and its driver needs who is going home. */
  const sp = specialList().find((x) => x && x.key === date && !specialOver(x, t - 6 * 3600000)) || null;
  if (!sp) return json({ ok: false, error: "not on the live server" });
  let route = sameName(sp.north, row.name) ? "North" : sameName(sp.south, row.name) ? "South" : "";
  /* Or the driver the run was handed to (w2.225.0, Asim 31 Dec 2026: Bro
     Abiodun takes the Crossover's South drop-off). */
  if (!route) {
    const held = await spRunHolders(env, sp.key);
    route = sameName(held.North, row.name) ? "North" : sameName(held.South, row.name) ? "South" : "";
  }
  if (!route) return json({ ok: false, error: "not your run" });
  const all = await nightStops(env, sp);
  const dep = all.find((x) => x.route === route && x.depart) || null;
  const church = all.find((x) => x.route === route && x.arrival) || null;
  const rows = await liveBookings(env, sp.key);
  const homes = await specialHomes(env, sp.key);
  const stops = all.filter((x) => x.route === route && !x.depart && !x.arrival).map((x) => {
    const here = rows.filter((b) => b.stopId === x.id && b.seats > 0);
    /* Its pin and postcode (w2.225.0): a map link beside each booked stop. */
    return { id: x.id, time: x.time, stop: x.stop, where: x.where || "", temp: !!x.temp,
             postcode: x.postcode || "", lat: x.lat == null ? null : x.lat, lng: x.lng == null ? null : x.lng,
             seats: here.reduce((n, b) => n + b.seats, 0),
             people: here.map((b) => ({ phone: String(b.phone || "").trim(), seats: b.seats, home: homes[String(b.row)] === true })) };
  });
  return json({ ok: true, date: sp.key, name: sp.name, route, leave: isJourney(sp) ? sp.church : dep ? dep.time : "",
                church: church ? church.time : sp.church, closed: bookingsClosed(sp.key), stops,
                /* A journey (w2.191.0): Bus 1 / Bus 2, everyone at Church. */
                journey: isJourney(sp), bus: isJourney(sp) ? journeyBusName(route) : "" });
}

async function handleStopPeople(env, body) {
  const name = String((body && body.driver) || "").trim();
  const pin  = String((body && body.pin) || "").replace(/\D/g, "");
  const route = String((body && body.route) || "").trim();
  if (!name) return json({ ok: false, error: "no driver" });
  if (!route) return json({ ok: false, error: "no route" });

  const row = await env.DB.prepare(
    "SELECT name, pin_hash FROM drivers WHERE lower(name)=lower(?)").bind(name).first();
  if (!row) return json({ ok: false, error: "unknown driver" });
  const own = await ownPinOf(env, row.name);
  if (pinWantedOf(row, own)) {
    const gate = await pinTry(env, row, own, pin);
    if (gate.locked) return json({ ok: false, error: "locked", minutes: PIN_LOCK_MINUTES });
    if (!gate.ok) return json({ ok: false, error: "bad pin" });
  }

  /* An event before its night (w2.216.0, Asim 30 Dec 2026: its card opens
     its own Stops and bookings): the driver named for this route on it. */
  const evDay = String((body && body.date) || "").trim();
  const ev = evDay && evDay !== runDay() ? specialFor(evDay) : null;
  if (ev && !isJourney(ev)) {
    let evRow = null;
    try { evRow = await getRotaRow(env, ev.key); } catch (e) {}
    const named = route === "South" ? ev.south : route === "North" ? ev.north : "";
    if (routeCancelled(evRow, route) || !sameName(named, row.name)) return json({ ok: false, error: "not your run" });
    const evStops = pickupsAndArrivals(await nightStops(env, ev, { noPlan: true }));
    const on = {};
    for (const s of evStops) if (s.route === route && !s.arrival) on[s.id] = true;
    const homes = await specialHomes(env, ev.key);
    const people = {};
    for (const b of await liveBookings(env, ev.key)) {
      if (!on[b.stopId] || !(b.seats > 0)) continue;
      (people[b.stopId] = people[b.stopId] || []).push({
        phone: String(b.phone || "").trim(), seats: b.seats, home: homes[String(b.row)] === true });
    }
    return json({ ok: true, date: ev.key, route: route, trip: null, people: people });
  }

  const key = runDay();
  const state = await tripState(env, key, route);
  /* Before Start trip too, from w2.130.0 (Asim, 13 Dec 2026: the driver
     rings his passengers in advance): the coming Sunday's rota driver on
     that route, cover first. */
  let mine = state.started && !state.ended && sameName(state.driver, row.name);
  if (!mine && !state.started) {
    let rotaRow = null;
    try { rotaRow = await getRotaRow(env, key); } catch (e) {}
    mine = !!rotaRow && !routeCancelled(rotaRow, route) && sameName(rotaDriverFor(rotaRow, route), row.name);
  }
  if (!mine) return json({ ok: false, error: "not your run" });

  const stops = pickupsAndArrivals(await getStops(env));
  const onRoute = {};
  for (const s of stops) if (s.route === route && !s.arrival) onRoute[s.id] = true;
  const people = {};
  /* Drop-off on the night itself too (w2.216.0). */
  const homesNow = specialFor(key) ? await specialHomes(env, key) : {};
  for (const b of await liveBookings(env, key)) {
    if (!onRoute[b.stopId] || !(b.seats > 0)) continue;
    (people[b.stopId] = people[b.stopId] || []).push({
      phone: String(b.phone || "").trim(), seats: b.seats,
      /* "No drop-off" said, not left blank (w2.227.0, Asim 31 Dec 2026):
         an event's bookings carry yes or no; a Sunday's carry neither. */
      ...(specialFor(key) ? { home: homesNow[String(b.row)] === true } : {}) });
  }
  return json({ ok: true, date: key, route: route, trip: state.trip, people: people });
}

/* ==========================================================================
   A DRIVER'S OWN PIN, from w2.39.0
   ==========================================================================

   Copied from the Ushers app (drolnstone/ushers, server/worker.js:
   pinHash, phoneDefaultPin, aPinChange, aPinKeep, aUsherResetPin), changed
   only where this system has no sessions.

   THE DEFAULT PIN is the last four digits of the driver's Phone on the
   Drivers tab. The sheet works it out and sends only its salted hash, in
   drivers.pin_hash, exactly as it sent the PIN column's before. There is no
   PIN column any more.

   HIS OWN PIN lives here and nowhere else, in driver_pins: a random salt for
   each driver, PBKDF2-SHA-256, and PIN_SALT as the secret pepper, which is
   the Ushers app's PIN_PEPPER under the name this Worker already has. Four
   digits, never the one he has, never his default.

   A RESET, from the coordinator's app, deletes his row, so he is back on the
   default and asked again.

   ASKED ONCE. On the default and never asked, the sign-in answer carries
   askPinChange and the app asks "Do you wish to keep your default PIN?".
   Unlike Ushers, nothing here refuses other work until he answers: a
   question must never hold up a bus at the kerb.

   The sync never touches driver_pins, so a driver's own PIN outlives every
   push of the Drivers tab. Keyed by the name, lower case: a driver renamed
   on the tab is a new name, on the default. */
let pinsReady = false;
async function ensurePins(env) {
  if (pinsReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS driver_pins (" +
    "name TEXT PRIMARY KEY, pin_salt TEXT DEFAULT '', pin_hash TEXT DEFAULT '', " +
    "pin_iter INTEGER DEFAULT 0, set_at INTEGER, kept INTEGER DEFAULT 0)").run();
  pinsReady = true;
}

function pinKey(name) { return String(name || "").trim().toLowerCase(); }

async function ownPinOf(env, name) {
  await ensurePins(env);
  return await env.DB.prepare("SELECT * FROM driver_pins WHERE name=?").bind(pinKey(name)).first();
}

async function ownPinsAll(env) {
  await ensurePins(env);
  const q = await env.DB.prepare("SELECT * FROM driver_pins").all();
  const out = {};
  for (const r of (q.results || [])) out[r.name] = r;
  return out;
}

function hasOwnPin(own) { return !!(own && own.pin_hash); }
/* Whether anybody is asked for a PIN under this name: his own, or a default. */
function pinWantedOf(row, own) { return !!(row && row.pin_hash) || hasOwnPin(own); }
function onDefaultUnasked(row, own) {
  return !!(row && row.pin_hash) && !hasOwnPin(own) && !(own && Number(own.kept));
}

const PIN_ITERATIONS = 20000;   /* the Ushers default. Workers cap PBKDF2 at 100000 */
const PIN_LENGTH = 4;

function bytesHex(buf) {
  return Array.from(new Uint8Array(buf)).map((b) => ("0" + b.toString(16)).slice(-2)).join("");
}
function hexBytes(h) {
  const s = String(h || "");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
}

async function ownPinHash(env, pin, saltHex, iterations) {
  /* No pepper, no match, as with pinHashOf. */
  if (!pinSaltOf(env)) return "no PIN_SALT " + crypto.randomUUID();
  const key = await crypto.subtle.importKey("raw",
    new TextEncoder().encode(pinSaltOf(env) + ":" + String(pin || "").replace(/\D/g, "")),
    "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: hexBytes(saltHex), iterations: Number(iterations) || PIN_ITERATIONS },
    key, 256);
  return bytesHex(bits);
}

/* His own PIN when he has one, and then the default is no longer his. */
async function pinMatchesOf(env, row, own, pin) {
  const p = String(pin || "").replace(/\D/g, "");
  if (!p || !row) return false;
  if (hasOwnPin(own)) return (await ownPinHash(env, p, own.pin_salt, own.pin_iter)) === own.pin_hash;
  return !!row.pin_hash && (await pinHashOf(env, row.name, p)) === row.pin_hash;
}

/* The three tries and five minutes, around one check. */
async function pinTry(env, row, own, pin) {
  return await pinGate(env, row.name, () => pinMatchesOf(env, row, own, pin));
}

/* A line for the History tab, through the coordinator's queue, which the
   drain already carries to the sheet. Never the PIN. */
function pinHistoryStmt(env, name, what, by, words) {
  return env.DB.prepare(
    "INSERT OR IGNORE INTO coord_actions (id, kind, sunday, body, by_name, made, words) VALUES (?,?,?,?,?,?,?)")
    .bind("pin-" + crypto.randomUUID(), "pin", "", JSON.stringify({ name: name, what: what }),
          by, Date.now(), words);
}

/* The driver app's two: { driver, pin, newPin } and { driver, pin }. Both
   check the PIN he has now, under the same lockout as signing in. */
async function pinDriverOf(env, body) {
  const name = String((body && body.driver) || "").trim();
  if (!name) return { error: { ok: false, error: "no driver" } };
  const row = await env.DB.prepare(
    "SELECT name, pin_hash FROM drivers WHERE lower(name)=lower(?)").bind(name).first();
  if (!row) return { error: { ok: false, error: "unknown driver" } };
  const own = await ownPinOf(env, row.name);
  /* Nothing to prove who he is, so nothing may be set: anybody could pick
     his name and lock him out. The coordinator puts a phone number in. */
  if (!pinWantedOf(row, own)) return { error: { ok: false, error: "no pin" } };
  const gate = await pinTry(env, row, own, body.pin);
  if (gate.locked) return { error: { ok: true, valid: false, locked: true, minutes: gate.minutes || PIN_LOCK_MINUTES } };
  if (!gate.ok) return { error: { ok: true, valid: false, left: gate.left } };
  return { row: row, own: own };
}

async function handlePinChange(env, body) {
  const who = await pinDriverOf(env, body || {});
  if (who.error) return json(who.error);
  const row = who.row;
  const next = String((body && body.newPin) || "");
  if (!new RegExp("^\\d{" + PIN_LENGTH + "}$").test(next)) {
    return json({ ok: true, valid: true, changed: false, error: "pin shape" });
  }
  if (next === String(body.pin || "").replace(/\D/g, "") ||
      (row.pin_hash && (await pinHashOf(env, row.name, next)) === row.pin_hash)) {
    return json({ ok: true, valid: true, changed: false, error: "same pin" });
  }
  await ensureCoord(env);
  const salt = bytesHex(crypto.getRandomValues(new Uint8Array(16)));
  const hash = await ownPinHash(env, next, salt, PIN_ITERATIONS);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO driver_pins (name, pin_salt, pin_hash, pin_iter, set_at, kept) VALUES (?,?,?,?,?,0) " +
      "ON CONFLICT(name) DO UPDATE SET pin_salt=excluded.pin_salt, pin_hash=excluded.pin_hash, " +
      "pin_iter=excluded.pin_iter, set_at=excluded.set_at, kept=0")
      .bind(pinKey(row.name), salt, hash, PIN_ITERATIONS, Date.now()),
    pinHistoryStmt(env, row.name, "changed", row.name, row.name + " changed their PIN.")
  ]);
  /* A new PIN, so every phone's key for him goes, and this one gets a new. */
  let key = "";
  try { await ensureKeys(env); await keysDropStmt(env, row.name).run(); key = await keyFor(env, row.name, ""); } catch (e) {}
  /* And every address known by the old one (w2.66.0). */
  try { await pinTriesClearStmt(env, row.name).run(); } catch (e) {}
  return json({ ok: true, valid: true, changed: true, key: key || undefined });
}

async function handlePinKeep(env, body) {
  const who = await pinDriverOf(env, body || {});
  if (who.error) return json(who.error);
  let key = "";
  try { key = await keyFor(env, who.row.name, body && body.key); } catch (e) {}
  if (!onDefaultUnasked(who.row, who.own)) return json({ ok: true, valid: true, kept: true, key: key || undefined });
  await ensureCoord(env);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO driver_pins (name, set_at, kept) VALUES (?,?,1) " +
      "ON CONFLICT(name) DO UPDATE SET kept=1 WHERE driver_pins.pin_hash=''")
      .bind(pinKey(who.row.name), Date.now()),
    pinHistoryStmt(env, who.row.name, "kept", who.row.name, who.row.name + " kept the default PIN.")
  ]);
  return json({ ok: true, valid: true, kept: true, key: key || undefined });
}

/* The coordinator's app: back to the default PIN, and asked again. The
   lockout goes too, which is usually why he was rung. */
async function actPinReset(env, me, act) {
  const name = String((act && act.name) || "").trim();
  const row = name ? await env.DB.prepare(
    "SELECT name, pin_hash FROM drivers WHERE lower(name)=lower(?)").bind(name).first() : null;
  if (!row) return { ok: false, error: "That driver is not on the Drivers tab." };
  if (!row.pin_hash) {
    return { ok: false, error: row.name + " has no phone number on the Drivers tab, so there is no default PIN to go back to." };
  }
  await ensurePins(env);
  await ensureKeys(env);
  return { ok: true, sunday: "",
           stmts: [env.DB.prepare("DELETE FROM driver_pins WHERE name=?").bind(pinKey(row.name)),
                   pinTriesClearStmt(env, row.name), keysDropStmt(env, row.name)],
           body: { name: row.name, what: "reset" },
           words: row.name + ": PIN reset to the default." };
}

/* ==========================================================================
   AUTHORISING A STOPPED BUS
   ==========================================================================
   The second of the two ways out of a check that stopped a bus. The other is
   the Outcome column on the Checks tab, which reaches here through the
   ordinary sync. Both write the same thing and neither one closes the defect.

   THE PIN IS THE LOCK. The role test below decides who is OFFERED the button
   in the app; it is not a security boundary, because the name is picked from
   a dropdown anybody can open, and it is not pretending to be one. What
   cannot be got round is that the four digits are checked against that
   person's own hash, under the same three-try lockout as every other PIN in
   this system, and the name that goes on the record is the name that was
   verified. An authorisation always has somebody to ask about it. */

/* Told by Apps Script on every sync. The fallback is the settled default, so
   a Worker deployed before the next sync still behaves the way the settings
   say rather than refusing everybody or letting anybody through. */
const AUTH_ROLES_FALLBACK = ["Coordinator", "Minister in Charge"];

async function authRules(env) {
  let r = null;
  try { r = await cacheGet(env, "auth_rules"); } catch (e) {}
  const roles = (r && Array.isArray(r.roles) && r.roles.length) ? r.roles : AUTH_ROLES_FALLBACK;
  return {
    roles: roles.map((x) => String(x || "").trim().toLowerCase()).filter(Boolean),
    sameHandBothWays: !(r && r.sameHandBothWays === false)
  };
}

async function handleAuthorise(env, body) {
  const a    = (body && body.authorise) || {};
  const reg  = String(a.reg || "").trim();
  const who  = String(a.who || "").trim();
  const pin  = String(a.pin || "").replace(/\D/g, "");
  if (!reg) return json({ ok: false, error: "no reg" });
  if (!who) return json({ ok: false, error: "no driver" });

  const row = await env.DB.prepare(
    "SELECT name, role, pin_hash FROM drivers WHERE lower(name)=lower(?)").bind(who).first();
  if (!row) return json({ ok: false, error: "unknown driver" });

  const rules = await authRules(env);
  if (rules.roles.indexOf(String(row.role || "").trim().toLowerCase()) === -1) {
    return json({ ok: false, error: "not authorised" });
  }

  /* There has to be something to authorise. Without this a bus with no check
     at all could be signed off, which would read on the record as a
     walkaround that never happened being waved through. */
  const day = londonKey(new Date());
  const chk = await env.DB.prepare(
    "SELECT * FROM checks_today WHERE day=? AND upper(trim(reg))=upper(trim(?))"
  ).bind(day, reg).first();
  if (!chk || chk.state !== "stopped") return json({ ok: false, error: "no check" });

  /* Whether the man who found it may also sign it off. A setting, and the
     server keeps it as well as the app so that turning it off actually turns
     it off rather than only hiding a button. */
  if (!rules.sameHandBothWays &&
      String(chk.driver || "").trim().toLowerCase() === who.toLowerCase()) {
    return json({ ok: false, error: "same hand" });
  }

  /* No hash against the name is not a way in here. Everywhere else in this
     system a driver without a PIN is simply not asked for one, because the
     alternative is a man locked out at a kerb with a check to do. This is the
     opposite case: it lets a bus out with a fault on it, so a name with
     nothing to check against cannot do it. */
  const own = await ownPinOf(env, row.name);
  if (!pinWantedOf(row, own)) return json({ ok: false, error: "no pin" });

  const gate = await pinTry(env, row, own, pin);
  if (gate.locked) return json({ ok: false, locked: true, minutes: gate.minutes || PIN_LOCK_MINUTES });
  if (!gate.ok) return json({ ok: false, error: "bad pin", left: gate.left });
  /* A coordinator's own PIN, never the default (w2.82.0, audit). */
  if (!hasOwnPin(own)) return json({ ok: false, error: "default pin" });
  const now  = Date.now();

  /* Named by the check it lifts, so a later walkaround is never mistaken for
     the one that was signed off, whatever the clocks say. */
  const rec = { reg: reg.toUpperCase(), day: day, by: row.name,
                inspector: String(chk.driver || ""), at: now, via: "app",
                checkId: String(chk.check_id || "") };
  await cachePut(env, authKey(day, reg), rec).run();
  await noteDecision(env, day, reg, rec.checkId, now);

  return json({ ok: true, authorised: true, by: row.name, at: now,
                checkId: rec.checkId });
}

/* ==========================================================================
   CLOSING SOMEBODY ELSE'S RUN
   ==========================================================================

   A driver ends his own run and nobody else's. That is the rule handleTrip
   enforces above, and it is not softened by a confirmation dialog: an "are
   you sure" in front of a destructive act that belongs to another man is not
   a safeguard, it is a speed bump, and the morning it matters is the morning
   somebody taps through it.

   So there is exactly one deliberate way to close a run that is not yours,
   and it is the same shape as authorising a stopped bus: a coordinator, his
   own PIN, checked here, with the same three tries and the same five minute
   lockout. The row lands under the DRIVER'S name, because it was his run and
   the record should go on saying so, and `ended_by` carries the coordinator's
   name, because a run somebody else closed is a different fact from one that
   ended at the kerb.

   The bus being back is not in question here. This is about the record and
   the passenger page, both of which need a run to close so that next week's
   bookings can open. */
async function handleEndRun(env, body) {
  const e     = (body && body.endrun) || {};
  const route = String(e.route || "").trim() || "North";
  const who   = String(e.who || "").trim();
  const pin   = String(e.pin || "").replace(/\D/g, "");
  if (!who) return json({ ok: false, error: "no driver" });

  const row = await env.DB.prepare(
    "SELECT name, role, pin_hash FROM drivers WHERE lower(name)=lower(?)").bind(who).first();
  if (!row) return json({ ok: false, error: "unknown driver" });

  /* The same register of roles that may sign a stopped bus out. Two lists
     would be two things to keep in step and one of them would drift. */
  const rules = await authRules(env);
  if (rules.roles.indexOf(String(row.role || "").trim().toLowerCase()) === -1) {
    return json({ ok: false, error: "not authorised" });
  }

  const key = runDay();
  let open = null;
  try { open = await tripState(env, key, route); } catch (err) {}
  if (!open || !open.started) return json({ ok: false, error: "no run" });
  if (open.ended) return json({ ok: true, already: true, ended: open.ended });

  /* His own run too, from w2.53.0. It used to be sent back to End trip in
     the driver app, which no longer has one, so this is now the only hand
     that can close it. Same PIN as anybody else's. */

  const own = await ownPinOf(env, row.name);
  if (!pinWantedOf(row, own)) return json({ ok: false, error: "no pin" });

  const gate = await pinTry(env, row, own, pin);
  if (gate.locked) return json({ ok: false, locked: true, minutes: gate.minutes || PIN_LOCK_MINUTES });
  if (!gate.ok) return json({ ok: false, error: "bad pin", left: gate.left });
  /* A coordinator's own PIN, never the default (w2.82.0, audit). */
  if (!hasOwnPin(own)) return json({ ok: false, error: "default pin" });
  const now  = Date.now();

  /* Filed through handleTrip so there is one writer for trip_events and one
     place where a run's rows are shaped. endedBy is what makes this row
     different from an ordinary end; the driver on it is still the man who
     drove. */
  const res = await handleTrip(env, {
    trip: open.trip, route: route, driver: open.driver, reg: open.reg,
    sunday: key, endedBy: row.name,
    events: [{ event: "end", stopId: "", at: now, by: row.name }]
  });
  const out = JSON.parse(await res.text());
  if (!out.ok) return json(out);

  return json({ ok: true, ended: now, by: row.name,
                driver: open.driver, route: route, trip: open.trip });
}

/* ==========================================================================
   THE OUTCOME COLUMN ON THE CHECKS TAB
   ==========================================================================
   The second way out of a stopped bus. Until v1.62.0 of the spreadsheet,
   editing that cell reached nothing: the only thing that ever told this
   server about a check was the check itself, so a coordinator could change
   the cell, watch nothing happen, and still have a bus in the yard.

   ONE EDIT ACTS ON ONE CHECK, the one its row holds, and only if that check
   is still the bus's current one. Tidying the outcome on this morning's
   first walkaround must not release a bus that a second walkaround stopped
   an hour later, or take the signature off it. An edit to a row that is no
   longer current is refused and said so, and the spreadsheet tells the
   person who made it.

     Authorised to run   records a signature naming that check
     anything else       sets the plain state, and takes any signature off,
                         because putting a row back to STOPPED is withdrawing
                         one
   The check keeps its own time throughout; only its state changes. */
/* When the last decision about this bus's current check was made. Kept
   apart from the signature itself, because withdrawing a signature deletes
   it and the time of the withdrawal still has to be known. */
const decisionKey = (day, reg) => "dec:" + day + ":" + String(reg || "").trim().toUpperCase();
async function lastDecision(env, day, reg) {
  try { return await cacheGet(env, decisionKey(day, reg)); } catch (e) { return null; }
}
async function noteDecision(env, day, reg, checkId, at) {
  try {
    const prev = await lastDecision(env, day, reg);
    if (prev && prev.checkId === String(checkId || "") && (Number(prev.at) || 0) >= at) return;
    await cachePut(env, decisionKey(day, reg), { checkId: String(checkId || ""), at: at }).run();
  } catch (e) {}
}

async function handleOutcome(env, body) {
  try { await ensureChecksIn(env); } catch (e) {}
  const edits = Array.isArray(body && body.edits) ? body.edits : [];
  const results = [];
  for (const e of edits) {
    const reg = String(e.reg || "").trim();
    const day = String(e.day || "").trim();
    const cid = String(e.checkId || "");
    const outcome = String(e.outcome || "").trim().toUpperCase();
    if (!reg || !day || !outcome) { results.push({ reg, applied: false, why: "empty" }); continue; }

    const cur = await env.DB.prepare(
      "SELECT * FROM checks_today WHERE day=? AND upper(trim(reg))=upper(trim(?))")
      .bind(day, reg).first();
    if (!cur) { results.push({ reg, applied: false, why: "no check" }); continue; }
    const curId = String(cur.check_id || "");
    if (cid && curId && cid !== curId) {
      results.push({ reg, applied: false, why: "not current" });
      continue;
    }

    const key = authKey(day, reg);
    /* THE LATEST DECISION ABOUT A CHECK STANDS, WHICHEVER ARRIVES FIRST.

       Every decision is dated with when it was MADE, a sheet edit by the
       moment the coordinator changed the cell and an app signature by the
       moment it was keyed, and the date of the last one applied is kept. An
       edit older than that is refused, Authorised or not. Without this, an
       edit held because this server did not answer, and sent again later,
       could undo a decision made after it: a signature coming back over a
       withdrawal, or the reverse. */
    const madeAt = Number(e.madeAt) || Date.now();
    const last = await lastDecision(env, day, reg);
    if (last && (!last.checkId || !(curId || cid) || last.checkId === (curId || cid)) &&
        (Number(last.at) || 0) > madeAt) {
      results.push({ reg, applied: false, why: "superseded" });
      continue;
    }
    if (outcome === "AUTHORISED TO RUN") {
      await cachePut(env, key, {
        reg: reg.toUpperCase(), day: day, by: String(e.by || ""),
        inspector: String(e.inspector || cur.driver || ""), at: madeAt,
        via: "sheet", checkId: curId || cid
      }).run();
      results.push({ reg, applied: true, what: "authorised" });
    } else {
      const state = outcome === "STOPPED" ? "stopped" : "ok";
      await env.DB.prepare("UPDATE checks_today SET state=? WHERE reg=? AND day=?")
        .bind(state, cur.reg, day).run();
      await env.DB.prepare("DELETE FROM settings WHERE k=?").bind(key).run();
      results.push({ reg, applied: true, what: state });
    }
    await noteDecision(env, day, reg, curId || cid, madeAt);
  }
  return json({ ok: true, results });
}

async function handleUnsubscribe(env, body) {
  await env.DB.prepare("DELETE FROM push_subs WHERE endpoint=?")
    .bind(String((body && body.endpoint) || "")).run();
  return json({ ok: true });
}

/* ---- proving the chain --------------------------------------------------

   The driver's End trip reminder waits for a run to be past its arrival time, which a weekday evening never
   is. Between them they left one question permanently unanswered: does the
   push service ACCEPT what this Worker signs. Everything up to that moment is
   exercised; the answer itself never was, and a malformed token looks exactly
   like a quiet Sunday.

   This asks for one push to one phone, the caller's own, and hands back the
   push service's own status code. 401 on a screen beats silence.

   It does NOT go through wake(). wake() skips a phone whose stored tag
   matches the one being sent, so a second test would report success and send
   nothing, and it writes that tag over the dedup state a real Sunday depends
   on. Neither is touched here. */
/* DID THE TEST WAKE THE PHONE? from w2.86.0. Asked by the page after "Sent",
   a few times, so it can say "This phone received it." or that it did not. */
async function handleTestSeen(env, body) {
  const endpoint = String((body && body.endpoint) || "").trim();
  if (!endpoint) return json({ ok: false, error: "no endpoint" });
  const k = "testwoke:" + endpoint;
  const w = await cacheGet(env, k);
  if (w && Date.now() - (Number(w.at) || 0) < 5 * 60000) {
    try { await env.DB.prepare("DELETE FROM settings WHERE k=?").bind(k).run(); } catch (e) {}
    return json({ ok: true, woke: true });
  }
  return json({ ok: true, woke: false });
}

async function handleTestPush(env, body) {
  const endpoint = String((body && body.endpoint) || "").trim();
  if (!endpoint || endpoint.indexOf("https://") !== 0) {
    return json({ ok: false, error: "no endpoint" });
  }

  const sub = await env.DB.prepare(
    "SELECT * FROM push_subs WHERE endpoint=?").bind(endpoint).first();
  if (!sub) return json({ ok: false, error: "this phone is not signed up for alerts" });

  const tkey = "test:" + endpoint;

  /* One at a time. Catches a double tap, and means the endpoint alone cannot
     be used to buzz somebody's pocket over and over. */
  const pending = await cacheGet(env, tkey);
  if (pending && Date.now() - (Number(pending.at) || 0) < 20000) {
    return json({ ok: false, error: "one is already on its way" });
  }

  /* What the woken phone will be told. Written before the push goes, because
     a fast push service can have the phone asking before this returns. */
  await cachePut(env, tkey, { at: Date.now() }).run();
  try { await env.DB.prepare("DELETE FROM settings WHERE k=?").bind("testwoke:" + endpoint).run(); } catch (e) {}

  const drop = () => env.DB.prepare("DELETE FROM settings WHERE k=?").bind(tkey).run();

  let status = 0, detail = "";
  try {
    const keys = await vapidKeys(env);
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Authorization": await vapidAuth(env, endpoint, keys),
        "TTL": "60",
        "Content-Length": "0",
        "Urgency": "high"
      }
    });
    status = res.status;
    if (!(res.ok || status === 201)) {
      try { detail = String(await res.text() || "").slice(0, 300); } catch (e) {}
    }
  } catch (e) {
    try { await drop(); } catch (e2) {}
    return json({ ok: false, error: String((e && e.message) || e) });
  }

  /* 404 and 410 are the push service saying this phone is gone for good, and
     the row goes exactly as it would on a Sunday. Saying so is the useful
     part: it names the reason a phone that looks subscribed will never be
     woken again, which is otherwise invisible from the app. */
  if (status === 404 || status === 410) {
    try { await env.DB.prepare("DELETE FROM push_subs WHERE id=?").bind(sub.id).run(); } catch (e) {}
    try { await drop(); } catch (e) {}
    /* gone is flagged separately from the message because the two pages act on
       it: only this case should put the "turn alerts on" offer back. A 500
       from Google on a bad minute must not, or a phone that is perfectly well
       subscribed gets told it is not. */
    return json({ ok: false, status, gone: true,
                  error: "the push service says this phone is gone." });
  }

  if (status >= 200 && status < 300) {
    try {
      await env.DB.prepare("UPDATE push_subs SET seen=?, fails=0 WHERE id=?")
        .bind(Date.now(), sub.id).run();
    } catch (e) {}
    return json({ ok: true, status });
  }

  try { await env.DB.prepare("UPDATE push_subs SET fails=fails+1 WHERE id=?").bind(sub.id).run(); } catch (e) {}
  try { await drop(); } catch (e) {}
  return json({ ok: false, status,
                error: detail || ("the push service answered " + status) });
}

/* ==========================================================================
   THE COORDINATOR'S APP
   ==========================================================================

   From w2.18.0 the coordinator does on his phone what he used to open the
   spreadsheet for: who drives or covers a Sunday, which bus goes where, a
   route or a whole Sunday called off and put back, a note on a Sunday, rota
   requests decided, a booking cancelled or made for somebody who rings, a
   defect closed with what was done, and a wrong time on the run record put
   right.

   Every one of them is taken here first, under his PIN, and answered at once.

   A FACT THIS SERVER OWNS is changed here, and reaches the tab by the
   ordinary drain: a booking, a stop time.

   A FACT THE SHEET OWNS is written down here as an action: the rota, a
   request, a defect. Every phone sees it at once, because it is laid over the
   copy the sheet last sent. The drain carries it to the sheet, which applies
   it through the same code a person editing that cell sets going (the status
   rules, the stamp, the emails to the drivers), and then sends a fresh copy
   naming the actions it now includes. From then on the copy speaks for
   itself and the overlay stops.

   THE PIN IS CHECKED ON EVERY CALL, reads included. The reads carry phone
   numbers and the reasons drivers give, which the public rota does not. Same
   three tries and five minute lockout as every other PIN here. */

/* How far back a run can be corrected from the app. Thirteen weeks stay on
   the Trip Events tab (archivePlan in Code.gs), so this is well inside it. */
const FIX_WINDOW_WEEKS = 5;
/* An action the sheet has not reported for this long stops being laid over
   the copy. It is still listed as waiting. */
const COORD_OVERLAY_DAYS = 3;
/* A report asked of the spreadsheet: the health check reads every tab. */
const SHEET_REPORT_MS = 25000;
/* "Fixed, not a defect" from w2.96.0 (Asim, 16 Nov 2026): both at once. */
const DEFECT_STATES = ["Open", "Booked in", "Parts on order", "Monitoring", "Fixed", "Not a defect", "Fixed, not a defect"];
const DEFECT_CLOSED = ["Fixed", "Not a defect", "Fixed, not a defect"];
const DEFECT_CRIT = ["YES", "NO"];
const DEFECT_KINDS = ["Defect", "Advisory"];

/* ---- when each renewal next falls due ----------------------------------
   From w2.30.0. A renewal recorded in the coordinator's app keeps the date it
   was actually done, and the next due date is worked out from it here. The
   same rules, word for word, are in Code.gs (for a row typed on the sheet)
   and coord/index.html (to show the date before Save); tests/suites run all
   three over thousands of dates and fail on any disagreement.

     service    twelve months from the day it was done. Due 30 September,
                done 14 October: next due 14 October next year.
     MOT        tested within a month (less a day) before it ran out: it keeps
                its date, a year on. Tested earlier than that, or after it ran
                out: a year from the test, less a day, which is the date a
                certificate carries.
     insurance  renewed in the two months up to its expiry: the policy's
                anniversary, a year on. After it lapsed, or more than two
                months early (a new policy, not a renewal): a year from the
                renewal, less a day, as a policy starting 5 March runs to 4
                March (from w2.38.0; it was the 5th, a day past the cover,
                which matters now an expired policy stops the bus). The
                anniversary is never carried further than that, so a date is
                never shown later than the cover runs.
     permit     the same as insurance.

   A date typed from the certificate or the policy always wins, and is said
   to have. Every answer carries its reason, which goes on the log. */
const RENEWALS = {
  mot:       { label: "MOT",            column: "MOT due" },
  service:   { label: "Service",        column: "Service due" },
  insurance: { label: "Insurance",      column: "Insurance due" },
  permit:    { label: "Parking permit", column: "Permit due" }
};

function rnParts(k) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(k || ""));
  return m ? { y: +m[1], m: +m[2], d: +m[3] } : null;
}
function rnKey(y, m, d) {
  const t = new Date(Date.UTC(y, m - 1, d));
  const p2 = (n) => (n < 10 ? "0" : "") + n;
  return t.getUTCFullYear() + "-" + p2(t.getUTCMonth() + 1) + "-" + p2(t.getUTCDate());
}
/* A calendar month later or earlier, kept inside the month it lands in: 31
   March less a month is 28 February (29th in a leap year), and 29 February
   plus a year is 28 February. */
function rnAddMonths(k, n) {
  const p = rnParts(k);
  if (!p) return "";
  const idx = p.y * 12 + (p.m - 1) + n;
  const y = Math.floor(idx / 12), m = idx - y * 12 + 1;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return rnKey(y, m, Math.min(p.d, last));
}
function rnAddDays(k, n) {
  const p = rnParts(k);
  return p ? rnKey(p.y, p.m, p.d + n) : "";
}
/* The day before the same date next year, which is how long an MOT
   certificate runs. A test on 29 February runs to 28 February: the same date
   next year does not exist, so it rolls to 1 March, and the day before is the
   28th. Not the same as a year less a day by rnAddMonths, which clamps first
   and would say the 27th. */
function rnYearLessDay(k) {
  const p = rnParts(k);
  return p ? rnAddDays(rnKey(p.y + 1, p.m, p.d), -1) : "";
}
/* Days from a to b: positive when b is later. */
function rnDays(a, b) {
  const x = rnParts(a), y = rnParts(b);
  if (!x || !y) return null;
  return Math.round((Date.UTC(y.y, y.m - 1, y.d) - Date.UTC(x.y, x.m - 1, x.d)) / 86400000);
}

/* Whether a service done on done may be lined up with an MOT due on mot. */
function lineUpOk(done, mot) {
  return !!(rnParts(done) && rnParts(mot) && mot > rnAddMonths(done, 6) && mot <= rnAddMonths(done, 13));
}

/* { next, how } for one renewal. item is a RENEWALS key; done the day it was
   done; was the due date it had; given a date typed from the paperwork. An
   item that is not a renewal, or a done date that is not a date, gives
   { next: "", how: "" }. */
function rnNextDue(item, done, was, given) {
  if (!RENEWALS[item] || !rnParts(done)) return { next: "", how: "" };
  if (rnParts(given)) {
    return { next: given, how: item === "mot" ? "the date on the certificate" : "the date given" };
  }
  const prior = rnParts(was) ? was : "";
  if (item === "service") return { next: rnAddMonths(done, 12), how: "twelve months from the day it was done" };
  if (item === "mot") {
    if (prior && done <= prior && done >= rnAddDays(rnAddMonths(prior, -1), 1)) {
      return { next: rnAddMonths(prior, 12), how: "kept its date: tested within a month of running out" };
    }
    const next = rnYearLessDay(done);
    if (!prior) return { next: next, how: "a year from the test, less a day" };
    return { next: next, how: done > prior ? "a year from the test, less a day: tested after it ran out"
                                           : "a year from the test, less a day: tested more than a month early" };
  }
  /* insurance and permit */
  if (prior && done <= prior && done >= rnAddMonths(prior, -2)) {
    return { next: rnAddMonths(prior, 12), how: "a year on from the old expiry" };
  }
  return { next: rnYearLessDay(done), how: !prior ? "a year from the " + RENEWALS[item].label.toLowerCase() + " date, less a day"
                                          : done > prior ? "a year from the " + RENEWALS[item].label.toLowerCase() + " date, less a day: it had lapsed"
                                          : "a year from the " + RENEWALS[item].label.toLowerCase() + " date, less a day: more than two months before the old one ran out" };
}

/* ---- the vehicle log, on the live server --------------------------------
   From w2.30.0. The coordinator's app records an MOT, a service, a renewal, a
   repair or a booking; this checks it, works out the next due date, and files
   it as a coordinator action (vlog), a correction (vfix) or a job done (job)
   for the sheet to write onto the Vehicle Log, the Buses tab and History.
   Until the sheet names it as applied, getBuses and coordVehiclesView lay it
   over the sheet's copy, so every phone has the new date at once. */
/* "Bus used" from w2.110.0 (Asim, 25 Nov 2026): a weekday trip, the mileage
   and fuel as the bus was left, who drove, and the mileage when it was taken
   if noted. From the Driver App (busused) or the Coordinator App's Record. */
const VLOG_WHAT = ["Bus used", "MOT", "Service", "Insurance", "Parking permit", "Repair", "Tyres", "Fuel", "Other"];
/* From w2.90.0: a Fuel entry carries what the tank read after, as the driver app words it.
   Sixteenths from w2.93.0; the eighths are among them. */
const FUEL_WORDS = ["1/16 tank", "1/8 tank", "3/16 tank", "1/4 tank", "5/16 tank", "3/8 tank", "7/16 tank", "1/2 tank",
                    "9/16 tank", "5/8 tank", "11/16 tank", "3/4 tank", "13/16 tank", "7/8 tank", "15/16 tank", "Full"];
const VLOG_ITEM = { "MOT": "mot", "Service": "service", "Insurance": "insurance", "Parking permit": "permit" };

function rnUk(k) {
  const p = rnParts(k);
  return p ? (p.d < 10 ? "0" : "") + p.d + "/" + (p.m < 10 ? "0" : "") + p.m + "/" + p.y : "";
}
function vlogText(v, n) { return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n); }
/* A number as a person types it: 45,180 miles, £54.85. */
function vlogNum(v, max, whole) {
  if (v === "" || v == null) return null;
  const t = String(v).replace(/[£,\s]/g, "");
  if (!t) return null;
  const n = Number(t);
  if (!isFinite(n) || n < 0 || n > max) return undefined;
  return whole ? Math.round(n) : Math.round(n * 100) / 100;
}
/* A RENEWAL BOOKED AHEAD, from w2.58.0 (Asim, 11 Oct 2026: a service
   booked in still read only "Overdue" on the driver's Before you start).
   Each bus's renewals with a standing Booked entry in the Vehicle Log for
   today or later, as { item: day }, the soonest booking for each. A day gone
   by drops off: the entry then waits to be recorded as done. */
async function busBookings(env) {
  const today = londonKey(new Date());
  const { log } = await coordVehiclesView(env);
  const out = {};
  for (const reg of Object.keys(log)) {
    for (const x of log[reg] || []) {
      const item = VLOG_ITEM[x.what];
      if (!item || x.correctedBy || x.status !== "Booked" || !x.bookedFor || x.bookedFor < today) continue;
      const k = String(reg).trim().toUpperCase();
      const b = out[k] = out[k] || {};
      if (!b[item] || x.bookedFor < b[item]) b[item] = x.bookedFor;
    }
  }
  return out;
}
function withBookings(list, booked) {
  return list.map((b) => Object.assign(b, { booked: booked[String(b.reg || "").trim().toUpperCase()] || {} }));
}
function vlogDay(v) { const k = String(v || ""); return rnParts(k) && rnKey(+k.slice(0, 4), +k.slice(5, 7), +k.slice(8, 10)) === k ? k : ""; }

/* The sheet's Vehicle Log and jobs to arrange, with what has been recorded
   here and not yet written there laid over them. */
async function coordVehiclesView(env) {
  const shelf = await cacheGet(env, "coord_shelf");
  const v = (shelf && shelf.vehicles) || {};
  const log = {};
  for (const reg of Object.keys(v.log || {})) log[reg] = (v.log[reg] || []).map((x) => Object.assign({}, x));
  const jobs = JSON.parse(JSON.stringify(v.jobs || {}));
  const entry = (b, a, status) => ({
    id: b.logId, what: b.what, status: status, done: b.done || "", bookedFor: b.bookedFor || "",
    was: b.was || "", early: b.early == null ? null : b.early, next: b.next || "", how: b.how || "",
    given: b.given || "", miles: b.miles == null ? null : b.miles, garage: b.garage || "",
    cost: b.cost == null ? null : b.cost, defects: (b.defectNames || []).join("; "),
    notes: b.notes || b.why || "", corrects: b.corrects || "", by: a.by, source: b.source || "Coordinator's app",
    recorded: a.made, correctedBy: "", waiting: true, fuel: b.fuel || "",
    boughtBy: b.boughtBy || "", paidBy: b.paidBy || "", litres: b.litres == null ? null : b.litres,
    drove: b.drove || "", taken: b.taken == null ? null : b.taken });
  for (const a of await coordPending(env, ["vlog", "vfix", "job"])) {
    const b = a.body || {};
    if (a.kind === "job") {
      const j = jobs[b.reg];
      if (j && jobCheckId(j, b.job) === b.checkId) {
        /* Set aside and Bring back (w2.104.0) move the job on or off the
           aside list; Done takes it off both. */
        const aside = (j.aside || []).filter((x) => x !== b.job);
        if (b.how === "aside") aside.push(b.job);
        if (b.how !== "aside" && b.how !== "back") j.jobs = (j.jobs || []).filter((x) => x !== b.job);
        j.aside = aside;
        if (!j.jobs.length) delete jobs[b.reg];
      }
      continue;
    }
    const list = log[b.reg] = log[b.reg] || [];
    if (list.some((x) => x.id === b.logId)) continue;
    if (a.kind === "vfix") {
      for (const r of Object.keys(log)) for (const x of log[r]) if (x.id === b.corrects) x.correctedBy = b.logId;
      list.push(entry(b, a, b.withdraw ? "Withdrawn" : "Correction"));
    } else {
      list.push(entry(b, a, b.status));
    }
  }
  for (const reg of Object.keys(log)) {
    log[reg].sort((p, q) => {
      const a = p.done || p.bookedFor || "", b = q.done || q.bookedFor || "";
      return a < b ? 1 : a > b ? -1 : (Number(q.recorded) || 0) - (Number(p.recorded) || 0);
    });
  }
  return { log, jobs };
}

/* The sheet's Vehicle Log and jobs to arrange, from v1.92.0's sync, kept to
   their shape: registrations to lists of plain rows, forty a bus, and each
   bus's jobs as words. Anything else, or an older sheet that sends none, is
   an empty log. */
function vehiclesShelfOf(v) {
  const out = { log: {}, jobs: {} };
  if (!v || typeof v !== "object") return out;
  const regs = (o) => (o && typeof o === "object" && !Array.isArray(o)) ? Object.keys(o).slice(0, 50) : [];
  for (const reg of regs(v.log)) {
    const list = Array.isArray(v.log[reg]) ? v.log[reg] : [];
    const rows = list.filter((x) => x && typeof x === "object" && !Array.isArray(x)).slice(0, 40);
    if (rows.length) out.log[String(reg).toUpperCase()] = rows;
  }
  for (const reg of regs(v.jobs)) {
    const j = v.jobs[reg];
    if (!j || typeof j !== "object" || !Array.isArray(j.jobs)) continue;
    const jobs = j.jobs.map((x) => vlogText(x, 80)).filter(Boolean).slice(0, 20);
    /* Set aside (sheet v1.148.0): jobs still open but off the first screen. */
    const aside = (Array.isArray(j.aside) ? j.aside : []).map((x) => vlogText(x, 80)).filter((x) => jobs.indexOf(x) !== -1);
    /* Each job's own newest report (sheet v1.151.0): a job stays open from
       it until Done, so jobs on one bus can come from different walkarounds. */
    const from = {};
    const src = (j.from && typeof j.from === "object" && !Array.isArray(j.from)) ? j.from : {};
    for (const x of jobs) {
      const f = src[x];
      if (f && typeof f === "object") from[x] = { checkId: vlogText(f.checkId, 80), date: vlogDay(f.date), driver: vlogText(f.driver, 60) };
    }
    if (jobs.length) out.jobs[String(reg).toUpperCase()] = { checkId: vlogText(j.checkId, 80), date: vlogDay(j.date),
                                                             driver: vlogText(j.driver, 60), jobs, aside, from };
  }
  return out;
}

/* The latest standing done row for one renewal, in a view. */
function vlogLatestIn(list, item) {
  let best = null;
  for (const x of list || []) {
    if (x.correctedBy || x.status === "Withdrawn" || VLOG_ITEM[x.what] !== item || !x.done) continue;
    if (["Done", "Estimated", "Correction"].indexOf(x.status) === -1) continue;
    if (!best || x.done > best.done || (x.done === best.done && (Number(x.recorded) || 0) >= (Number(best.recorded) || 0))) best = x;
  }
  return best;
}

async function actVlog(env, me, act, id) {
  const reg = String(act.reg || "").trim().toUpperCase();
  const bus = (await getBuses(env)).find((b) => String(b.reg).toUpperCase() === reg);
  if (!bus) return { ok: false, error: "That bus is not on the Buses tab." };
  const what = String(act.what || "");
  if (VLOG_WHAT.indexOf(what) === -1) return { ok: false, error: "Choose what was done." };
  if (what === "Bus used") return await actBusUsed(env, me, act, id, reg);
  const booking = act.status === "Booked";
  const today = londonKey(new Date());
  const done = booking ? "" : (vlogDay(act.done) || today);
  if (done && done > today) return { ok: false, error: "That day has not come yet. To record a date ahead, choose Booked." };
  if (done && done < "2000-01-01") return { ok: false, error: "That date is too long ago." };
  const bookedFor = booking ? vlogDay(act.bookedFor) : "";
  if (booking && !bookedFor) return { ok: false, error: "Say the day it is booked for." };
  if (booking && bookedFor < today) return { ok: false, error: "A booking is for a day ahead. For a day gone, record it as done." };
  const item = VLOG_ITEM[what] || "";
  const was = item && !booking ? ((bus.dates || {})[item] || "") : "";
  const given = item && !booking ? vlogDay(act.given) : "";
  let nd = item && !booking ? rnNextDue(item, done, was, given) : { next: "", how: "" };
  /* A service done on the same visit as the MOT may be lined up with it. The
     MOT's date is the one the bus has now, so record the MOT first. Only an
     MOT six to thirteen months off: lined up with one due in three weeks,
     the service would be due in three weeks too. */
  if (item === "service" && !booking && act.withMot && !given && lineUpOk(done, (bus.dates || {}).mot)) {
    nd = { next: bus.dates.mot, how: "lined up with the MOT" };
  }
  const miles = vlogNum(act.miles, 2000000, true), cost = vlogNum(act.cost, 1000000, false);
  if (miles === undefined) return { ok: false, error: "The mileage is not a number of miles." };
  if (cost === undefined) return { ok: false, error: "The cost is not an amount in pounds." };
  const fuel = what === "Fuel" && !booking ? String(act.fuel || "") : "";
  if (what === "Fuel" && !booking && FUEL_WORDS.indexOf(fuel) === -1) return { ok: false, error: "Slide to the fuel level." };
  const defects = [], defectNames = [];
  if (!booking && Array.isArray(act.defects) && act.defects.length) {
    const open = await coordDefectsView(env);
    /* From w2.31.0 one tick is every report of a fault, so more keys come
       than faults; the name is said once. */
    for (const k of [...new Set(act.defects)].slice(0, 50)) {
      const d = open.find((x) => x.key === k && String(x.reg || "").toUpperCase() === reg);
      if (!d) return { ok: false, error: "One of those defects is not open on this bus any more." };
      defects.push(d.key);
      if (defectNames.indexOf(d.item) === -1) defectNames.push(d.item);
    }
  }
  /* From w2.38.0 an older job recorded late (last year's MOT, say) goes on
     the log without moving the bus's date, which a later entry has set. The
     sheet decides the same way (vlogIsLatest). */
  let moves = !!(item && !booking && nd.next);
  if (moves) {
    const latest = vlogLatestIn((await coordVehiclesView(env)).log[reg], item);
    if (latest && latest.done > done) moves = false;
  }
  const body = {
    logId: "L-" + id, reg: reg, what: what, status: booking ? "Booked" : "Done", moves: moves,
    done: done, bookedFor: bookedFor, was: was, early: was && done ? rnDays(was, done) : null,
    next: nd.next, how: nd.how, given: given, miles: miles, garage: vlogText(act.garage, 80), cost: cost,
    defects: defects, defectNames: defectNames, notes: vlogText(act.notes, 500), fuel: fuel,
    boughtBy: fuel ? vlogText(act.boughtBy, 60) : "", paidBy: fuel && (act.paidBy === "Church" || act.paidBy === "Gift") ? act.paidBy : "",
    litres: fuel && typeof act.litres === "number" && act.litres >= 0 && act.litres < 1000 ? act.litres : null
  };
  const words = reg + ": " + what + (booking ? " booked for " + rnUk(bookedFor) : (fuel ? " bought " : " done ") + rnUk(done)) + (fuel ? ", " + fuel : "") +
                (nd.next ? ". Next due " + rnUk(nd.next) + (moves ? "" : ", but a later entry stands, so the bus keeps its date") : "") +
                (defectNames.length ? ". Put right: " + defectNames.join(", ") : "") + ".";
  return { ok: true, sunday: "", body: body, words: words };
}

/* BUS USED, from w2.110.0 (Asim, 25 Nov 2026, after driving a bus on a
   Tuesday with nowhere to put it). A weekday trip on the Vehicle Log: the
   day, who drove, the mileage as the bus was left and the fuel showing, and
   the mileage when it was taken if noted. The next
   walkaround of the bus is measured from it (parkedLatest). A Sunday
   walkaround with no parked reading yet takes the mileage when taken as its
   parked reading, marked as from Bus used, so the Sunday's own miles are
   not lost in the week's. source: "Driver App" when keyed there.
   Told from w2.126.0 (Asim, 11 Dec 2026: "otherwise it's a silent
   exercise"): every coordinator but whoever saved it, Coordinator App, else
   Driver App, else email, titled "Bus used" (changeTell, r.busUsed). */
function busUsedWords(reg, b) {
  return reg + ": used " + rnUk(b.done) + " by " + b.drove + (b.taken ? ", taken at " + milesSaid(b.taken) + " miles" : "") +
         (b.miles ? ", left at " + milesSaid(b.miles) + " miles" : "") + (b.fuel ? ", fuel " + b.fuel : ", fuel not noted") + ".";
}
async function actBusUsed(env, me, act, id, reg) {
  const today = londonKey(new Date());
  const done = vlogDay(act.done) || today;
  if (done > today) return { ok: false, error: "That day has not come yet." };
  if (rnDays(done, today) > 14) return { ok: false, error: "That day is more than two weeks ago." };
  const drove = vlogText(act.drove, 60);
  if (!drove) return { ok: false, error: "Say who drove." };
  const miles = vlogNum(act.miles, 2000000, true), taken = vlogNum(act.taken, 2000000, true);
  /* One reading is enough, from w2.111.0 (Asim, 25 Nov 2026: he noted the
     mileage when he took the bus and forgot it on return, and would not
     guess). Either box, or both. */
  if (miles === undefined) return { ok: false, error: "The mileage when left is not a number of miles." };
  if (taken === undefined) return { ok: false, error: "The mileage when taken is not a number of miles." };
  if (!miles && !taken) return { ok: false, error: "Mileage when taken or when left needed." };
  if (miles && taken && taken > miles) return { ok: false, error: "Mileage when left is lower than mileage when taken." };
  if (miles && taken && miles - taken > PARKED_MAX_MILES)
    return { ok: false, error: milesSaid(miles - taken) + " miles between taken and left." };
  /* Fuel not noted, from w2.111.0: kept blank, and the last reading stands. */
  const fuel = String(act.fuel || "");
  if (fuel && FUEL_WORDS.indexOf(fuel) === -1) return { ok: false, error: "Slide to the fuel showing." };
  if (!fuel && !act.fuelNotNoted) return { ok: false, error: "Slide to the fuel showing, or tap Fuel not noted." };
  const source = act.source === "Driver App" ? "Driver App" : "";
  const body = {
    logId: "L-" + id, reg: reg, what: "Bus used", status: "Done", moves: false,
    done: done, bookedFor: "", was: "", early: null, next: "", how: "", given: "", miles: miles || null, garage: "",
    cost: null, defects: [], defectNames: [], notes: vlogText(act.notes, 500), fuel: fuel,
    boughtBy: "", paidBy: "", litres: null, drove: drove, taken: taken || null, source: source
  };
  const stmts = [];
  /* The Sunday's parked reading, if still to come, from the mileage taken. */
  if (taken) {
    try {
      const open = (await parkedOpen(env, Date.now(), true)).filter((o) => o.reg === reg && !o.parked)[0];
      if (open && open.day <= done && (!open.miles || (taken >= open.miles && taken - open.miles <= PARKED_MAX_MILES))) {
        const now = Date.now();
        stmts.push(env.DB.prepare(
          "INSERT OR IGNORE INTO parked (check_id, reg, miles, fuel, driver, made, got, confirmed, synced, src) VALUES (?,?,?,'',?,?,?,0,0,'used')")
          .bind(open.checkId, reg, taken, drove, now, now));
      }
    } catch (e) {}
  }
  const words = busUsedWords(reg, body);
  return { ok: true, sunday: "", body: body, words: words, stmts: stmts, busUsed: "Bus used" };
}

/* A correction or a withdrawal of one entry. The next due date is worked out
   again from the corrected facts and the date the bus had before the entry,
   and the dates the bus will have once it is written go with it (targets),
   so getBuses can show them before the sheet has. */
async function actVfix(env, me, act, id) {
  const view = await coordVehiclesView(env);
  let orig = null, origReg = "";
  for (const r of Object.keys(view.log)) for (const x of view.log[r]) if (x.id && x.id === act.corrects) { orig = x; origReg = r; }
  if (!orig) return { ok: false, error: "That entry is not on the Vehicle Log." };
  if (orig.correctedBy) return { ok: false, error: "That entry has already been corrected." };
  if (orig.status === "Withdrawn") return { ok: false, error: "That entry was withdrawn." };
  const withdraw = !!act.withdraw;
  const why = vlogText(act.why, 300);
  const today = londonKey(new Date());
  let body;
  if (withdraw) {
    body = { logId: "C-" + id, corrects: orig.id, reg: origReg, what: orig.what, withdraw: true, why: why };
  } else {
    const what = VLOG_WHAT.indexOf(String(act.what || "")) !== -1 ? String(act.what) : orig.what;
    const booking = orig.status === "Booked";
    const done = booking ? "" : (vlogDay(act.done) || orig.done);
    if (done && done > today) return { ok: false, error: "That day has not come yet." };
    const bookedFor = booking ? (vlogDay(act.bookedFor) || orig.bookedFor) : "";
    const item = VLOG_ITEM[what] || "";
    const was = orig.was || "";
    const given = item && !booking ? vlogDay(act.given) : "";
    const nd = item && !booking ? rnNextDue(item, done, was, given) : { next: "", how: "" };
    const miles = act.miles === undefined ? (orig.miles == null ? null : orig.miles) : vlogNum(act.miles, 2000000, true);
    const cost = act.cost === undefined ? (orig.cost == null ? null : orig.cost) : vlogNum(act.cost, 1000000, false);
    if (miles === undefined) return { ok: false, error: "The mileage is not a number of miles." };
    if (cost === undefined) return { ok: false, error: "The cost is not an amount in pounds." };
    body = { logId: "C-" + id, corrects: orig.id, reg: origReg, what: what, withdraw: false, why: why,
             status: booking ? "Booked" : "Done", done: done, bookedFor: bookedFor, was: was,
             early: was && done ? rnDays(was, done) : null, next: nd.next, how: nd.how, given: given,
             miles: miles, cost: cost,
             garage: act.garage === undefined ? orig.garage : vlogText(act.garage, 80),
             notes: act.notes === undefined ? orig.notes : vlogText(act.notes, 500),
             fuel: (what === "Fuel" || what === "Bus used") && !booking ? (FUEL_WORDS.indexOf(String(act.fuel || "")) !== -1 ? String(act.fuel) :
                   what === "Bus used" && act.fuelNotNoted ? "" : (orig.fuel || "")) : "",
             /* Who bought fuel, Church or Gift, and the litres, put right too from w2.113.0. */
             boughtBy: what === "Fuel" && !booking ? (act.boughtBy === undefined ? (orig.boughtBy || "") : vlogText(act.boughtBy, 60)) : "",
             paidBy: what === "Fuel" && !booking ? (act.paidBy === "Church" || act.paidBy === "Gift" ? act.paidBy : (orig.paidBy || "")) : "",
             litres: what === "Fuel" && !booking ? (act.litres === undefined ? (orig.litres == null ? null : orig.litres) : vlogNum(act.litres, 10000, false)) : null,
             drove: what === "Bus used" ? (act.drove === undefined ? (orig.drove || "") : vlogText(act.drove, 60)) : "",
             taken: what === "Bus used" ? (act.taken === undefined ? (orig.taken == null ? null : orig.taken) : vlogNum(act.taken, 2000000, true)) : null };
    if (body.taken === undefined) return { ok: false, error: "The mileage when taken is not a number of miles." };
    if (body.litres === undefined) return { ok: false, error: "The litres are not a number." };
    /* A Bus used put right keeps its own rules, from w2.112.0 (Asim, 25 Nov
       2026): a blank mileage when left stays blank, and one reading is enough. */
    if (what === "Bus used") {
      if (!body.drove) return { ok: false, error: "Say who drove." };
      if (!body.miles && !body.taken) return { ok: false, error: "Mileage when taken or when left needed." };
      if (body.miles && body.taken && body.taken > body.miles) return { ok: false, error: "Mileage when left is lower than mileage when taken." };
      if (body.miles && body.taken && body.miles - body.taken > PARKED_MAX_MILES)
        return { ok: false, error: milesSaid(body.miles - body.taken) + " miles between taken and left." };
      body.cost = null; body.garage = "";
    }
  }
  /* The bus's dates once this is written: the latest standing entry for each
     renewal it touches, or the date it had before the entry if none is left. */
  const list = (view.log[origReg] || []).map((x) => Object.assign({}, x));
  for (const x of list) if (x.id === orig.id) x.correctedBy = body.logId;
  if (!withdraw) list.push({ id: body.logId, what: body.what, status: "Correction", done: body.done,
                             next: body.next, recorded: Date.now() });
  const targets = [];
  for (const item of [VLOG_ITEM[orig.what], VLOG_ITEM[body.what]].filter((x, i, a) => x && a.indexOf(x) === i)) {
    const latest = vlogLatestIn(list, item);
    const next = latest ? latest.next : (VLOG_ITEM[orig.what] === item ? orig.was : "");
    if (rnParts(next)) targets.push({ reg: origReg, item: item, next: next });
  }
  body.targets = targets;
  const words = origReg + ": " + orig.what + (withdraw ? " entry withdrawn" : " entry corrected") +
                (!withdraw && body.next ? ". Next due " + rnUk(body.next) : "") + (why ? ". " + why : "") + ".";
  /* Bus used put right or withdrawn is told too, from w2.126.0 (Asim, 11 Dec
     2026), with the figures as they now stand. Other entries stay quiet. */
  if (orig.what === "Bus used") {
    const told = withdraw ? origReg + ": used " + rnUk(orig.done) + (orig.drove ? " by " + orig.drove : "") + (why ? ". " + why : "") + (/[.!?]$/.test(why) ? "" : ".")
                          : busUsedWords(origReg, body) + (why ? " " + why + (/[.!?]$/.test(why) ? "" : ".") : "");
    return { ok: true, sunday: "", body: body, words: words, busUsed: withdraw ? "Bus used withdrawn" : "Bus used corrected", told: told };
  }
  return { ok: true, sunday: "", body: body, words: words, quiet: true };
}

/* The one-off jobs of w2.112.0, w2.124.0 and w2.131.0 (a Bus used entry put
   right, the rota from 13 Dec, every stop 5 minutes earlier) were done and
   came out in w2.150.0 (audit 20 Dec 2026). */

async function actJob(env, me, act) {
  const reg = String(act.reg || "").trim().toUpperCase();
  const view = await coordVehiclesView(env);
  const j = view.jobs[reg];
  const job = String(act.job || "");
  if (!j || (j.jobs || []).indexOf(job) === -1 || jobCheckId(j, job) !== String(act.checkId || "")) {
    return { ok: false, error: "That job is not waiting any more." };
  }
  /* Set aside, from w2.104.0 (Asim, 22 Nov 2026): a wash or a clean off the
     first screen and out of the Wednesday and Friday reminder, still open,
     until Bring back or Done. Fuel and tyres cannot be set aside. */
  const how = act.how === "aside" || act.how === "back" ? act.how : "done";
  const aside = (j.aside || []).indexOf(job) !== -1;
  if (how !== "done" && JOBS_ASIDE.indexOf(job) === -1) return { ok: false, error: job + " cannot be set aside." };
  if (how === "aside" && aside) return { ok: false, error: "Already set aside." };
  if (how === "back" && !aside) return { ok: false, error: "Not set aside." };
  const body = { reg: reg, job: job, checkId: jobCheckId(j, job), note: vlogText(act.note, 200) };
  if (how !== "done") body.how = how;
  return { ok: true, sunday: "", body: body,
           words: reg + ": " + job + (how === "aside" ? ", set aside." : how === "back" ? ", brought back." : ", done.") };
}
const JOBS_ASIDE = ["Needs a wash", "Inside needs a clean"];
/* The walkaround a job's newest report came from (sheet v1.151.0), else the
   bus's, from an older sheet. */
function jobCheckId(j, job) { return String((j && j.from && j.from[job] && j.from[job].checkId) || (j && j.checkId) || ""); }

/* ---- an expired MOT or insurance stops the bus, from w2.36.0 ------------

   Insurance past its date stops the bus, with no way round it: it is free
   again once the renewal is recorded with Record something. An MOT past its
   date stops it the same way, except that a coordinator may authorise one
   MOT run, to a test booked on the Vehicle Log for that bus that day. The run
   carries nobody, is valid for one trip, and the bus is stopped again once it
   ends, until the new MOT date is recorded. A service or permit past its date
   is a warning only. A date is good to the end of the day it names, as the
   driver app has always said ("Due today", then "Expired 1 day ago"). The
   same rule is in index.html (papersOf) and coord/index.html (papersOf). */
const PAPERS_STOP = ["insurance", "mot"];
function papersStop(dates, today) {
  const d = dates || {};
  for (const item of PAPERS_STOP) {
    const k = d[item];
    if (rnParts(k) && rnParts(today) && k < today) return { item: item, date: k, label: RENEWALS[item].label };
  }
  return null;
}

const motRunKey = (day, reg) => "motrun:" + day + ":" + String(reg || "").trim().toUpperCase();

async function motRunsToday(env, day) {
  const { results } = await env.DB.prepare(
    "SELECT k, v FROM settings WHERE k LIKE ?").bind("motrun:" + day + ":%").all();
  const out = {};
  for (const r of results || []) {
    let v = null;
    try { v = JSON.parse(r.v); } catch (e) { continue; }
    if (v && v.reg) out[String(v.reg).toUpperCase()] = v;
  }
  return out;
}

/* Every bus in use that is stopped by its papers today, with its MOT run if
   one is authorised. Keyed by registration. */
async function papersToday(env) {
  const day = londonKey(new Date());
  const buses = await getBuses(env);
  let runs = {};
  try { runs = await motRunsToday(env, day); } catch (e) {}
  const out = {};
  for (const b of buses) {
    if (!b || !b.active) continue;
    const s = papersStop(b.dates, day);
    if (!s) continue;
    const reg = String(b.reg).toUpperCase();
    out[reg] = Object.assign(s, { motRun: s.item === "mot" ? (runs[reg] || null) : null });
  }
  return out;
}

/* The standing MOT booking for a bus on a day, off its Vehicle Log. */
function motBookingOn(list, day) {
  for (const x of list || []) {
    if (x.correctedBy || x.status !== "Booked" || x.what !== "MOT") continue;
    if (x.bookedFor === day) return x;
  }
  return null;
}

async function actMotrun(env, me, act) {
  const reg = String(act.reg || "").trim().toUpperCase();
  const today = londonKey(new Date());
  const bus = (await getBuses(env)).find((b) => String(b.reg).toUpperCase() === reg);
  if (!bus) return { ok: false, error: "That bus is not on the Buses tab." };
  const s = papersStop(bus.dates, today);
  if (s && s.item === "insurance") return { ok: false, error: "The insurance has expired." };
  if (!s) return { ok: false, error: "The MOT on this bus has not expired." };
  const view = await coordVehiclesView(env);
  const bk = motBookingOn(view.log[reg], today);
  if (!bk) return { ok: false, error: "No MOT is booked for this bus today." };
  const time = String(act.time || "").trim();
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(time)) return { ok: false, error: "Give the test time as hours and minutes." };
  const k = motRunKey(today, reg);
  const had = await cacheGet(env, k);
  if (had) return { ok: false, error: had.ended ? "This bus has had its MOT run today." : "An MOT run is already authorised for this bus today." };
  const garage = vlogText(bk.garage, 80);
  const rec = { reg: reg, day: today, by: me.name, at: Date.now(), logId: bk.id || "", garage: garage,
                time: time, started: 0, ended: 0, driver: "" };
  return { ok: true, sunday: "", stmts: [cachePut(env, k, rec)],
           body: { reg: reg, day: today, logId: rec.logId, garage: garage, time: time },
           words: reg + ": MOT run authorised" + (garage ? " to " + garage : "") + " at " + time + "." };
}

/* The driver starting and ending the MOT run. Token checked; the app asks
   for his PIN first, as it does before any run. */
async function handleMotrun(env, body) {
  const m = (body && body.motrun) || {};
  const reg = String(m.reg || "").trim().toUpperCase();
  const step = String(m.step || "");
  const who = String(m.who || "").trim().slice(0, 60);
  if (!reg) return json({ ok: false, error: "no reg" });
  const k = motRunKey(londonKey(new Date()), reg);
  const rec = await cacheGet(env, k);
  if (!rec) return json({ ok: false, error: "no mot run" });
  if (step === "start") {
    if (rec.ended) return json({ ok: false, error: "used" });
    if (rec.started && rec.driver && who && !sameName(rec.driver, who)) {
      return json({ ok: false, error: "started", driver: rec.driver });
    }
    if (!rec.started) { rec.started = Date.now(); rec.driver = who; }
  } else if (step === "end") {
    if (!rec.started) return json({ ok: false, error: "not started" });
    if (!rec.ended) { rec.ended = Date.now(); rec.endedBy = who; }
  } else {
    return json({ ok: false, error: "step" });
  }
  await cachePut(env, k, rec).run();
  return json({ ok: true, motRun: rec });
}
/* ---- the Drivers tab from the coordinator's app, from w2.34.0 ----------

   A change to a driver, or a new one. The drivers table is changed at once,
   so the rota's name lists and the sign-in screens have it now; the sheet
   files it on the Drivers tab at its next drain, and laid back over each push
   until then. The PIN is not set here: a reset is its own change (kind
   "pin"), and only the driver sets his own. */
const DRIVER_ROUTES = ["North", "South"];
const DRIVER_NAME = /^[A-Za-z][A-Za-z .'-]{1,39}$/;
const DRIVER_EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const DRIVER_PHONE = /^\+?[0-9 ()-]{7,20}$/;

async function coordDriversView(env) {
  const shelf = await cacheGet(env, "coord_shelf");
  let list;
  if (shelf && Array.isArray(shelf.drivers)) {
    list = shelf.drivers.map((d) => ({ name: String(d.name || ""), role: String(d.role || ""), active: d.active !== false,
      email: String(d.email || ""), phone: String(d.phone || ""), hasPin: !!d.hasPin }));
  } else {
    const q = await env.DB.prepare("SELECT name, role, active, pin_hash FROM drivers").all();
    list = (q.results || []).map((x) => ({ name: x.name, role: x.role || "", active: Number(x.active) !== 0,
      email: "", phone: "", hasPin: !!x.pin_hash, noContact: true }));
  }
  /* His own PIN counts, from w2.39.0, phone number or not. */
  try {
    const own = await ownPinsAll(env);
    for (const d of list) if (hasOwnPin(own[pinKey(d.name)])) d.hasPin = true;
  } catch (e) {}
  for (const a of await coordPending(env, ["driver"])) {
    const b = a.body || {};
    let d = list.find((x) => x.name.toLowerCase() === String(b.name || "").toLowerCase());
    if (!d && b.add) { d = { name: b.name, role: "", active: true, email: "", phone: "", hasPin: false }; list.push(d); }
    if (!d) continue;
    Object.assign(d, b.set || {});
    d.waiting = true;
  }
  const roles = (shelf && Array.isArray(shelf.driverRoles) && shelf.driverRoles.length)
    ? shelf.driverRoles.map(String) : ["Driver", "Coordinator"];
  for (const d of list) if (d.role && roles.map((r) => r.toLowerCase()).indexOf(d.role.toLowerCase()) === -1) roles.push(d.role);
  /* No North/South and no running order since w2.152.0 (Asim, 20 Dec 2026):
     the rota plan decides who drives where. By name; the app groups them. */
  return { drivers: list.sort((x, y) => x.name.localeCompare(y.name)), roles: roles };
}

function driverSql(env, name, add, set) {
  if (add) {
    return env.DB.prepare("INSERT OR IGNORE INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,'',0,?,'')")
      .bind(name, set.role || "", set.active === false ? 0 : 1);
  }
  const cols = [], vals = [];
  if (set.role !== undefined) { cols.push("role=?"); vals.push(set.role); }
  if (set.active !== undefined) { cols.push("active=?"); vals.push(set.active ? 1 : 0); }
  if (!cols.length) return null;
  return env.DB.prepare("UPDATE drivers SET " + cols.join(", ") + " WHERE name=? COLLATE NOCASE").bind(...vals, name);
}

async function reapplyDrivers(env) {
  const acts = await coordPending(env, ["driver"]);
  const stmts = [];
  for (const a of acts) {
    const st = driverSql(env, a.body.name, !!a.body.add, a.body.set || {});
    if (st) stmts.push(st);
    if (a.body.add) { const up = driverSql(env, a.body.name, false, a.body.set || {}); if (up) stmts.push(up); }
  }
  if (stmts.length) await env.DB.batch(stmts);
  return stmts.length;
}

/* ---- A CHANGE THAT ALTERS THE RUNS IS TOLD, from w2.55.0 -----------------

   Asim, 11 Oct 2026: Bro Adesina's phone number was changed by mistake that
   morning, which changed his default PIN, and nobody heard a thing until he
   could not sign in. Now each of these, made in the coordinator's app, goes
   to every other coordinator's phone and onto their Alerts list, and to the
   drivers it touches in the driver app:

     driver, pin      the driver named
     rota             everybody down to drive that Sunday, before and after
     bus              the drivers down for the Sunday bookings are open for
     stop             the driver down for that route that Sunday
     decide, defect, vlog, vfix, motrun   coordinators only

   The words are the ones What has been done shows. Coordinators are told in
   the coordinator app and not again in the driver app; one whose alerts are
   off on every phone is emailed it by the sheet (contactMail, from w2.54.0). Sent at once, quiet
   hours or not, and fenced: the change stands whether or not a phone could
   be woken. A booking, a stop time put right on the record and a job to
   arrange do not change a run, so they are not sent. The emergency calls
   choice has its own (contactTell). */
/* "booking" from w2.84.0 (Asim, 8 Nov 2026): a coordinator's Book, Edit and
   Cancel reach the other coordinators too. */
/* Not from w2.114.0 (Asim, 25 Nov 2026): vlog and vfix (a record and its
   correction are quiet alike) and booking (a seat does not change a run; the
   second trip carries a full one). A defect is told only when it changes
   whether the bus can run (actDefect sets quiet otherwise). */
const CHANGE_TOLD = ["driver", "pin", "rota", "rotaplan", "bus", "stop", "stopmove", "decide", "defect", "motrun", "handno", "tripsplit", "special", "sphand"];

async function changeDriverNames(env, kind, r) {
  let names = [];
  if (kind === "driver" || kind === "pin") names = [r.body && r.body.name];
  else if (kind === "rota" || kind === "rotaplan" || kind === "tripsplit") names = r.tell || [];
  else if (kind === "bus" || kind === "stop") {
    let key = runSunday();
    try { key = (await busCurrentSunday(env, pickupsAndArrivals(await getStops(env)))) || key; } catch (e) {}
    const row = await getRotaRow(env, key);
    const routes = kind === "stop" ? [r.tellRoute] : ["North", "South"];
    names = row ? routes.map((rt) => rotaDriverFor(row, rt)) : [];
  }
  const rules = await authRules(env);
  const q = await env.DB.prepare("SELECT name, role FROM drivers").all();
  const lead = {};
  for (const d of (q.results || [])) {
    if (rules.roles.indexOf(String(d.role || "").trim().toLowerCase()) !== -1) lead[String(d.name).trim().toLowerCase()] = 1;
  }
  const seen = {};
  return names.map((n) => String(n || "").trim()).filter((n) => {
    const k = n.toLowerCase();
    if (!k || seen[k] || lead[k]) return false;
    seen[k] = 1;
    return true;
  });
}

async function changeTell(env, me, kind, id, r) {
  if (!r || !r.words || r.quiet) return;
  if (CHANGE_TOLD.indexOf(kind) === -1 && !r.busUsed) return;
  try {
    /* r.title: a change the server made itself on a coordinator's earlier
       say-so (the morning only hand back, w2.109.0), not "Change by".
       r.busUsed: a Bus used entry, its put right or withdrawal (w2.126.0),
       from a driver as often as a coordinator, so titled for what it is;
       "Saved by" only when who saved it is not who drove. */
    const low = (n) => String(n || "").trim().toLowerCase();
    const by = !r.busUsed ? "" : r.busUsed !== "Bus used" ? " " + r.busUsed.slice(9, 10).toUpperCase() + r.busUsed.slice(10) + " by " + me.name + "."
      : r.body && r.body.drove && low(r.body.drove) !== low(me.name) ? " Saved by " + me.name + "." : "";
    /* Made not active (w2.155.0, audit 22 Dec 2026): that person is not
       told, on any phone or by email. */
    const gone = kind === "driver" && r.body && r.body.set && r.body.set.active === false
      ? String(r.body.name || "").trim() : "";
    /* A coordinator told the change as its driver (w2.217.0, Asim 31 Dec
       2026: Pst Kehinde had "Change by" and "You are not driving" for one
       change) has that line only. */
    const skip = (Array.isArray(r.notCoord) ? r.notCoord : []).map((n) => String(n || "").trim()).filter(Boolean).slice(0, 3);
    const msg = coordAlertOf({ id: "change-" + id, kind: "change",
                               go: r.busUsed ? "buses" : (CHANGE_GO[kind] || "activity"),
                               title: r.busUsed || r.title || ("Change by " + me.name),
                               body: r.busUsed ? (r.told || r.words) + by : r.words,
                               not: [me.name].concat(gone ? [gone] : [], skip) });
    if (!msg) return;
    await coordLogAdd(env, msg);
    const heard = [];
    const keys = await vapidKeys(env);
    const into = async (sub, m) => {
      const box = ((await cacheGet(env, coordBoxKey(sub.endpoint))) || [])
        .filter((x) => x && Date.now() - (Number(x.at) || 0) < COORD_ALERT_MAX_AGE_MS);
      box.push(m);
      while (box.length > COORD_BOX_MAX) box.shift();
      await cachePut(env, coordBoxKey(sub.endpoint), box).run();
      if (await pushOne(env, sub, keys)) {
        const n = String(sub.driver || "").trim();
        if (n && heard.indexOf(n) === -1) heard.push(n);
      }
    };
    for (const sub of await coordinatorSubs(env, msg.not)) await into(sub, msg);
    /* A coordinator no phone took it for is emailed it, as contactTell does. */
    const missed = await contactMissed(env, me, heard.concat(gone ? [gone] : [], skip));
    if (missed.length) await contactMail(env, me, msg, missed);
    const one = Object.assign({}, msg, { id: msg.id + "-d", url: driverUrl(CHANGE_DRIVER_GO[kind]) });
    const me0 = String(me.name || "").trim().toLowerCase();
    for (const n of await changeDriverNames(env, kind, r)) {
      if (n.toLowerCase() === me0 || (gone && n.toLowerCase() === gone.toLowerCase())) continue;
      for (const sub of await driverWakeSubs(env, n)) await into(sub, one);
    }
    if (heard.length) await sentNote(env, { g: "change|" + msg.id, title: msg.title + ": " + r.words, who: heard });
  } catch (e) { /* the change stands; the alert is a courtesy on top */ }
}

async function actDriver(env, me, act) {
  const add = !!act.add;
  const name = String(act.name || "").replace(/\s+/g, " ").trim();
  if (!DRIVER_NAME.test(name)) return { ok: false, error: "Type the driver's name, letters only." };
  const view = await coordDriversView(env);
  const d = view.drivers.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (add && d) return { ok: false, error: name + " is already a driver." };
  if (!add && !d) return { ok: false, error: name + " is not on the live server's list." };
  const inp = act.set || {};
  const set = {};
  if (inp.role !== undefined) {
    const r = view.roles.find((x) => x.toLowerCase() === String(inp.role).trim().toLowerCase());
    if (!r) return { ok: false, error: "Pick a role from the list." };
    set.role = r;
  }
  if (inp.active !== undefined) set.active = inp.active === true;
  if (inp.email !== undefined) {
    const e = String(inp.email || "").trim();
    if (e && (e.length > 100 || !DRIVER_EMAIL.test(e))) return { ok: false, error: "That is not an email address." };
    set.email = e;
  }
  if (inp.phone !== undefined) {
    const p = String(inp.phone || "").trim();
    /* From w2.55.0 an 11-digit UK number only, as the sheet takes: a stray
       digit changes the driver's default PIN (Bro Adesina, 11 Oct 2026). */
    if (p && (!DRIVER_PHONE.test(p) || !normalisePhone(p))) return { ok: false, error: "Not an 11-digit UK phone number." };
    set.phone = p;
  }
  if (add) {
    if (!set.role) set.role = "Driver";
    if (set.active === undefined) set.active = true;
  } else {
    for (const k of Object.keys(set)) if (set[k] === d[k] && !(d.noContact && (k === "email" || k === "phone"))) delete set[k];
    if (!Object.keys(set).length) return { ok: false, error: "Nothing to change." };
  }
  const words = [];
  if (set.role !== undefined) words.push(set.role);
  if (set.active !== undefined) words.push(set.active ? "active" : "not active");
  if (set.email !== undefined && (set.email || !add)) words.push(set.email ? (add ? "email" : "email changed") : "email taken off");
  if (set.phone !== undefined && (set.phone || !add)) words.push(set.phone ? (add ? "phone" : "phone changed") : "phone taken off");
  const st = driverSql(env, add ? name : d.name, add, set);
  return { ok: true, sunday: "", stmts: st ? [st] : [],
           body: { name: add ? name : d.name, add: add, set: set },
           words: (add ? name + " added: " : d.name + ": ") + words.join(", ") + "." };
}

/* ---- the Buses tab from the coordinator's app, from w2.35.0 ------------

   Seats, Active, Route in odd months and Notes, and a new bus. Nothing is
   written to the buses table: getBuses lays each change over it until the
   sheet has filed it on the Buses tab, so the seat counts and the rotation
   have it at once and a push from the sheet cannot undo it. The due dates
   are the Vehicle Log's. */
const BUS_REG = /^[A-Z0-9][A-Z0-9 ]{1,9}$/;
const busKey = (r) => String(r || "").toUpperCase().replace(/\s+/g, "");

/* One change laid over the list getBuses builds. */
function busEditApply(list, b) {
  let x = list.find((y) => busKey(y.reg) === busKey(b.reg));
  if (!x && b.add && busKey(b.reg)) {
    x = { reg: String(b.reg), seats: 0, active: true, dates: {}, oddRoute: "", notes: "", noNotes: false };
    list.push(x);
  }
  if (!x) return;
  const s = b.set || {};
  if (s.seats !== undefined) x.seats = Number(s.seats) || 0;
  if (s.active !== undefined) x.active = s.active === true;
  if (s.oddRoute !== undefined) x.oddRoute = s.oddRoute === "North" || s.oddRoute === "South" ? s.oddRoute : "";
  if (s.notes !== undefined) { x.notes = String(s.notes || ""); x.noNotes = false; }
  x.waiting = true;
  for (const o of b.also || []) {
    const y = list.find((z) => busKey(z.reg) === busKey(o && o.reg));
    if (!y || y === x) continue;
    y.oddRoute = o.oddRoute === "North" || o.oddRoute === "South" ? o.oddRoute : "";
    y.waiting = true;
  }
}

async function actBus(env, me, act) {
  const add = !!act.add;
  const reg = String(act.reg || "").toUpperCase().replace(/\s+/g, " ").trim();
  /* The format is asked of a new bus only. One already on the tab is found
     however it was typed there. */
  if (add ? !BUS_REG.test(reg) : !busKey(reg)) return { ok: false, error: "Type the registration, letters and numbers only." };
  const buses = await getBuses(env);
  const x = buses.find((b) => busKey(b.reg) === busKey(reg));
  if (add && x) return { ok: false, error: x.reg + " is already a bus." };
  if (!add && !x) return { ok: false, error: reg + " is not on the live server's list." };
  const inp = act.set || {};
  const set = {};
  if (inp.seats !== undefined) {
    const n = Number(inp.seats);
    if (!Number.isInteger(n) || n < 1 || n > 50) return { ok: false, error: "Seats is a number from 1 to 50." };
    set.seats = n;
  }
  if (inp.active !== undefined) set.active = inp.active === true;
  if (inp.oddRoute !== undefined) {
    const r = String(inp.oddRoute || "");
    if (r && DRIVER_ROUTES.indexOf(r) === -1) return { ok: false, error: "Pick North, South or Standby." };
    set.oddRoute = r;
  }
  if (inp.notes !== undefined) {
    if (x && x.noNotes) return { ok: false, error: "These notes are kept on the Buses tab." };
    const t = String(inp.notes || "").replace(/\r\n?/g, "\n").trim();
    if (t.length > 500) return { ok: false, error: "Notes are 500 characters at most." };
    set.notes = t;
  }
  if (add) {
    if (!set.seats) return { ok: false, error: "Seats is a number from 1 to 50." };
    if (set.active === undefined) set.active = true;
    if (set.oddRoute === undefined) set.oddRoute = "";
  } else {
    for (const k of Object.keys(set)) if (set[k] === x[k]) delete set[k];
    if (!Object.keys(set).length) return { ok: false, error: "Nothing to change." };
  }
  /* Two buses on one route in odd months would leave the rotation to
     whichever comes first on the tab. The bus that had the route takes this
     one's old route, or none. */
  const name = add ? reg : x.reg;
  const was = add ? { active: false, oddRoute: "" } : x;
  const nowActive = set.active !== undefined ? set.active : was.active;
  const nowRoute = set.oddRoute !== undefined ? set.oddRoute : was.oddRoute;
  const also = [];
  if (nowActive && nowRoute && (set.oddRoute !== undefined || set.active === true)) {
    const back = was.active && was.oddRoute && was.oddRoute !== nowRoute ? was.oddRoute : "";
    for (const y of buses) {
      if (busKey(y.reg) === busKey(name) || !y.active || y.oddRoute !== nowRoute) continue;
      also.push({ reg: y.reg, oddRoute: back });
    }
  }
  const words = [];
  if (set.seats !== undefined) words.push(set.seats + " seats");
  if (set.active !== undefined && (!add || !set.active)) words.push(set.active ? "in use" : "not in use");
  if (set.oddRoute !== undefined && (set.oddRoute || !add)) words.push(set.oddRoute ? set.oddRoute + " in odd months" : "standby");
  if (set.notes !== undefined && (set.notes || !add)) words.push(set.notes ? (add ? "notes" : "notes changed") : "notes taken off");
  let said = (add ? name + " added: " : name + ": ") + words.join(", ") + ".";
  for (const o of also) said += " " + o.reg + ": " + (o.oddRoute ? o.oddRoute + " in odd months" : "standby") + ".";
  const body = { reg: name, add: add, set: set };
  if (also.length) body.also = also;
  return { ok: true, sunday: "", body: body, words: said };
}

/* ---- the Bus Stops tab from the coordinator's app, from w2.35.0 --------

   A stop's Time, place, Postcode, Where, Active and Type, and a new stop. The
   stops table is changed at once, so the driver app and the passenger page
   have it now; the sheet files it on the Bus Stops tab at its next drain, and
   it is laid back over each push until then. A new postcode clears the pin,
   which was the old kerb's. */
const STOP_TYPES = ["Pickup", "Arrival", "Depart"];
const STOP_TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const STOP_POSTCODE = /^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/;

/* 9:52 typed on the tab as text reads 09:52, so times compare as text. */
function stopTime(t) {
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(String(t == null ? "" : t));
  return m ? m[1].padStart(2, "0") + ":" + m[2] : String(t == null ? "" : t).trim();
}
/* Spacing and capitals are not a new postcode. */
const postcodeKey = (p) => String(p || "").replace(/\s+/g, "").toUpperCase();

function stopNorm(s) {
  const t = String(s.type || "");
  return { id: String(s.id || ""), route: s.route === "South" ? "South" : "North", time: stopTime(s.time),
           stop: String(s.stop || ""), postcode: String(s.postcode || ""), where: String(s.where || ""),
           active: s.active !== false, type: STOP_TYPES.indexOf(t) !== -1 ? t : "Pickup",
           lat: numOrNull(s.lat), lng: numOrNull(s.lng), hasPin: !!s.hasPin };
}

/* Where a new stop goes: after the last stop in use on its route timed no
   later than it (a Depart first, an Arrival last). A switched-off row keeps
   whatever time it had, so it says nothing about the place. Code.gs
   stopInsertAfter, by index. */
function stopInsertIndex(list, route, time, type) {
  let first = -1, last = -1, after = -1;
  list.forEach((x, i) => {
    if (x.route !== route) return;
    if (first === -1) first = i;
    last = i;
    if (!x.active || x.type === "Arrival") return;
    if (x.type === "Depart" || (x.time && x.time <= time)) after = i;
  });
  if (first === -1) return list.length;
  if (type === "Depart") return first;
  if (type === "Arrival") return last + 1;
  return after === -1 ? first : after + 1;
}

/* Code.gs stopOrderProblem: the changed stop against its own neighbours. */
function stopOrderProblem(list, s) {
  if (!s.active) return "";
  const on = list.filter((x) => x.active && x.route === s.route);
  const i = on.indexOf(s);
  if (i === -1) return "";
  const others = (type) => on.filter((x) => x !== s && x.type === type);
  if (s.type === "Depart" && (others("Depart").length || i !== 0)) return "Depart is the first stop on a route, and there is one.";
  if (s.type === "Arrival" && (others("Arrival").length || i !== on.length - 1)) return "Arrival is the last stop on a route, and there is one.";
  if (s.type === "Pickup" && on.slice(0, i).some((x) => x.type === "Arrival")) return "Its row is below the Arrival on the Bus Stops tab.";
  if (s.type === "Pickup" && on.slice(i + 1).some((x) => x.type === "Depart")) return "Its row is above the Depart on the Bus Stops tab.";
  const prev = on[i - 1], next = on[i + 1];
  if ((prev && s.time < prev.time) || (next && next.time && s.time > next.time)) {
    return "Pick a time " + (prev ? "from " + prev.time : "up to ") + (prev && next ? " to " : "") +
           (next ? next.time : prev ? " or later" : "") + ".";
  }
  return "";
}

/* The next number on a route: one more than the highest already on the tab,
   switched-off rows included, so no number is ever used twice. */
function nextStopId(list, route) {
  let pre = route === "South" ? "S" : "N", top = 0, wide = 2;
  for (const x of list) {
    const m = /^([A-Za-z]+)(\d+)$/.exec(x.id);
    if (!m || x.route !== route) continue;
    pre = m[1].toUpperCase();
    top = Math.max(top, Number(m[2]));
    wide = Math.max(wide, m[2].length);
  }
  let id;
  do { id = pre + String(++top).padStart(wide, "0"); } while (list.some((x) => x.id.toUpperCase() === id));
  return id;
}

/* One change laid over the list the shelf holds. */
function stopEditApply(list, b) {
  const id = String(b.id || "").toUpperCase();
  const set = b.set || {};
  let x = list.find((s) => s.id.toUpperCase() === id);
  if (!x && b.add && b.full) {
    x = stopNorm(Object.assign({ id: id, active: true }, b.full));
    list.splice(stopInsertIndex(list, x.route, x.time, x.type), 0, x);
  }
  if (!x) return;
  for (const k of ["time", "stop", "postcode", "where", "type"]) if (set[k] !== undefined) x[k] = String(set[k]);
  if (set.active !== undefined) x.active = set.active === true;
  if (b.pinCleared) { x.lat = null; x.lng = null; x.hasPin = false; }
  x.waiting = true;
}

async function coordStopsView(env) {
  const shelf = await cacheGet(env, "coord_shelf");
  if (!shelf || !Array.isArray(shelf.stops)) return null;
  const list = shelf.stops.map(stopNorm);
  for (const a of await coordPending(env, ["stop"])) stopEditApply(list, a.body || {});
  /* From w2.103.0: the stops moved to the other route for the run Sunday. */
  let moves = [];
  try { moves = await stopMovesOn(env, runSunday()); } catch (e) {}
  return { stops: list, sunday: runSunday(), moves: moves };
}

/* ---- A STOP ON THE OTHER ROUTE FOR ONE SUNDAY, from w2.103.0 ----------------

   Asim, 22 Nov 2026: one route overbooked and the other with room, a whole
   stop and its bookings go to the other route's bus for the coming Sunday,
   then come back by themselves. Nothing on the Bus Stops tab changes: the
   move is laid over the timetable (getStops) for that Sunday alone, so the
   Monday after it is simply not there. Kept in settings "stop_moves" as
   [{ sunday, id, to, after, by, at }]; after is the pickup on the other
   route it goes after, "" for first. Every booking keeps its stop number,
   so its seats go with it. Told once each: the stop's passengers, the
   driver it goes to, the driver it leaves, and the coordinators (Change by). */
const STOP_MOVES_KEY = "stop_moves";
const STOP_MOVES_KEEP_WEEKS = 8;

async function stopMovesAll(env) {
  const v = await cacheGet(env, STOP_MOVES_KEY);
  return Array.isArray(v) ? v.filter((m) => m && m.id && m.sunday && (m.to === "North" || m.to === "South")) : [];
}

async function stopMovesOn(env, key) {
  return (await stopMovesAll(env)).filter((m) => m.sunday === key);
}

/* The list as getStops orders it (route, then the tab's order), with each
   moved stop taken out of its own route and put after its chosen pickup on
   the other (after that route's Depart row when it goes first). */
function applyStopMoves(list, moves) {
  let out = list.slice();
  for (const m of moves) {
    const i = out.findIndex((s) => s.id === m.id && !s.depart && !s.arrival);
    if (i === -1 || out[i].route === m.to) continue;
    const x = Object.assign({}, out[i], { route: m.to, movedFrom: out[i].route, homeTime: out[i].time },
                            m.time ? { time: m.time } : {});
    out.splice(i, 1);
    let at = -1;
    if (m.after) at = out.findIndex((s) => s.id === m.after && s.route === m.to && !s.depart && !s.arrival);
    if (at === -1) {
      const dep = out.findIndex((s) => s.route === m.to && s.depart);
      at = dep !== -1 ? dep : out.findIndex((s) => s.route === m.to) - 1;
      if (at < -1) at = out.length - 1;
    }
    out.splice(at + 1, 0, x);
  }
  return out;
}

const otherRoute = (r) => r === "South" ? "North" : "South";

/* ---- MORNING ONLY HAND OVER, from w2.106.0 ----------------------------------
   Kept in settings "hand_back" as [{ sunday, route, trip, to, back, cover,
   field, by, at, done }]. Once the morning is over on that route (its run
   ended; on a split day Trip 2 ended), the Rota cover goes back to what it
   was and the last run's driver back to the one it came from, so the parked
   mileage, the fuel and the return are theirs. */
const HAND_BACK_KEY = "hand_back";

async function handBackAll(env) {
  const v = await cacheGet(env, HAND_BACK_KEY);
  return Array.isArray(v) ? v.filter((x) => x && x.sunday && x.route) : [];
}
async function handBackAdd(env, rec) {
  const keep = keyAddWeeks(runSunday(), -2);
  const list = (await handBackAll(env)).filter((x) => x.sunday >= keep && !(x.sunday === rec.sunday && x.route === rec.route && !x.done));
  list.push(rec);
  await cachePut(env, HAND_BACK_KEY, list).run();
}

/* The morning's last run on the route has ended: its trip id, or "". */
async function morningOver(env, key, route) {
  const phase = await splitPhase(env, key, route);
  let split = null;
  try { split = await splitActive(env, key, route); } catch (e) {}
  if (split) return phase.t2 && phase.t2Ended ? phase.t2 : "";
  const t = await tripState(env, key, route, "latest");
  return t && t.trip && t.started && t.ended ? String(t.trip) : "";
}

async function sweepHandBack(env) {
  const key = londonKey(new Date());
  const list = await handBackAll(env);
  const due = list.filter((x) => !x.done && x.sunday === key);
  if (!due.length) return 0;
  let n = 0;
  for (const h of due) {
    const trip = await morningOver(env, key, h.route);
    if (!trip) continue;
    const at = Date.now(), hhmm = londonHHMM(new Date(at));
    /* Marked first, so a slow sheet never hands back twice. */
    const all = (await handBackAll(env)).map((x) => (x.sunday === h.sunday && x.route === h.route && x.at === h.at) ? Object.assign({}, x, { done: at }) : x);
    await cachePut(env, HAND_BACK_KEY, all).run();
    let t0 = null;
    try {
      await ensureHandovers(env);
      const t = t0 = await tripState(env, key, h.route, "latest");
      if (t && String(t.trip) === trip && t.driver && !sameName(t.driver, h.back)) {
        await env.DB.prepare("INSERT INTO handovers (trip, sunday, route, from_driver, to_driver, by_name, at, reg, seats, hired) VALUES (?,?,?,?,?,?,?,?,?,?)")
          .bind(trip, key, h.route, t.driver, h.back, h.by || "", at, "", 0, 0).run();
      }
    } catch (e) {}
    try {
      const set = {};
      set[h.field] = h.cover || "";
      await coordAct(env, { name: h.by || "" }, {
        id: "handback-" + key + "-" + h.route + "-" + Number(h.at), kind: "rota", sunday: key, set: set,
        handBack: { route: h.route, back: h.back, from: (t0 && t0.driver) || h.to || "" },
        note: h.route + " handed back to " + h.back + " at " + hhmm + " (morning only)." });
    } catch (e) {}
    n++;
  }
  return n;
}

/* ---- A SECOND TRIP FOR OVERFLOW, from w2.106.0 (Asim, 22 Nov 2026) ---------

   A route booked over its bus's seats when bookings close is split, at 09:31,
   into Trip 1 and Trip 2 on the same bus. Trip 1 takes whole stops in
   booking order (first booked first, w2.148.0) while they fit, and drives
   them in run order to Church as now; Trip 2 is the rest, in run order, and
   starts once Trip 1
   has ended at Church. The coordinators and the route's driver are told at
   06:01; until 07:00 (and before Trip 1 starts) a coordinator can call it off
   or move a stop between the trips; at 07:00, or when Trip 1 starts, Trip 2's
   passengers are told,
   with their stop's estimated time. No third trip.

   Kept in settings "trip_split" as { sunday: { route: rec } }. rec.none says
   the route was looked at and needs no split. Nothing on the Bus Stops tab
   changes: getStops lays the split over the day's timetable. While Trip 1 is
   the route's run, Trip 2's stops sit on a route of their own, "North~2", with
   Trip 2's estimated times; once Trip 1 has ended, Trip 2's stops are the
   route, with the Depart and Arrival rows at Trip 2's times, and Trip 1's are
   on "North~1". tripState("North~1") is Trip 1's run, "North~2" Trip 2's. A
   "~" route is never one of routeNames. Trip 2's times: Trip 1 at Church (the
   estimate, then the real end) plus SPLIT_UNLOAD_MIN, then Google's drive
   times from Church stop to stop (the sheet's route action) with each stop's
   learned stand, else the timetable's gaps; worked out every minute until
   Trip 2 starts, then kept. */
const SPLIT_KEY = "trip_split";
/* Minutes after the close, which is 06:00 from w2.128.0. */
const SPLIT_AFTER_MIN = 1;       /* 06:01 */
/* 07:00 from w2.135.0 (Asim, 19 Dec 2026): Trip 2's passengers are told at
   07:00, with "Your bus today", so they can make plans or give up the seat;
   coordinators have from 06:01 to 07:00 to call a second trip off or move
   stops. Told sooner if Trip 1 starts first. Was 09:30 (w2.133.0). */
const SPLIT_TELL_MIN = 60;       /* 07:00 */
const SPLIT_LATEST_MIN = 240;    /* never first worked out after 10:00 */
const SPLIT_UNLOAD_MIN = 5;
const SPLIT_REMIND_MIN = 10;
const SPLIT_LEGS_EVERY_MS = 10 * 60000;
const SPLIT_KEEP_WEEKS = 8;

const baseRoute = (r) => String(r || "").split("~")[0];
const routeLeg = (r) => { const m = /~([12])$/.exec(String(r || "")); return m ? Number(m[1]) : 0; };

function cutoffMs(key) {
  const c = londonMoment(key, cutoffClock());
  return c ? c.getTime() : 0;
}

async function splitAll(env) {
  const v = await cacheGet(env, SPLIT_KEY);
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}
async function splitDay(env, key) {
  const a = await splitAll(env);
  return a[key] && typeof a[key] === "object" ? a[key] : null;
}
/* One route's record changed, read fresh first, so the clock and a
   coordinator acting in the same minute do not undo each other. */
async function splitPatch(env, key, route, patch) {
  const a = await splitAll(env);
  const keep = keyAddWeeks(runSunday(), -SPLIT_KEEP_WEEKS);
  const out = {};
  for (const k of Object.keys(a)) if (k >= keep) out[k] = a[k];
  const day = Object.assign({}, out[key] || {});
  day[route] = typeof patch === "function" ? patch(day[route] || null) : Object.assign({}, day[route] || {}, patch);
  out[key] = day;
  await cachePut(env, SPLIT_KEY, out).run();
  return day[route];
}
const splitOn = (rec) => !!(rec && !rec.none && !rec.stopped &&
                            Array.isArray(rec.t2) && rec.t2.length && Array.isArray(rec.t1) && rec.t1.length);

async function splitActive(env, key, route) {
  const day = await splitDay(env, key);
  const rec = day && day[baseRoute(route)];
  return splitOn(rec) ? rec : null;
}

/* Trip 1 is the first run started on the route that day, Trip 2 the next. */
function splitRuns(rows) {
  const starts = [], ends = {};
  for (const r of rows || []) {
    if (String(r.status || "").toLowerCase() === "undone" || !(Number(r.happened) > 0) || !r.trip) continue;
    const t = String(r.trip), ev = String(r.event || "").toLowerCase();
    if (ev === "start") { if (starts.indexOf(t) === -1) starts.push(t); }
    else if (ev === "end") ends[t] = Number(r.happened);
  }
  const t1 = starts[0] || "", t2 = starts[1] || "";
  return { t1, t2, t1Ended: t1 ? (ends[t1] || 0) : 0, t2Ended: t2 ? (ends[t2] || 0) : 0 };
}
async function splitPhase(env, key, route) {
  const q = await env.DB.prepare(
    "SELECT trip, event, happened, status FROM trip_events WHERE sunday=? AND route=? AND event IN ('start','end') ORDER BY happened")
    .bind(key, baseRoute(route)).all();
  return splitRuns(q.results || []);
}

/* The day's list with one route's split laid over it. */
function applySplit(list, route, rec, phase) {
  const t2 = new Set(rec.t2 || []);
  const two = !!phase.t1Ended;
  const times = rec.times || {};
  return list.map((s) => {
    if (s.route !== route) return s;
    if (s.depart) return two && rec.dep ? Object.assign({}, s, { time: rec.dep, homeTime: s.time }) : s;
    if (s.arrival) return two && rec.arr ? Object.assign({}, s, { time: rec.arr, homeTime: s.time }) : s;
    if (t2.has(s.id)) {
      return Object.assign({}, s, { leg: 2, homeTime: s.time, time: times[s.id] || s.time },
                           two ? {} : { route: route + "~2" });
    }
    return Object.assign({}, s, { leg: 1 }, two ? { route: route + "~1" } : {});
  });
}

async function applySplitsFor(env, key, list) {
  const day = await splitDay(env, key);
  if (!day) return list;
  let out = list;
  for (const route of Object.keys(day)) {
    if (!splitOn(day[route])) continue;
    let phase = { t1: "", t2: "", t1Ended: 0 };
    try { phase = await splitPhase(env, key, route); } catch (e) {}
    out = applySplit(out, route, day[route], phase);
  }
  return out;
}

/* WHO GOES ON TRIP 1: BOOKING ORDER (w2.148.0, Asim, 20 Dec 2026: the stop
   that booked first should not be left for the second trip because it is
   at the end of the route). Each booked stop ranks by its first seat booked
   (the lowest booking row, so changing a booking keeps its place). Trip 1
   takes whole stops in that order while they fit the bus; a stop that does
   not fit goes to Trip 2 and a later, smaller one may still fill the seats.
   A stop is never split. A first-ranked stop bigger than the bus stays on
   Trip 1. A stop with no seats booked goes with the booked stop before it on
   the route (Trip 1 if none). Both trips keep run order. Was run order,
   farthest out first (w2.106.0). */
function bookingFirst(rows) {
  const out = {};
  for (const b of rows || []) {
    if (!(Number(b.seats) > 0)) continue;
    const r = Number(b.row) || 0;
    if (out[b.stopId] === undefined || r < out[b.stopId]) out[b.stopId] = r;
  }
  return out;
}
function splitStops(line, counts, seats, first) {
  const rank = first || {};
  const booked = line.map((s, i) => ({ id: s.id, i, n: Number(counts[s.id]) || 0 })).filter((x) => x.n > 0);
  booked.sort((x, y) => {
    const rx = rank[x.id] === undefined ? Infinity : rank[x.id];
    const ry = rank[y.id] === undefined ? Infinity : rank[y.id];
    return rx !== ry ? rx - ry : x.i - y.i;
  });
  const on1 = {};
  let used = 0;
  for (const x of booked) {
    if (used === 0 || used + x.n <= seats) { on1[x.id] = 1; used += x.n; }
  }
  const t1 = [], t2 = [];
  let last = 1, b2 = 0;
  for (const s of line) {
    const n = Number(counts[s.id]) || 0;
    if (n > 0) last = on1[s.id] ? 1 : 2;
    if (last === 1) t1.push(s.id); else { t2.push(s.id); b2 += n; }
  }
  return { t1, t2, b1: used, b2 };
}

async function splitPlan(env, key, route, raw, rotaRow) {
  const at = Date.now();
  if (routeCancelled(rotaRow, route)) return { none: "off", at };
  let t = null;
  try { t = await tripState(env, key, route, "latest"); } catch (e) {}
  if (t && t.ended) return { none: "ended", at };
  const rows = await liveBookings(env, key);
  const counts = bookingCounts(rows);
  const bus = await busFor(env, key, route, await getBuses(env), rotaRow);
  const seats = Number(bus.seats) || 0;
  const line = stopsOnRoute(raw, route).filter((s) => !s.depart && !s.arrival);
  let booked = 0;
  for (const s of line) booked += Number(counts[s.id]) || 0;
  if (!seats || booked <= seats) return { none: "fits", at, seats, booked };
  const p = splitStops(line, counts, seats, bookingFirst(rows));
  if (!p.b2 || !p.b1) return { none: "fits", at, seats, booked };
  return { at, seats, booked, reg: bus.reg || "", t1: p.t1, t2: p.t2, b1: p.b1, b2: p.b2,
           stopped: null, moves: [], told: 0, reminded: 0, frozen: 0,
           times: {}, dep: "", arr: "", legs: {}, legsAt: 0 };
}

const hhmmOf = (ms) => londonHHMM(new Date(Math.round(ms / 60000) * 60000));

/* Trip 2's estimated times: { times, dep, arr }, or null. */
async function splitTimes(env, key, route, rec, phase, legs) {
  const set = await etaSettings(env);
  const raw = await getStops(env, key, { noSplit: true });
  const line = stopsOnRoute(raw, route);
  const church = line.find((s) => s.arrival) || null;
  if (!church) return null;
  const booked = await bookedStopIds(env, key, route);

  let back = Number(phase.t1Ended) || 0;
  if (!back) {
    const all1 = applySplit(raw, route, rec, { t1Ended: 0 });
    let st = null;
    try { st = await tripState(env, key, route + "~1"); } catch (e) {}
    const state = (st && st.started && !st.ended && st.offset !== null && st.offset !== undefined)
      ? st : { trip: "", started: 0, ended: 0, offset: 0, lastStopId: "" };
    back = await stopEtaMs(env, key, route, all1, state, church.id, booked, set);
    if (!(back > 0)) return null;
  }
  const dep = back + SPLIT_UNLOAD_MIN * 60000;

  const t2 = new Set(rec.t2 || []);
  const pick = line.filter((s) => !s.depart && !s.arrival && t2.has(s.id));
  const called = pick.filter((s) => booked.has(String(s.id)));
  const leg = (a, b) => {
    const g = legs[liveLegKey(a, b)];
    return g && Number(g.sec) >= 0 ? Number(g.sec) * 1000 + (a.arrival ? 0 : dwellAt(set, a) * 1000) : null;
  };
  const plain = (a, b) => {
    if (a.arrival) {
      const d = driveMinutes(a, b, set);
      return (d > 0 ? d : gapMinutes(key, b, a)) * 60000;
    }
    return gapMinutes(key, a, b) * 60000;
  };
  const times = {};
  let at = dep, prev = church;
  for (const s of called) {
    const g = leg(prev, s);
    at += g !== null ? g : plain(prev, s);
    times[s.id] = at;
    prev = s;
  }
  if (prev !== church) {
    const g = leg(prev, church);
    at += g !== null ? g : plain(prev, church);
  }
  const arr = at;
  /* A stop nobody booked: from the called stop before it, by the timetable. */
  let last = null;
  for (const s of pick) {
    if (s.id in times) { last = s; continue; }
    times[s.id] = last ? times[last.id] + gapMinutes(key, last, s) * 60000 : dep + plain(church, s);
  }
  const words = {};
  for (const id of Object.keys(times)) words[id] = hhmmOf(times[id]);
  return { times: words, dep: hhmmOf(dep), arr: hhmmOf(arr), chain: [church].concat(called, [church]), at: times, depMs: dep };
}

/* Google's drive times for Trip 2's legs, at most every ten minutes. */
async function splitLegs(env, key, route, rec, est, now) {
  const legs = Object.assign({}, rec.legs || {});
  if (!est || now - (Number(rec.legsAt) || 0) < SPLIT_LEGS_EVERY_MS) return null;
  const chain = est.chain || [];
  const asks = [];
  for (let i = 1; i < chain.length; i++) {
    const a = chain[i - 1], b = chain[i];
    if (!hasPin(a) || !hasPin(b)) continue;
    asks.push({ key: liveLegKey(a, b), from: { lat: a.lat, lng: a.lng }, to: { lat: b.lat, lng: b.lng },
                depart: i === 1 ? est.depMs : (est.at[a.id] || est.depMs) });
  }
  if (!asks.length) return { legs, legsAt: now };
  let got = null;
  try {
    got = await sheetAsk(env, { action: "route", from: asks[0].from, to: asks[0].to, depart: asks[0].depart,
                                legs: asks.slice(1, 7) }, LIVE_ROUTE_MS);
  } catch (e) { got = null; }
  if (got && got.ok === true && got.next && Number(got.next.sec) >= 0) {
    legs[asks[0].key] = { sec: Number(got.next.sec), at: now };
    const back = got.legs && typeof got.legs === "object" ? got.legs : {};
    for (const k of Object.keys(back)) if (back[k] && Number(back[k].sec) >= 0) legs[k] = { sec: Number(back[k].sec), at: now };
  }
  return { legs, legsAt: now };
}

function splitNames(raw, route, ids, counts) {
  const by = {};
  for (const s of stopsOnRoute(raw, route)) by[s.id] = s;
  return ids.filter((id) => by[id] && (Number(counts[id]) || 0) > 0)
            .map((id) => by[id].stop + " " + (Number(counts[id]) || 0));
}

function splitWords(raw, route, rec, counts) {
  const one = splitNames(raw, route, rec.t1, counts), two = splitNames(raw, route, rec.t2, counts);
  return "Trip 1: " + (one.join(", ") || "none") + ". Trip 2: " + (two.join(", ") || "none") +
         (rec.dep && rec.arr ? ", about " + rec.dep + " to " + rec.arr : "") + "." +
         (rec.seats && rec.b2 > rec.seats ? " Trip 2: " + rec.b2 + " booked, " + rec.seats + " seats." : "");
}

async function splitDriver(env, key, route, rotaRow) {
  let t = null;
  try { t = await tripState(env, key, route, "latest"); } catch (e) {}
  return String((t && t.started && t.driver) || rotaDriverFor(rotaRow, route) || "").trim();
}

async function splitNotice(env, key, route, rec, raw, rotaRow) {
  const counts = bookingCounts(await liveBookings(env, key));
  const words = splitWords(raw, route, rec, counts);
  const driver = await splitDriverAfterTell(env, key, route, rotaRow);
  /* THE SEATS IN THE TITLE (w2.156.0, Asim, 27 Dec 2026: the To do line
     said "over by 1" and the alert only "Two trips", so they did not read
     as the same thing). The coordinators' title names the booked and the
     seats; the driver's stays "North: Two trips". */
  let booked = 0;
  for (const id of (rec.t1 || []).concat(rec.t2 || [])) booked += Number(counts[id]) || 0;
  await trail(env, { once: "p|split|" + key + "|" + route + (rec.again ? "|" + rec.again : ""), plain: true, kind: "split",
                     title: route + ": " + (booked && rec.seats ? booked + " booked, " + rec.seats + " seats. " : "") + "Two trips",
                     body: words + (rec.lateOnly ? "" : " Passengers told at " + hhmmOf(cutoffMs(key) + SPLIT_TELL_MIN * 60000) + "."),
                     not: driver ? [driver] : [] });
  if (driver) {
    try { await tellDriversEach(env, { name: "" }, [{ name: driver, title: route + ": Two trips", body: words }], "split"); } catch (e) {}
  }
}

/* THE DRIVER HEARS IT ONCE (w2.136.0, audit 19 Dec 2026, Asim said go):
   before 07:00 the driver is not told of a split, or of one called off;
   "You are driving today" at 07:00 says "Two trips." and the Driver App
   lists Trip 2. From 07:00 on, a change is told to the driver as before. */
async function splitDriverAfterTell(env, key, route, rotaRow) {
  if (Date.now() < cutoffMs(key) + SPLIT_TELL_MIN * 60000) return "";
  return splitDriver(env, key, route, rotaRow);
}

/* Whether the clock should work a route's split out again: before Trip 1
   starts, while no coordinator has changed it and no passenger has been
   told, and (for a route found to fit) until 10:00. */
async function splitReplanDue(env, key, route, rec) {
  if (!rec || rec.stopped || rec.told || (rec.moves || []).length || Object.keys(rec.movedIn || {}).length) return false;
  if (rec.none && rec.none !== "fits") return false;
  /* After 07:00 a one-trip day is never re-split (w2.144.0): everybody was
     told their time; a late caller over the seats rides a Trip 2 of their
     own (splitLateOneTrip). */
  if (rec.none && Date.now() >= cutoffMs(key) + SPLIT_TELL_MIN * 60000) return false;
  if (rec.none && Date.now() > cutoffMs(key) + SPLIT_LATEST_MIN * 60000) return false;
  const phase = await splitPhase(env, key, route);
  return !phase.t1;
}

/* A second trip no longer needed: the coordinators and the driver told once. */
async function splitOffNotice(env, key, route, rec, rotaRow) {
  const driver = await splitDriverAfterTell(env, key, route, rotaRow);
  const words = (rec.booked || 0) + " booked, " + (rec.seats || 0) + " seats.";
  await trail(env, { once: "p|splitoff|" + key + "|" + route + "|" + (rec.again || 0), plain: true, kind: "split",
                     title: route + ": One trip", body: words, not: driver ? [driver] : [] });
  if (driver) {
    try { await tellDriversEach(env, { name: "" }, [{ name: driver, title: route + ": One trip", body: words }], "split"); } catch (e) {}
  }
}

async function splitTellPassengers(env, key, route, rec) {
  const t2 = new Set(rec.t2 || []);
  const done = {};
  const names = {};
  try { for (const x of await getStops(env, key, { noSplit: true })) names[x.id] = x.stop; } catch (e) {}
  let n = 0;
  for (const b of await liveBookings(env, key)) {
    if (!t2.has(b.stopId) || !(b.seats > 0) || !b.pid || done[b.pid]) continue;
    done[b.pid] = 1;
    const when = (rec.times || {})[b.stopId];
    const mv = (rec.movedIn || {})[b.stopId];
    try {
      n += mv
        ? await tellBookingPhones(env, b.pid, "move-" + key + "-" + b.stopId, route + " bus at " + mv.stop,
                                  splitMovedBody(shortDay(key), route, when, mv.home), "")
        : await tellBookingPhones(env, b.pid, "trip2-" + key + "-" + b.stopId, "Second trip",
            [names[b.stopId] || b.stop, when ? "about " + when : ""].filter(Boolean).join(", ") + ".", "");
    } catch (e) {}
  }
  return n;
}

async function splitRemind(env, key, route, rec, raw, rotaRow) {
  const driver = await splitDriver(env, key, route, rotaRow);
  if (!driver) return;
  const counts = bookingCounts(await liveBookings(env, key));
  const names = splitNames(raw, route, rec.t2, counts).map((x) => x.replace(/ \d+$/, ""));
  try {
    await tellDriversEach(env, { name: "" },
      [{ name: driver, title: route + ": Time for Trip 2", body: (names.join(", ") || "Trip 2") + "." }], "trip2");
  } catch (e) {}
}

/* Every minute on a Sunday from 09:31. */
/* ---- OVER THE SEATS AT 06:01, THE APP'S OWN FIX, from w2.159.0 -------------
   Asim, 27 Dec 2026 ("as automated as possible; someone else taking over
   should have this job as easy as possible"). When bookings close and one
   route is over its bus's seats, before any second trip is made, the app
   tries, in order of least change:
   1. Swap buses, when the bigger bus then holds the full route and the
      other bus still holds its own. Nobody's time changes.
   2. Move one whole stop to the other route, where both buses then hold
      their bookings. LEAST EXTRA DRIVING (w2.160.0, Asim, 27 Dec 2026): the
      stop and place on the other route that add the fewest minutes to that
      run (the drive to it and on from it, less the drive it saves) come
      first; the best three by straight line are then asked of Google, and
      the first that Google says still reaches Church on time is moved. When
      Google does not answer, or none is on time, no stop moves.
   3. Otherwise two trips, as before.
   Done once a Sunday, as "The app"; coordinators told once with the usual
   Change by alert, and each can undo it on Today (Swap buses, Put back). */
const AUTO_ME = { name: "The app", auto: true };
async function overseatsAutoFix(env, key, rotaRow) {
  const claim = await env.DB.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
    .bind("autofix|" + key, JSON.stringify({ at: Date.now() })).run();
  if (claim && claim.meta && typeof claim.meta.changes === "number" && claim.meta.changes === 0) return null;
  if (!rotaRow || routeCancelled(rotaRow, "North") || routeCancelled(rotaRow, "South")) return null;
  const raw = await getStops(env, key, { noSplit: true });
  const stops = pickupsAndArrivals(raw);
  const buses = await getBuses(env);
  const rows = await liveBookings(env, key);
  const sN = await seatsFor(env, key, "North", stops, buses, rotaRow, rows);
  const sS = await seatsFor(env, key, "South", stops, buses, rotaRow, rows);
  const overN = sN.seats && sN.booked > sN.seats, overS = sS.seats && sS.booked > sS.seats;
  if (overN === overS) return null;
  const so = overN ? sN : sS, sx = overN ? sS : sN;
  const over = so.route, other = sx.route;
  /* 1. Swap buses. */
  if (so.reg && sx.reg && so.reg !== sx.reg && sx.seats >= so.booked && so.seats >= sx.booked) {
    const set = over === "North" ? { northBus: sx.reg, southBus: so.reg } : { northBus: so.reg, southBus: sx.reg };
    const r = await coordAct(env, AUTO_ME, { id: "auto-swap-" + key, kind: "rota", sunday: key, set });
    if (r && r.ok) {
      await trail(env, { once: "p|autofix|" + key, plain: true, kind: "split", go: "sunday/" + key,
                         title: over + ": buses swapped",
                         body: over + " " + so.booked + " booked, " + sx.reg + " " + sx.seats + " seats. " + other + " " + sx.booked + " booked, " + so.reg + " " + so.seats + " seats." });
      return { fix: "swap", over };
    }
  }
  /* 2. One whole stop to the other route. */
  const counts = bookingCounts(rows);
  const cand = stops.filter((y) => baseRoute(y.route) === over && !y.depart && !y.arrival && !y.movedFrom &&
                                   (Number(counts[y.id]) || 0) > 0)
    .filter((y) => { const n = Number(counts[y.id]) || 0; return so.booked - n <= so.seats && sx.booked + n <= sx.seats; });
  if (cand.length && sx.seats) {
    const homeRaw = await getStopsRaw(env);
    const set = await etaSettings(env);
    const line = stopsOnRoute(raw, other);
    const church = line.find((z) => z.arrival) || null;
    const called = line.filter((z) => !z.depart && !z.arrival && (Number(counts[z.id]) || 0) > 0);
    const mins = (a, b) => (a && b && hasPin(a) && hasPin(b)) ? driveMinutes(a, b, set) : null;
    /* Each stop at each place: first pickup, or after each booked stop. */
    const opts = [];
    for (const y of cand) {
      const x = homeRaw.find((z) => z.id === y.id);
      if (!x || !hasPin(x)) continue;
      for (let i = -1; i < called.length; i++) {
        const prev = i === -1 ? church : called[i];
        const next = called[i + 1] || church;
        const a = mins(prev, x), b = mins(x, next), c = mins(prev, next);
        if (a === null || b === null || c === null) continue;
        opts.push({ x, after: i === -1 ? "" : called[i].id, n: Number(counts[y.id]) || 0, extra: a + b - c });
      }
    }
    opts.sort((p, q) => p.extra - q.extra || p.n - q.n);
    let best = null;
    for (const o of opts.slice(0, 3)) {
      let p = null;
      try { p = await movedStopPlan(env, key, o.x, other, o.after); } catch (e) { p = null; }
      if (!p || p.source !== "google" || p.late) continue;
      best = Object.assign({}, o, { p });
      break;
    }
    if (best) {
      const r = await coordAct(env, AUTO_ME, { id: "auto-move-" + key, kind: "stopmove", op: "move", stopId: best.x.id, after: best.after });
      if (r && r.ok) {
        const af = best.after ? (homeRaw.find((z) => z.id === best.after) || {}).stop : "";
        await trail(env, { once: "p|autofix|" + key, plain: true, kind: "split", go: "sunday/" + key,
                           title: over + ": " + best.x.stop + " to " + other,
                           body: best.n + " booked. " + (af ? "After " + af : "First pickup") + ". " + over + " " + (so.booked - best.n) + " of " + so.seats + ", " + other + " " + (sx.booked + best.n) + " of " + sx.seats + "." });
        return { fix: "move", over, stopId: best.x.id };
      }
    }
  }
  return null;
}

async function sweepTripSplit(env) {
  const now = Date.now();
  const key = londonKey(new Date(now));
  if (londonParts(new Date(now)).dow !== 0 || key !== runSunday()) return 0;
  const cut = cutoffMs(key);
  if (!cut || now < cut + SPLIT_AFTER_MIN * 60000) return 0;
  let rotaRow = null;
  try { rotaRow = await getRotaRow(env, key); } catch (e) {}
  const day = (await splitDay(env, key)) || {};
  /* The app's own fix first (w2.159.0), once, before any second trip. */
  if (!Object.keys(day).length && now <= cut + SPLIT_LATEST_MIN * 60000) {
    let fixed = null;
    try { fixed = await overseatsAutoFix(env, key, rotaRow); } catch (e) { fixed = null; }
    if (fixed && fixed.fix === "swap") { try { rotaRow = await getRotaRow(env, key); } catch (e) {} }
  }
  const raw = await getStops(env, key, { noSplit: true });
  let n = 0;
  for (const route of routeNames(pickupsAndArrivals(raw))) {
    let rec = day[route] || null;
    let fresh = false;
    if (!rec) {
      if (now > cut + SPLIT_LATEST_MIN * 60000) continue;
      rec = await splitPlan(env, key, route, raw, rotaRow);
      await splitPatch(env, key, route, () => rec);
      fresh = true;
    } else if (await splitReplanDue(env, key, route, rec)) {
      /* LOOKED AT AGAIN UNTIL TRIP 1 STARTS (w2.109.0, audit 22 Nov 2026): a
         stop moved onto the route, a booking made by a coordinator after
         bookings closed, or a different bus can make a second trip needed,
         or no longer needed, after 09:31. A split a coordinator has changed
         by hand, or one passengers have been told of, stays as it is. */
      const next = await splitPlan(env, key, route, raw, rotaRow);
      const was = splitOn(rec), now2 = splitOn(next);
      const same = was && now2 && (rec.t2 || []).join(",") === (next.t2 || []).join(",") && rec.seats === next.seats;
      if (!same && (was || now2)) {
        rec = await splitPatch(env, key, route, () => Object.assign(next, { again: (Number(rec.again) || 0) + 1,
                                                                             wasT2: splitOn(rec) ? (rec.t2 || []).slice() : (rec.wasT2 || []) }));
        if (now2) fresh = true;
        else await splitOffNotice(env, key, route, rec, rotaRow);
      }
    }
    if (!splitOn(rec)) { n += await splitOffMorning(env, key, route, rec, raw); continue; }
    const phase = await splitPhase(env, key, route);
    if (!phase.t2) {
      let est = await splitTimes(env, key, route, rec, phase, rec.legs || {});
      const got = await splitLegs(env, key, route, rec, est, now);
      if (got) est = await splitTimes(env, key, route, Object.assign({}, rec, got), phase, got.legs);
      const patch = Object.assign({}, got || {}, est ? { times: est.times, dep: est.dep, arr: est.arr } : {});
      if (Object.keys(patch).length) rec = await splitPatch(env, key, route, patch);
    } else if (!rec.frozen) {
      rec = await splitPatch(env, key, route, { frozen: now });
    }
    if (fresh) { await splitNotice(env, key, route, rec, raw, rotaRow); n++; }
    if (rec.lateOnly && !rec.lateTold) {
      rec = await splitPatch(env, key, route, { lateTold: now });
      await splitNotice(env, key, route, rec, raw, rotaRow); n++;
    }
    if (!splitOn(rec)) continue;
    /* NOBODY LEFT ON TRIP 2 (w2.136.0, audit 19 Dec 2026, Asim said go):
       after passengers were told, every Trip 2 seat given up. One trip;
       coordinators and the driver told once. */
    if (rec.told && !phase.t2) {
      const cn = bookingCounts(await liveBookings(env, key));
      let left = 0;
      for (const id of rec.t2 || []) left += Number(cn[id]) || 0;
      if (!left) {
        rec = await splitPatch(env, key, route, { stopped: { by: "", at: now, empty: true } });
        const driver = await splitDriver(env, key, route, rotaRow);
        await trail(env, { once: "p|splitempty|" + key + "|" + route, plain: true, kind: "split",
                           title: route + ": One trip", body: "Trip 2: nobody booked.", not: driver ? [driver] : [] });
        if (driver) {
          try { await tellDriversEach(env, { name: "" }, [{ name: driver, title: route + ": One trip", body: "Trip 2: nobody booked." }], "split"); } catch (e) {}
        }
        n++;
        continue;
      }
      /* ONE TRIP 2 STOP GIVEN UP (w2.149.0, Asim, 20 Dec 2026): the driver
         told once which stop is off and which are still on Trip 2. A stop
         moved to Trip 1 is told as a move, not here. */
      const still = (rec.t2 || []).filter((id) => (Number(cn[id]) || 0) > 0);
      if (!Array.isArray(rec.t2Seen)) {
        rec = await splitPatch(env, key, route, { t2Seen: still });
      } else if (still.join(",") !== rec.t2Seen.join(",")) {
        const off = rec.t2Seen.filter((id) => still.indexOf(id) === -1 && (rec.t2 || []).indexOf(id) !== -1);
        rec = await splitPatch(env, key, route, { t2Seen: still });
        const driver = off.length ? await splitDriver(env, key, route, rotaRow) : "";
        if (driver) {
          const nameOf = (id) => (raw.find((x) => x.id === id) || {}).stop || id;
          const offW = off.map(nameOf).filter((x, i, a) => a.indexOf(x) === i);
          const onW = still.map(nameOf).filter((x, i, a) => a.indexOf(x) === i);
          try {
            await tellDriversEach(env, { name: "" }, [{ name: driver, title: route + " Trip 2",
                                                        body: "Cancelled: " + offW.join(", ") + "." +
                                                              (onW.length ? " Trip 2: " + onW.join(", ") + "." : "") }], "split");
          } catch (e) {}
          n++;
        }
      }
    }
    /* ROOM ON TRIP 1 (w2.136.0, Asim, 19 Dec 2026): after passengers were
       told, seats given up on Trip 1 make room for a Trip 2 stop. Before
       Trip 1 starts it moves by itself; after, the coordinators are told
       once per stop, so one can ring the passengers and tap To Trip 1. */
    if (rec.told && !phase.t1Ended && !phase.t2 && rec.seats) {
      try { n += await splitRoomAlert(env, key, route, rec, raw, phase); } catch (e) {}
    }
    if (!rec.told && (now >= cut + SPLIT_TELL_MIN * 60000 || phase.t1)) {
      const cn0 = bookingCounts(await liveBookings(env, key));
      rec = await splitPatch(env, key, route, { told: now, t2Seen: (rec.t2 || []).filter((id) => (Number(cn0[id]) || 0) > 0) });
      n += await splitTellPassengers(env, key, route, rec);
    }
    if (phase.t1Ended && !phase.t2 && !rec.reminded && now >= phase.t1Ended + SPLIT_REMIND_MIN * 60000) {
      rec = await splitPatch(env, key, route, { reminded: now });
      await splitRemind(env, key, route, rec, raw, rotaRow);
      n++;
    }
  }
  return n;
}

/* A SECOND TRIP CALLED OFF AFTER 07:00 (w2.133.0). At 07:00 "Your bus
   today" went to the route's Trip 1 stops only, Trip 2's told with it from w2.135.0.
   Once the route is one trip again before its passengers were told, the
   stops that missed it get it now, with the route's own tag, so a phone that
   had it already is not woken twice. Once per change. */
async function splitOffMorning(env, key, route, rec, raw) {
  if (!rec || rec.told || rec.mornFix === (Number(rec.again) || 0) + "|" + (rec.stopped ? 1 : 0)) return 0;
  if (!rec.stopped && !(Number(rec.again) > 0)) return 0;
  let morning = null;
  try { morning = await cacheGet(env, "morning_done"); } catch (e) {}
  if (!(morning && morning.key === key)) return 0;
  /* After the day's plan for the route is made (the next minute), so the
     time said is the planned one; a stop the plan has already told of a new
     time ("New time today") is not told again. */
  let plan = null;
  try { plan = await dayPlanDay(env, key); } catch (e) {}
  if (!(plan && plan[route])) return 0;
  const rules = await passengerRules(env);
  let n = 0;
  if (rules.morningMessage) {
    const ids = rec.stopped ? (rec.t2 || []) : (rec.wasT2 || []);
    const all = pickupsAndArrivals(await getStops(env, key));
    for (const s of all.filter((x) => x.route === route && ids.indexOf(x.id) !== -1 &&
                                      !(x.planned && x.ttTime && x.time !== x.ttTime))) {
      try { n += await wake(env, await subsAtStop(env, key, s.id), "morn|" + key + "|" + route, { route, stop: s.stop }); } catch (e) {}
    }
  }
  await splitPatch(env, key, route, { mornFix: (Number(rec.again) || 0) + "|" + (rec.stopped ? 1 : 0) });
  return n;
}

/* What the apps are told about a route's split today, or null. */
async function splitView(env, key, route, raw) {
  const day = await splitDay(env, key);
  const rec = day && day[route];
  if (!rec || rec.none) return null;
  const phase = await splitPhase(env, key, route);
  const counts = bookingCounts(await liveBookings(env, key));
  const list = stopsOnRoute(raw, route).filter((s) => !s.depart && !s.arrival);
  const one = (ids) => list.filter((s) => ids.indexOf(s.id) !== -1)
    .map((s) => ({ id: s.id, stop: s.stop, booked: Number(counts[s.id]) || 0, time: s.time,
                   at: (rec.times || {})[s.id] || "", moved: !!(s.movedFrom || (rec.movedIn || {})[s.id]) }));
  const cut = cutoffMs(key);
  return {
    route, on: splitOn(rec), stopped: rec.stopped || null, seats: rec.seats || 0,
    trip1: one(rec.t1 || []), trip2: one(rec.t2 || []),
    b1: rec.b1 || 0, b2: rec.b2 || 0, dep: rec.dep || "", arr: rec.arr || "",
    told: !!rec.told, tellAt: hhmmOf(cut + SPLIT_TELL_MIN * 60000),
    leg: phase.t1Ended ? 2 : 1, t1Started: !!phase.t1, t1Ended: phase.t1Ended || 0, t2Started: !!phase.t2,
    ready: splitOn(rec) && !!phase.t1Ended && !phase.t2,
    mayChange: !rec.told && Date.now() < cut + SPLIT_TELL_MIN * 60000 && !phase.t1,
    /* To Trip 1 after 07:00 (w2.136.0) while Trip 1 is not over. */
    mayPull: splitOn(rec) && (!!rec.told || Date.now() >= cut + SPLIT_TELL_MIN * 60000) && !phase.t1Ended
  };
}

/* A coordinator: no second trip, split again, or a stop to the other trip.
   Until passengers are told at 07:00 and before Trip 1 has started. */
async function actTripSplit(env, me, act) {
  const key = runSunday();
  if (key !== londonKey(new Date())) return { ok: false, error: "Only today's runs can be split." };
  const route = String(act.route || "").trim();
  if (route !== "North" && route !== "South") return { ok: false, error: "Pick North or South." };
  const day = await splitDay(env, key);
  const rec = day && day[route];
  if (!rec || rec.none) return { ok: false, error: route + " has one trip today." };
  const cut = cutoffMs(key);
  const late = rec.told || Date.now() >= cut + SPLIT_TELL_MIN * 60000;
  if (late && !(String(act.op || "") === "move" && (rec.t2 || []).indexOf(String(act.stopId || "").toUpperCase().trim()) !== -1)) {
    return { ok: false, error: "Passengers were told at " + hhmmOf(cut + SPLIT_TELL_MIN * 60000) + "." };
  }
  if (late) return splitPullToTrip1(env, me, key, route, rec, String(act.stopId || "").toUpperCase().trim());
  const phase = await splitPhase(env, key, route);
  if (phase.t1) return { ok: false, error: "The " + route + " run has started." };
  const raw = await getStops(env, key, { noSplit: true });
  const counts = bookingCounts(await liveBookings(env, key));
  const op = String(act.op || "");
  let next = null, words = "";
  if (op === "stop") {
    if (rec.stopped) return { ok: false, error: route + " has one trip today already." };
    next = Object.assign({}, rec, { stopped: { by: me.name, at: Date.now() } });
    words = route + ": One trip.";
  } else if (op === "split") {
    if (!rec.stopped) return { ok: false, error: route + " has a second trip already." };
    next = Object.assign({}, rec, { stopped: null });
    words = route + ": Two trips. " + splitWords(raw, route, rec, counts);
  } else if (op === "move") {
    const id = String(act.stopId || "").toUpperCase().trim();
    const x = stopsOnRoute(raw, route).find((s) => s.id === id && !s.depart && !s.arrival);
    if (!x) return { ok: false, error: "That stop is not on " + route + " today." };
    if (x.movedFrom || (rec.movedIn || {})[id]) return { ok: false, error: x.stop + " was moved. Put it back, then move it again." };
    const inTwo = (rec.t2 || []).indexOf(id) !== -1;
    const order = stopsOnRoute(raw, route).filter((s) => !s.depart && !s.arrival).map((s) => s.id);
    const t2 = inTwo ? rec.t2.filter((y) => y !== id) : (rec.t2 || []).concat([id]);
    const t1 = order.filter((y) => t2.indexOf(y) === -1);
    const t2o = order.filter((y) => t2.indexOf(y) !== -1);
    let b1 = 0, b2 = 0;
    for (const y of t1) b1 += Number(counts[y]) || 0;
    for (const y of t2o) b2 += Number(counts[y]) || 0;
    if (!b1 || !b2) return { ok: false, error: "Each trip needs a booked stop. Use One trip instead." };
    next = Object.assign({}, rec, { t1, t2: t2o, b1, b2, times: {}, legsAt: 0,
                                    moves: (rec.moves || []).concat([{ id, to: inTwo ? 1 : 2, by: me.name, at: Date.now() }]) });
    words = route + ": " + x.stop + " to Trip " + (inTwo ? 1 : 2) + ". " + splitWords(raw, route, next, counts);
  } else {
    return { ok: false, error: "unknown op" };
  }
  let rotaRow = null;
  try { rotaRow = await getRotaRow(env, key); } catch (e) {}
  const driver = await splitDriver(env, key, route, rotaRow);
  return { ok: true, sunday: key, local: op === "stop" ? "one trip" : op === "split" ? "split" : "moved",
           body: { route, op, stopId: act.stopId || "" }, words, tell: driver ? [driver] : [],
           after: async () => { await splitPatch(env, key, route, () => next); return 0; } };
}

/* The seats of the bus on the route now, so a bus swapped after 06:01 counts
   (w2.137.0); the split's own figure if the bus is not known. */
async function splitSeatsNow(env, key, route, rec) {
  try {
    let rotaRow = null;
    try { rotaRow = await getRotaRow(env, key); } catch (e) {}
    const bus = await busFor(env, key, route, await getBuses(env), rotaRow);
    if (Number(bus && bus.seats) > 0) return Number(bus.seats);
  } catch (e) {}
  return Number(rec.seats) || 0;
}

/* TRIP 1 NEVER OVER ITS SEATS (w2.138.0, Asim, 19 Dec 2026): once Trip 2's
   passengers have been told (07:00), the split stands, so a coordinator's
   booking at a Trip 1 stop that would take Trip 1 over the bus's seats is
   refused. Before 07:00 the split is worked out again instead. Returns the
   refusal, or "". */
/* A LATE CALLER AT A FULL TRIP 1 STOP RIDES TRIP 2 (w2.142.0, Asim, 20 Dec
   2026: "if someone calls and says, please, I want to follow ... you're on
   the second trip"). A coordinator booking at a Trip 1 stop that Trip 1 has
   no seats for, after passengers were told and before Trip 2 starts, goes on
   Trip 2: Trip 2 calls at that stop as well, as a stop of its own,
   "N06-2", the same kerb, name and pin, listed and timed like any Trip 2
   stop. rec.extra keeps the base ids; getStops lays the extra stops in. */
const SPLIT_EXTRA = "-2";
function applySplitExtras(list, route, rec) {
  const extra = rec.extra || [];
  if (!extra.length) return list;
  const out = [];
  for (const s of list) {
    out.push(s);
    if (s.route === route && !s.arrival && !s.depart && extra.indexOf(s.id) !== -1 &&
        !list.some((y) => y.id === s.id + SPLIT_EXTRA)) {
      out.push(Object.assign({}, s, { id: s.id + SPLIT_EXTRA, extraOf: s.id }));
    }
  }
  return out;
}
async function applySplitExtrasFor(env, key, list) {
  const day = await splitDay(env, key);
  if (!day) return list;
  let out = list;
  for (const route of Object.keys(day)) if (splitOn(day[route])) out = applySplitExtras(out, route, day[route]);
  return out;
}
async function splitLateToTrip2(env, key, stop) {
  if (!stop || stop.extraOf) return null;
  const route = baseRoute(stop.route);
  const rec = await splitActive(env, key, route);
  if (!rec || !rec.told) return null;
  const phase = await splitPhase(env, key, route);
  if (phase.t2) return null;
  const id = stop.id + SPLIT_EXTRA;
  await splitPatch(env, key, route, (r) => {
    const x = Object.assign({}, r || {});
    x.extra = (x.extra || []).filter((y) => y !== stop.id).concat([stop.id]);
    if ((x.t2 || []).indexOf(id) === -1) x.t2 = (x.t2 || []).concat([id]);
    return x;
  });
  const all = await getStops(env, key);
  const x = all.find((s) => s.id === id && !s.arrival) || null;
  /* Filed under the route itself, as every Trip 2 booking is (w2.138.0). */
  return x ? Object.assign({}, x, { route: route }) : null;
}

/* A LATE CALLER ON A ONE-TRIP SUNDAY (w2.144.0, Asim, 20 Dec 2026). After
   07:00, before the run starts, a coordinator booking that takes the bus over
   its seats makes a Trip 2 for that caller alone: Trip 1 keeps every stop as
   everybody was told at 07:00, and Trip 2 calls at the caller's stop
   ("N06-2"). Nobody already told is moved. Coordinators and the driver get
   "North: Two trips" once. */
async function splitLateOneTrip(env, key, stop, seats, bookingId) {
  if (!stop || stop.extraOf) return null;
  const route = baseRoute(stop.route);
  if (Date.now() < cutoffMs(key) + SPLIT_TELL_MIN * 60000) return null;
  if (await splitActive(env, key, route)) return null;
  const phase = await splitPhase(env, key, route);
  if (phase.t1) return null;
  const cap = await splitSeatsNow(env, key, route, {});
  if (!cap) return null;
  let booked = 0;
  for (const b of await liveBookings(env, key)) {
    if (bookingId && Number(b.row) === Number(bookingId)) continue;
    if (baseRoute(b.route) === route) booked += Number(b.seats) || 0;
  }
  if (booked + seats <= cap) return null;
  const raw = await getStops(env, key, { noSplit: true });
  const t1 = stopsOnRoute(raw, route).filter((s) => !s.depart && !s.arrival && !s.extraOf).map((s) => s.id);
  const id = stop.id + SPLIT_EXTRA;
  const now = Date.now();
  await splitPatch(env, key, route, () => ({
    at: now, seats: cap, booked: booked + seats, t1, t2: [id], extra: [stop.id], b1: booked, b2: seats,
    stopped: null, moves: [], told: now, reminded: 0, frozen: 0, times: {}, dep: "", arr: "", legs: {}, legsAt: 0,
    lateOnly: true, lateTold: 0 }));
  /* Told on the next minute's sweep, once the seat is written and Trip 2
     has its time. */
  const all = await getStops(env, key);
  const x = all.find((s) => s.id === id && !s.arrival) || null;
  return x ? Object.assign({}, x, { route: route }) : null;
}

async function splitTrip1Full(env, key, stop, seats, bookingId) {
  const route = baseRoute(stop.route);
  const rec = await splitActive(env, key, route);
  if (!rec || !rec.told || (rec.t1 || []).indexOf(stop.id) === -1) return "";
  const phase = await splitPhase(env, key, route);
  if (phase.t1Ended) return "";
  let b1 = 0;
  for (const b of await liveBookings(env, key)) {
    if (bookingId && Number(b.row) === Number(bookingId)) continue;
    if ((rec.t1 || []).indexOf(b.stopId) !== -1) b1 += Number(b.seats) || 0;
  }
  const cap = await splitSeatsNow(env, key, route, rec);
  if (!cap || b1 + seats <= cap) return "";
  const left = Math.max(0, cap - b1);
  return "Trip 1: " + left + (left === 1 ? " seat" : " seats") + " left.";
}

async function splitRoomAlert(env, key, route, rec, raw, phase) {
  const rows = await liveBookings(env, key);
  const counts = bookingCounts(rows);
  let b1 = 0;
  for (const y of rec.t1 || []) b1 += Number(counts[y]) || 0;
  const seats = await splitSeatsNow(env, key, route, rec);
  const free = seats - b1;
  if (free <= 0) return 0;
  const order = stopsOnRoute(raw, route).filter((s) => !s.depart && !s.arrival);
  let t = null;
  if (phase.t1) { try { t = await tripState(env, key, route + "~1"); } catch (e) {} }
  const t2 = new Set(rec.t2 || []);
  /* First booked first (w2.148.0), as the split itself. */
  const first = bookingFirst(rows);
  const rk = (id) => first[id] === undefined ? Infinity : first[id];
  const look = order.map((x, i) => i).sort((p, q) => (rk(order[p].id) - rk(order[q].id)) || (p - q));
  for (const i of look) {
    const x = order[i];
    const c = Number(counts[x.id]) || 0;
    if (!t2.has(x.id) || !c || c > free || (rec.movedIn || {})[x.id] || x.movedFrom) continue;
    /* A late caller's extra call goes back onto its Trip 1 stop (w2.149.0). */
    const xi = x.extraOf ? order.findIndex((y) => y.id === x.extraOf) : i;
    if (t && order.slice(xi < 0 ? i : xi).some((y) => t.served && t.served[y.id])) continue;
    /* BEFORE TRIP 1 LEAVES CHURCH IT MOVES BY ITSELF (Asim, 19 Dec 2026:
       seamless, not bureaucracy). The time comes earlier, so only while
       there is notice; passengers, driver and coordinators told once. */
    /* Only until 15 minutes before Trip 1 is due to leave Church
       (w2.137.0): a Start trip tapped with no signal reaches the server
       late, and the moved stop would not be on the Driver App's list. */
    const depS = departStopFor(raw, route);
    const depM = depS ? londonMoment(key, depS.time) : null;
    if (!phase.t1 && depM && Date.now() < depM.getTime() - 15 * 60000) {
      const r = await splitPullToTrip1(env, { name: "" }, key, route, rec, x.id);
      if (!r || !r.ok) return 0;
      await r.after();
      await trail(env, { once: "p|splitauto|" + key + "|" + route + "|" + x.id, plain: true, kind: "split",
                         title: route + ": " + x.stop + " to Trip 1", body: r.words.replace(/^[^:]+: [^.]+ to Trip 1\. ?/, "") || "One trip.",
                         not: r.tell || [] });
      if ((r.tell || []).length) {
        try { await tellDriversEach(env, { name: "" }, [{ name: r.tell[0], title: route + ": " + x.stop + " to Trip 1", body: r.words.replace(/^[^:]+: [^.]+ to Trip 1\. ?/, "") || "One trip." }], "split"); } catch (e) {}
      }
      return 1;
    }
    const r = await trail(env, { once: "p|splitroom|" + key + "|" + route + "|" + x.id, plain: true, kind: "split",
                                 title: route + ": Trip 1 has " + free + (free === 1 ? " seat" : " seats"),
                                 body: x.stop + " " + c + ". To Trip 1 on the Sunday card." });
    return r ? 1 : 0;
  }
  return 0;
}

/* TO TRIP 1 AFTER 07:00 (w2.136.0, audit 19 Dec 2026, Asim said go): seats
   given up on Trip 1 after passengers were told. A coordinator moves a
   Trip 2 stop onto Trip 1 while Trip 1 has not gone past it and it fits;
   its passengers are told once. With nobody left on Trip 2, one trip. */
async function splitPullToTrip1(env, me, key, route, rec, id) {
  if (!splitOn(rec)) return { ok: false, error: route + " has one trip today." };
  const raw = await getStops(env, key, { noSplit: true });
  const order = stopsOnRoute(raw, route).filter((s) => !s.depart && !s.arrival);
  const x = order.find((s) => s.id === id) || null;
  if (!x) return { ok: false, error: "That stop is not on " + route + " today." };
  if (x.movedFrom || (rec.movedIn || {})[id]) return { ok: false, error: x.stop + " was moved. Put it back, then move it again." };
  /* A late caller's Trip 2 call at a Trip 1 stop (w2.149.0, audit 20 Dec
     2026): to Trip 1 means the seats join that stop's Trip 1 booking. */
  const base = x.extraOf ? order.find((s) => s.id === x.extraOf) || null : null;
  if (x.extraOf && !base) return { ok: false, error: "That stop is not on " + route + " today." };
  const phase = await splitPhase(env, key, route);
  if (phase.t1Ended) return { ok: false, error: "Trip 1 on " + route + " is over." };
  if (phase.t1) {
    let t = null;
    try { t = await tripState(env, key, route + "~1"); } catch (e) {}
    const at = order.findIndex((s) => s.id === (base ? base.id : id));
    const gone = order.slice(at).some((s) => t && t.served && t.served[s.id]);
    if (gone) return { ok: false, error: "Trip 1 has gone past " + x.stop + "." };
  }
  const counts = bookingCounts(await liveBookings(env, key));
  const n = Number(counts[id]) || 0;
  const t2 = (rec.t2 || []).filter((y) => y !== id);
  const t1 = order.map((s) => s.id).filter((y) => t2.indexOf(y) === -1 && !order.some((z) => z.id === y && z.extraOf));
  let b1 = base ? n : 0, b2 = 0;
  for (const y of t1) b1 += Number(counts[y]) || 0;
  for (const y of t2) b2 += Number(counts[y]) || 0;
  const seatsNow = await splitSeatsNow(env, key, route, rec);
  if (seatsNow && b1 > seatsNow) {
    const left = Math.max(0, seatsNow - (b1 - n));
    return { ok: false, error: "Trip 1: " + left + (left === 1 ? " seat" : " seats") + " left, " + x.stop + " has " + n + "." };
  }
  const empty = !b2;
  const next = Object.assign({}, rec, { t1, t2, b1, b2, times: {}, legsAt: 0,
                                        moves: (rec.moves || []).concat([{ id, to: 1, by: me.name, at: Date.now() }]) },
                             base ? { extra: (rec.extra || []).filter((y) => y !== base.id) } : {},
                             empty ? { stopped: { by: me.name, at: Date.now(), empty: true } } : {});
  const words = route + ": " + x.stop + " to Trip 1." + (empty ? " One trip." : " " + splitWords(raw, route, next, counts));
  let rotaRow = null;
  try { rotaRow = await getRotaRow(env, key); } catch (e) {}
  const driver = await splitDriver(env, key, route, rotaRow);
  return { ok: true, sunday: key, local: "moved", body: { route, op: "move", stopId: id }, words, tell: driver ? [driver] : [],
           after: async () => {
             const moving = (await liveBookings(env, key)).filter((b) => b.stopId === id && b.seats > 0);
             if (base) {
               await env.DB.prepare(
                 "UPDATE bookings SET route=?, stop_id=?, stop=?, synced=0 WHERE sunday=? AND stop_id=? AND lower(status)<>'cancelled'")
                 .bind(route, base.id, base.stop, key, id).run();
             }
             await splitPatch(env, key, route, () => next);
             const done = {};
             const to = base || x;
             for (const b of moving) {
               if (!b.pid || done[b.pid]) continue;
               done[b.pid] = 1;
               try {
                 /* The same words as any new stop time: no reason given. */
                 await tellBookingPhones(env, b.pid, "trip1-" + key + "-" + to.id, "New time at " + to.stop,
                                         shortDay(key) + ": " + to.time + ", first trip.", "");
               } catch (e) {}
             }
             return 0;
           } };
}

/* A stop moved onto a split route goes into the trip picked; one moved off it
   comes out. Trip 2's times are worked out again at once. Returns, for a stop
   on Trip 2, whether its passengers are told now (after 07:00) and its time. */
function splitCount(rec, counts) {
  let b1 = 0, b2 = 0;
  for (const y of rec.t1 || []) b1 += Number(counts[y]) || 0;
  for (const y of rec.t2 || []) b2 += Number(counts[y]) || 0;
  return { b1, b2 };
}
async function splitStopMoved(env, key, x, from, to, trip, home) {
  const counts = bookingCounts(await liveBookings(env, key));
  const day = await splitDay(env, key);
  if (day && day[from] && !day[from].none) {
    await splitPatch(env, key, from, (old) => {
      if (!old) return old;
      const n = Object.assign({}, old, { t1: (old.t1 || []).filter((y) => y !== x.id), t2: (old.t2 || []).filter((y) => y !== x.id), legsAt: 0 });
      if (n.movedIn) { n.movedIn = Object.assign({}, n.movedIn); delete n.movedIn[x.id]; }
      return Object.assign(n, splitCount(n, counts));
    });
  }
  if (!trip) return null;
  const raw = await getStops(env, key, { noSplit: true });
  const order = stopsOnRoute(raw, to).filter((s) => !s.depart && !s.arrival).map((s) => s.id);
  let rec = await splitPatch(env, key, to, (old) => {
    if (!old) return old;
    const t2 = (old.t2 || []).filter((y) => y !== x.id);
    if (trip === 2) t2.push(x.id);
    const n = Object.assign({}, old, { t1: order.filter((y) => t2.indexOf(y) === -1), t2: order.filter((y) => t2.indexOf(y) !== -1), legsAt: 0 });
    n.movedIn = Object.assign({}, old.movedIn || {});
    if (trip === 2) n.movedIn[x.id] = { stop: x.stop, home: home || "" };
    else delete n.movedIn[x.id];
    return Object.assign(n, splitCount(n, counts));
  });
  if (trip !== 2 || !rec) return null;
  const phase = await splitPhase(env, key, to);
  const est = await splitTimes(env, key, to, rec, phase, rec.legs || {});
  if (est) {
    rec = await splitPatch(env, key, to, phase.t2
      ? { times: Object.assign({}, rec.times || {}, { [x.id]: est.times[x.id] }) }
      : { times: est.times, dep: est.dep, arr: est.arr });
  }
  return { told: !!rec.told, when: (rec.times || {})[x.id] || "" };
}
function splitMovedBody(day, route, when, home) {
  return day + ": the " + route + " bus picks you up on its second trip" + (when ? ", about " + when : "") + "." +
         (home ? " After service, the " + home + " bus home." : "");
}

/* ---- THE DAY'S PLAN FROM BOOKED STOPS, from w2.127.0 -----------------------

   Asim, 13 Dec 2026: bookings close at 06:00, and then the morning is planned
   on the stops somebody booked. The last booked stop keeps its timetable time.
   Each booked stop before it is worked back from the next one: Google's drive
   time between them (the sheet's routeLeg, the same as the live estimate),
   less its own stand (dwellAt). No stop is ever earlier than its timetable
   time, only the same or later. Leaving Church is worked back from the first
   booked stop the same way, never earlier than the Depart row.

   Laid over the timetable in getStops for that Sunday and route, so the
   "Your bus today" message at 07:00, the estimates, the Driver App, the
   leave-Church alerts and the vehicle check all follow it. A stop nobody
   booked takes the later of its own time and the planned stop before it.

   Kept in settings "day_plan" as { sunday: { route: rec } }. Worked out
   again each minute until the run starts, when the booked stops change (a
   coordinator booking after 06:00). After 07:00 a stop whose time changed
   is told once, and the driver once. Not on a route split into two trips,
   which has its own times. */
const DAY_PLAN_KEY = "day_plan";
/* TIME IN HAND, from w2.132.0 (audit 14 Dec 2026, Asim said go): Google's
   drive times run short of the bus. On 13 Dec both runs left Church on or
   ahead of the plan and still came in late: North took 32 min from Church to
   Wilburn Street against a plan of 22, South 33 to St Andrew against 18. So
   each leg is Google's time half as long again, plus a minute, before the
   stop's own stand. Sized on that day: North would have had 35 min, South 29. */
const DAY_PLAN_DRIVE_X = 1.5;
const DAY_PLAN_LEG_PAD_S = 60;
const DAY_PLAN_KEEP_WEEKS = 8;
const DAY_PLAN_LEGS_RETRY_MS = 10 * 60000;

async function dayPlanAll(env) {
  const v = await cacheGet(env, DAY_PLAN_KEY);
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

async function dayPlanDay(env, key) {
  const all = await dayPlanAll(env);
  return all[key] && typeof all[key] === "object" ? all[key] : null;
}

async function dayPlanPut(env, key, route, rec) {
  const all = await dayPlanAll(env);
  const keep = keyAddWeeks(runSunday(), -DAY_PLAN_KEEP_WEEKS);
  for (const k of Object.keys(all)) if (k < keep) delete all[k];
  all[key] = Object.assign({}, all[key] || {});
  if (rec) all[key][route] = rec; else delete all[key][route];
  await cachePut(env, DAY_PLAN_KEY, all).run();
  return rec;
}

/* A special's plan moved by its new time at Church (w2.209.0), or dropped. */
async function dayPlanShift(env, key, by) {
  const day = await dayPlanDay(env, key);
  if (!day || !by || isNaN(by)) return;
  const mv = (t) => (/^\d{1,2}:\d{2}$/.test(String(t || "")) ? minHHMM(hhmmMin(t) + by) : t);
  const mvAll = (o) => { const x = {}; for (const k of Object.keys(o || {})) x[k] = mv(o[k]); return x; };
  for (const route of Object.keys(day)) {
    const rec = day[route];
    if (!rec || rec.frozen) continue;
    await dayPlanPut(env, key, route, Object.assign({}, rec, { times: mvAll(rec.times), told: mvAll(rec.told), dep: mv(rec.dep), sig: "",
      /* What the driver was told moves too: the save tells him itself. */
      driverTold: String(rec.driverTold || "").replace(/\b\d{2}:\d{2}\b/g, mv) }));
  }
}
async function dayPlanDrop(env, key) {
  const all = await dayPlanAll(env);
  if (!all[key]) return;
  delete all[key];
  await cachePut(env, DAY_PLAN_KEY, all).run();
}

const dayPlanOn = (rec) => !!(rec && rec.times && Object.keys(rec.times).length);

/* The plan laid over the list: planned stops carry planned:true and their
   timetable time as ttTime. */
function applyDayPlan(list, route, rec) {
  if (!dayPlanOn(rec)) return list;
  const times = rec.times || {};
  return list.map((s) => {
    if (s.route !== route) return s;
    /* The shelf's stops (Driver App) name the row by type. */
    const dep = s.depart || /^depart/i.test(String(s.type || ""));
    const arr = s.arrival || /^arriv/i.test(String(s.type || ""));
    if (dep) return rec.dep ? Object.assign({}, s, { time: rec.dep, ttTime: s.time, planned: true }) : s;
    if (arr) return s;
    return times[s.id] ? Object.assign({}, s, { time: times[s.id], ttTime: s.time, planned: true }) : s;
  });
}

async function applyDayPlansFor(env, key, list) {
  const day = await dayPlanDay(env, key);
  if (!day) return list;
  let out = list;
  for (const route of Object.keys(day)) out = applyDayPlan(out, route, day[route]);
  return out;
}

/* The pickups somebody booked on the route, in run order, and the Church. */
function dayPlanChain(line, booked) {
  const church = line.find((s) => s.arrival) || null;
  const called = line.filter((s) => !s.depart && !s.arrival && booked.has(String(s.id)));
  return { church, called };
}

/* Google's drive times for church > first > ... > last, by liveLegKey. */
async function dayPlanLegs(env, key, chain) {
  const steps = [];
  const pts = [chain.church].concat(chain.called);
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    if (!a || !b || !hasPin(a) || !hasPin(b)) continue;
    const at = londonMoment(key, b.time);
    steps.push({ key: liveLegKey(a, b), from: { lat: a.lat, lng: a.lng }, to: { lat: b.lat, lng: b.lng },
                 depart: at ? at.getTime() - 15 * 60000 : Date.now() + 60000 });
  }
  const legs = {};
  let ok = true;
  for (let i = 0; i < steps.length; i += 7) {
    const part = steps.slice(i, i + 7);
    let got = null;
    try {
      got = await sheetAsk(env, { action: "route", from: part[0].from, to: part[0].to, depart: part[0].depart,
                                  legs: part.slice(1) }, LIVE_ROUTE_MS);
    } catch (e) { got = null; }
    if (got && got.ok === true && got.next && Number(got.next.sec) >= 0) {
      legs[part[0].key] = Number(got.next.sec);
      const back = got.legs && typeof got.legs === "object" ? got.legs : {};
      for (const k of Object.keys(back)) if (back[k] && Number(back[k].sec) >= 0) legs[k] = Number(back[k].sec);
    }
    for (const s of part) if (!(s.key in legs)) ok = false;
  }
  return { legs, ok };
}

/* The plan itself, from the timetable, the booked stops and the legs. Pure. */
function dayPlanTimes(key, line, booked, legs, set, floor) {
  const { church, called } = dayPlanChain(line, booked);
  const dep = line.find((s) => s.depart) || null;
  if (!called.length) return null;
  const tt = (s) => { const m = londonMoment(key, s.time); return m ? m.getTime() : null; };
  /* NEVER EARLIER THAN SAID (w2.136.0, audit 19 Dec 2026, Asim said go):
     once a time has gone out, a stop's time and leaving Church only ever
     move later. floor = { stops: { id: "HH:MM" }, dep: "HH:MM" }. */
  const fl = (id) => { const h = floor && floor.stops && floor.stops[id]; const m = h ? londonMoment(key, h) : null; return m ? m.getTime() : 0; };
  const depFl = (() => { const m = floor && floor.dep ? londonMoment(key, floor.dep) : null; return m ? m.getTime() : 0; })();
  /* Seconds from a to b: Google's, else the straight-line estimate, else
     null; with the time in hand (w2.132.0) on top. */
  const drive = (a, b) => {
    let g = legs[liveLegKey(a, b)];
    if (!(typeof g === "number" && g >= 0)) {
      const d = driveMinutes(a, b, set);
      g = d > 0 ? d * 60 : null;
    }
    return g === null ? null : g * DAY_PLAN_DRIVE_X + DAY_PLAN_LEG_PAD_S;
  };
  const at = {};
  const last = called[called.length - 1];
  if (tt(last) === null) return null;
  at[last.id] = Math.max(tt(last), fl(last.id));
  for (let i = called.length - 2; i >= 0; i--) {
    const a = called[i], b = called[i + 1];
    const own = tt(a);
    if (own === null) return null;
    const g = drive(a, b);
    const back = g === null ? own : at[b.id] - (g + dwellAt(set, a)) * 1000;
    /* Rounded down to the minute, then never earlier than the timetable. */
    at[a.id] = Math.max(own, fl(a.id), Math.floor(back / 60000) * 60000);
  }
  let depAt = null;
  if (dep && tt(dep) !== null) {
    const first = called[0];
    const g = church ? drive(church, first) : null;
    depAt = g === null ? tt(dep) : Math.max(tt(dep), Math.floor((at[first.id] - g * 1000) / 60000) * 60000);
    if (depFl) depAt = Math.max(depAt, depFl);
  }
  const times = {};
  let prev = depAt;
  for (const s of line) {
    if (s.depart || s.arrival) continue;
    if (s.id in at) { prev = at[s.id]; times[s.id] = hhmmOf(at[s.id]); continue; }
    const own = tt(s);
    if (own === null) continue;
    const t = prev !== null ? Math.max(own, prev) : own;
    if (t !== own) times[s.id] = hhmmOf(t);
  }
  /* Only what moved: a stop at its own time is left as the timetable has it. */
  const out = {};
  for (const id of Object.keys(times)) {
    const s = line.find((x) => x.id === id);
    if (s && (s.id in at || times[id] !== s.time)) out[id] = times[id];
  }
  return { times: out, dep: depAt !== null ? hhmmOf(depAt) : "", called: called.map((s) => s.id) };
}

/* The words for the driver: leave Church, then each booked stop and time. */
function dayPlanDriverBody(line, rec) {
  const parts = [];
  for (const id of rec.called || []) {
    const s = line.find((x) => x.id === id);
    if (s) parts.push(s.stop + " " + ((rec.times || {})[id] || s.time));
  }
  return parts.join(", ") + ".";
}

/* Every minute on a Sunday from 06:01 until each route's run starts. */
async function sweepDayPlan(env) {
  let n = 0;
  try { n += await sweepSundayPlan(env); } catch (e) {}
  try { n += await sweepSpecialPlans(env); } catch (e) {}
  return n;
}
async function sweepSundayPlan(env) {
  const now = Date.now();
  const key = londonKey(new Date(now));
  if (londonParts(new Date(now)).dow !== 0 || key !== runSunday()) return 0;
  const cut = cutoffMs(key);
  if (!cut || now < cut + 60000) return 0;
  const backstop = londonMoment(key, p2(RUN_BACKSTOP_HOUR) + ":" + p2(RUN_BACKSTOP_MIN));
  if (backstop && now >= backstop.getTime()) return 0;

  const raw = await getStops(env, key, { noSplit: true, noPlan: true });
  let rotaRow = null;
  try { rotaRow = await getRotaRow(env, key); } catch (e) {}
  let morning = null;
  try { morning = await cacheGet(env, "morning_done"); } catch (e) {}
  const told = !!(morning && morning.key === key);
  return await planRoutes(env, key, raw, rotaRow, told);
}

/* A SPECIAL EVENT'S PLAN (w2.209.0, Asim 29 Dec 2026: "the driver should
   know when to depart from Church"). As a Sunday's, on the night's own times
   and booked stops: every minute from bookings closing until each route's
   run starts. "Your bus tonight" and "You are driving tonight" carry it
   (planEnsure); after them a stop whose time changed is told once, and the
   driver once. Not for a journey, which has no pickups. */
async function sweepSpecialPlans(env, only) {
  const now = Date.now();
  let n = 0;
  for (const sp of specialsOpen()) {
    if (only && sp.key !== only) continue;
    if (isJourney(sp) || String(sp.status || "") === "Cancelled/declined") continue;
    const close = specialCloseAt(sp), end = specialEnd(sp);
    if (!close || now < close.getTime() || (end && now >= end.getTime())) continue;
    const raw = await nightStops(env, sp, { noPlan: true });
    let rotaRow = null;
    try { rotaRow = await getRotaRow(env, sp.key); } catch (e) {}
    let told = false;
    try { told = !!(await env.DB.prepare("SELECT k FROM settings WHERE k=?").bind("sptonight|" + sp.key).first()); } catch (e) {}
    n += await planRoutes(env, sp.key, raw, rotaRow, told, true);
  }
  return n;
}

/* A special's plan made now when it is not yet, for the messages that
   carry its times ("Your bus tonight", "You are driving tonight"), so they
   never go out ahead of it, whatever order the minute runs in. */
async function planEnsure(env, sp, routes) {
  if (isJourney(sp)) return;
  const day = (await dayPlanDay(env, sp.key)) || {};
  if ((routes || []).every((rt) => !!day[rt])) return;
  try { await sweepSpecialPlans(env, sp.key); } catch (e) {}
}

/* Each route's plan for one day, Sunday or special. told: the day's first
   message (07:00, or "Your bus tonight") has gone. */
async function planRoutes(env, key, raw, rotaRow, told, special) {
  const now = Date.now();
  const day = (await dayPlanDay(env, key)) || {};
  const booked = await bookedStopIds(env, key);
  const set = await etaSettings(env);
  let n = 0;

  for (const route of routeNames(pickupsAndArrivals(raw))) {
    let rec = day[route] || null;
    if (rec && rec.frozen) continue;
    let st = null;
    try { st = await tripState(env, key, route, "latest"); } catch (e) {}
    if (st && st.started) {
      if (rec) await dayPlanPut(env, key, route, Object.assign({}, rec, { frozen: now }));
      continue;
    }
    let split = null;
    try { split = await splitActive(env, key, route); } catch (e) {}
    /* A LATE CALLER'S OWN TRIP 2 (w2.149.0, audit 20 Dec 2026): Trip 1 is the
       whole one-trip morning everybody was told at 07:00, so its plan stays
       as told, frozen; it was dropped, and Trip 1's times went back to the
       timetable with nobody told. */
    if (split && split.lateOnly) {
      if (rec && !rec.frozen) await dayPlanPut(env, key, route, Object.assign({}, rec, { frozen: now }));
      continue;
    }
    /* A route whose passengers were told of two trips keeps its told times
       when it becomes one trip again (w2.136.0): no plan, no new times. */
    if (!split) {
      try { const sd = await splitDay(env, key); if (sd && sd[route] && sd[route].told && !sd[route].lateOnly) split = sd[route]; } catch (e) {}
    }
    /* A special's route called off keeps its plan (w2.209.0): put back on,
       its phones hear "Bus back on" with the times they had, once. */
    if (special && routeCancelled(rotaRow, route) && !split) continue;
    if (routeCancelled(rotaRow, route) || split) {
      if (rec) await dayPlanPut(env, key, route, null);
      continue;
    }
    const line = stopsOnRoute(raw, route);
    const chain = dayPlanChain(line, booked);
    const sig = chain.called.map((s) => s.id + "@" + s.time).join(",");
    const retry = rec && !rec.legsOk && now - (Number(rec.at) || 0) >= DAY_PLAN_LEGS_RETRY_MS;
    if (!rec || rec.sig !== sig || retry) {
      if (!chain.called.length) {
        rec = await dayPlanPut(env, key, route, { sig, at: now, times: {}, dep: "", called: [], legsOk: true,
                                                   told: (rec && rec.told) || {}, driverTold: (rec && rec.driverTold) || "" });
      } else {
        const got = await dayPlanLegs(env, key, chain);
        /* After 07:00, what was said is the floor (w2.136.0). */
        let floor = null;
        if (told && rec) {
          const stops = Object.assign({}, rec.base === "morning" && !rec.toldInit ? rec.times || {} : {}, rec.told || {});
          floor = { stops, dep: rec.dep || "" };
          /* A STOP MOVED IN (w2.157.0, Asim, 27 Dec 2026): leaving Church
             may go earlier for it, even after 07:00; the driver is told. */
          try {
            const mv = (await stopMovesOn(env, key)).filter((m) => m.to === route);
            if (mv.some((m) => chain.called.some((c) => c.id === m.id))) floor.dep = "";
          } catch (e) {}
        }
        const p = dayPlanTimes(key, line, booked, got.legs, set, floor);
        if (!p) continue;
        rec = await dayPlanPut(env, key, route, Object.assign({}, p, {
          sig, at: now, legsOk: got.ok, legs: got.legs,
          told: (rec && rec.told) || {}, driverTold: (rec && rec.driverTold) || "",
          /* A special's route first planned after "Your bus tonight" was
             off then (w2.209.0): its "Bus back on" carries these times. */
          base: rec ? rec.base : (told && !special ? "" : "morning") }));
      }
    }
    if (!told) continue;

    /* After 07:00. A plan made before the morning message went out was
       carried by it; from then on only a stop whose time has changed is
       told, once. A plan first made after it is told against the timetable. */
    const said = Object.assign({}, rec.told || {});
    if (rec.base === "morning" && !rec.toldInit) {
      for (const id of rec.called || []) said[id] = (rec.times || {})[id] || "";
    }
    let changed = false;
    for (const id of rec.called || []) {
      const s = line.find((x) => x.id === id);
      if (!s) continue;
      const now2 = (rec.times || {})[id] || s.time;
      const was = said[id] || s.time;
      if (now2 === was) { said[id] = now2; continue; }
      said[id] = now2;
      changed = true;
      try {
        /* Not to a phone the morning line is about to reach in this same
           minute with the new time in it (a route put back on, w2.199.0). */
        const subs = [];
        for (const sub of await subsAtStop(env, key, id)) {
          if (await morningOwed(env, key, route, sub)) continue;
          /* An event's too (w2.211.0, audit PRs 314-315): a phone still owed
             "Your bus tonight" (booked since, or its push failed) gets it,
             with the new time in it, not "New time at" as well. */
          if (special && (await tonightOwed(env, key, route, sub))) continue;
          subs.push(sub);
        }
        n += await wake(env, subs, "plan|" + key + "|" + id + "|" + now2, { route, stop: s.stop });
      } catch (e) {}
    }
    const dsig = (rec.dep || "") + "|" + (rec.called || []).map((id) => id + "@" + ((rec.times || {})[id] || "")).join(",");
    const depTT = (line.find((s) => s.depart) || {}).time || "";
    const driverDue = rec.called && rec.called.length && rec.driverTold !== dsig &&
                      (rec.base !== "morning" || rec.toldInit) && (changed || rec.driverTold || (rec.dep && rec.dep !== depTT));
    rec = await dayPlanPut(env, key, route, Object.assign({}, rec, { told: said, toldInit: now,
                                                                       driverTold: driverDue ? dsig : (rec.driverTold || (rec.base === "morning" ? dsig : "")) }));
    if (driverDue) {
      const driver = await splitDriver(env, key, route, rotaRow);
      if (driver) {
        try {
          await tellDriversEach(env, { name: "" },
            [{ name: driver, title: route + ": Leave Church " + (rec.dep || depTT), body: dayPlanDriverBody(line, rec) }], "plan", false, true);
          n++;
        } catch (e) {}
      }
    }
  }
  return n;
}

/* ---- A MOVED STOP'S TIME, WORKED OUT, from w2.157.0 -------------------------
   Asim, 27 Dec 2026: "the system should tell the time by itself". Moving a
   pickup to the other route no longer asks for a time. It is worked out the
   way the day plan works (Google's drive time half as long again plus a
   minute, and each stop's stand), on that route's booked stops:
   - before the run: back from the next booked stop after it, or on from the
     one before it when it goes last; leaving Church from the first booked
     stop; Church from leaving Church forward, so a late arrival shows;
   - once the run has started: on from where the bus is (the live estimate of
     the stop before it, else now).
   Google not answering: the straight-line estimate, as the day plan does. */
async function movedStopPlan(env, key, x, to, after, opt) {
  const raw = await getStops(env, key, { noSplit: true, noPlan: true });
  const others = raw.filter((s) => s.id !== x.id);
  const line0 = stopsOnRoute(others, to);
  const dep = line0.find((s) => s.depart) || null;
  const church = line0.find((s) => s.arrival) || null;
  const own = Object.assign({}, x, { route: to, time: dep && dep.time ? dep.time : x.time });
  const line = line0.slice();
  let at = after ? line.findIndex((s) => s.id === after && !s.depart && !s.arrival) : line.findIndex((s) => s.depart);
  line.splice(at + 1, 0, own);
  const booked = await bookedStopIds(env, key);
  booked.add(String(x.id));
  const set = await etaSettings(env);
  const chain = dayPlanChain(line, booked);
  const idx = chain.called.findIndex((s) => s.id === x.id);
  const prev = idx > 0 ? chain.called[idx - 1] : null;
  const nextB = chain.called[idx + 1] || null;
  const tt = (s) => { const m = s && s.time ? londonMoment(key, s.time) : null; return m ? m.getTime() : null; };
  let rec = null;
  try { rec = (await dayPlanDay(env, key) || {})[to] || null; } catch (e) {}
  const planned = (s) => {
    const h = rec && rec.times && rec.times[s.id];
    const m = h ? londonMoment(key, h) : null;
    return m ? m.getTime() : tt(s);
  };
  let got = { legs: {}, ok: false };
  if (!(opt && opt.quick)) { try { got = await dayPlanLegs(env, key, { church, called: chain.called }); } catch (e) {} }
  const legs = got.legs || {};
  const drive = (a, b) => {
    let g = legs[liveLegKey(a, b)];
    if (!(typeof g === "number" && g >= 0)) { const d = driveMinutes(a, b, set); g = d > 0 ? d * 60 : 0; }
    return (g * DAY_PLAN_DRIVE_X + DAY_PLAN_LEG_PAD_S) * 1000;
  };
  const dwell = (s) => dwellAt(set, s) * 1000;
  let st = null;
  try { st = await tripState(env, key, to, "latest"); } catch (e) {}
  const live = !!(st && st.started && !st.ended);
  let t = null, source = got.ok ? "google" : "estimate";
  if (live) {
    const now = Date.now();
    let from = null, fromAt = now;
    if (prev && !(st.served && st.served[prev.id])) {
      let e = null;
      try { e = await stopEtaMs(env, key, to, pickupsAndArrivals(await getStops(env, key)), st, prev.id, booked, set); } catch (er) {}
      if (e !== null && isFinite(e)) { from = prev; fromAt = Math.max(now, e) + dwell(prev); }
    }
    if (!from) {
      const last = line.find((s) => String(s.id) === String(st.lastStopId)) || prev || church;
      from = last;
    }
    t = fromAt + (from ? drive(from, own) : 0);
    source = "live";
  } else if (nextB) {
    t = planned(nextB) - drive(own, nextB) - dwell(own);
    t = Math.floor(t / 60000) * 60000;
  } else {
    const p = prev || church;
    const pAt = prev ? planned(prev) + dwell(prev) : (tt(dep) || Date.now());
    t = Math.ceil((pAt + (p ? drive(p, own) : 0)) / 60000) * 60000;
  }
  if (t === null || !isFinite(t)) return null;
  /* Never before the stop it goes after, booked or not, so the run reads in
     order on every screen. */
  if (!live && after) {
    const af = line.find((s) => s.id === after);
    const am = af ? planned(af) : null;
    if (am !== null && t < am) t = am;
  }
  /* Leaving Church for the run with it, and Church from there. */
  const first = chain.called[0];
  const firstAt = first.id === x.id ? t : planned(first);
  let depAt = church ? firstAt - drive(church, first) : null;
  if (depAt !== null && dep && tt(dep) !== null) depAt = Math.max(tt(dep), Math.floor(depAt / 60000) * 60000);
  if (live) depAt = st.started;
  let run = depAt !== null ? depAt : firstAt;
  let from = church;
  for (const s of chain.called) {
    const want = s.id === x.id ? t : planned(s);
    run = Math.max(run + (from ? drive(from, s) : 0), live ? 0 : want);
    if (s.id === x.id) run = Math.max(run, t);
    run += dwell(s);
    from = s;
  }
  const churchAt = church ? run + drive(from, church) : null;
  const due = church ? tt(church) : null;
  return {
    ok: true, stopId: x.id, to, after: after || "", time: hhmmOf(t), source,
    dep: depAt !== null ? hhmmOf(depAt) : "", live,
    church: churchAt !== null ? hhmmOf(churchAt) : "", due: church ? church.time : "", churchMs: churchAt,
    late: !!(churchAt !== null && due !== null && churchAt > due + 60000)
  };
}

async function coordMoveTime(env, body) {
  const key = runSunday();
  const id = String(body.stopId || "").toUpperCase().trim();
  const raw = await getStopsRaw(env);
  const x = raw.find((s) => s.id.toUpperCase() === id && !s.depart && !s.arrival) || null;
  if (!x) return { ok: false, error: (id || "That stop") + " is not a pickup on the live server." };
  const to = otherRoute(x.route);
  const after = String(body.after || "").toUpperCase().trim();
  const p = await movedStopPlan(env, key, x, to, after);
  return p || { ok: false, error: "No time could be worked out. Type one." };
}

async function actStopMove(env, me, act) {
  const key = runSunday();
  const back = act.op === "back";
  const id = String(act.stopId || "").toUpperCase().trim();
  const raw = await getStopsRaw(env);
  const x = raw.find((s) => s.id.toUpperCase() === id && !s.depart && !s.arrival) || null;
  if (!x) return { ok: false, error: (id || "That stop") + " is not a pickup on the live server." };
  const all = await stopMovesAll(env);
  const had = all.find((m) => m.sunday === key && m.id === x.id) || null;
  const home = x.route, away = otherRoute(home);
  if (back && !had) return { ok: false, error: x.stop + " is on the " + home + " bus already." };
  if (!back && had) return { ok: false, error: x.stop + " is on the " + away + " bus for " + shortDay(key) + " already." };

  const rotaRow = await getRotaRow(env, key);
  const to = back ? home : away, from = back ? away : home;
  if (routeCancelled(rotaRow, to)) return { ok: false, error: "The " + to + " bus is not running " + shortDay(key) + "." };
  let tTo = null, tFrom = null;
  try { tTo = await tripState(env, key, to); } catch (e) {}
  try { tFrom = await tripState(env, key, from); } catch (e) {}
  if (tTo && tTo.ended) return { ok: false, error: "The " + to + " run is over." };
  if (tFrom && tFrom.ended) return { ok: false, error: "The " + from + " run is over." };
  if ((tTo && tTo.served && tTo.served[x.id]) || (tFrom && tFrom.served && tFrom.served[x.id])) {
    return { ok: false, error: "The bus has already been to " + x.stop + "." };
  }

  /* ONTO A SPLIT ROUTE (w2.107.0, Asim, 22 Nov 2026): the coordinator picks
     Trip 1 or Trip 2, whatever the hour, while that trip is not over. Trip 1
     takes the time typed, as now; Trip 2's time is worked out with the rest
     of Trip 2's, so none is typed. */
  let split = null, trip = 0;
  try { split = await splitActive(env, key, to); } catch (e) {}
  if (split) {
    trip = Number(act.trip) === 1 ? 1 : Number(act.trip) === 2 ? 2 : 0;
    if (!trip) return { ok: false, error: "Pick Trip 1 or Trip 2." };
    const ph = await splitPhase(env, key, to);
    if (trip === 1 && ph.t1Ended) return { ok: false, error: "Trip 1 on " + to + " is over." };
    if (trip === 2 && ph.t2Ended) return { ok: false, error: "Trip 2 on " + to + " is over." };
  }
  const inTrip = (id) => !split ? true : (trip === 2) === ((split.t2 || []).indexOf(id) !== -1);

  /* Where it goes, and its time on that run for the day, which the
     coordinator types (Asim's times), between the stop before it and the
     stop after it. The time is what every estimate falls back on when the
     driving phone's location is not there, so it has to fit the run. */
  let after = "", afterStop = null, time = x.time;
  if (!back) {
    after = String(act.after || "").toUpperCase().trim();
    const line = raw.filter((s) => s.route === away);
    let at = -1;
    if (after) {
      at = line.findIndex((s) => s.id.toUpperCase() === after && !s.depart && !s.arrival);
      if (at === -1) return { ok: false, error: "Pick where on the " + away + " route it goes." };
      afterStop = line[at];
      after = afterStop.id;
      if (!inTrip(after)) return { ok: false, error: "Pick a stop on Trip " + trip + "." };
    } else {
      at = line.findIndex((s) => s.depart);
    }
    const before = at >= 0 ? line[at] : null;
    const behind = line.slice(at + 1).find((s) => !s.depart && (s.arrival || inTrip(s.id))) || null;
    if (trip === 2) {
      time = x.time;
    } else if (!String(act.time || "").trim()) {
      /* WORKED OUT (w2.157.0, Asim, 27 Dec 2026): no time typed, the app's. */
      let p = null;
      try { p = await movedStopPlan(env, key, x, away, after); } catch (e) { p = null; }
      if (!p || !p.time) return { ok: false, error: "No time could be worked out. Type one." };
      time = p.time;
    } else {
      const m = STOP_TIME.exec(String(act.time || "").trim());
      if (!m) return { ok: false, error: "Type the time as 10:35." };
      time = m[1].padStart(2, "0") + ":" + m[2];
      const lo = before && before.time ? before.time : "", hi = behind && behind.time ? behind.time : "";
      if ((lo && time < lo) || (hi && time > hi)) {
        return { ok: false, error: "Pick a time" + (lo ? " from " + lo : "") + (hi ? (lo ? " to " : " up to ") + hi : "") + "." };
      }
    }
    if (split && behind && !behind.arrival) {
      let st = null;
      try { st = await tripState(env, key, to + "~" + trip); } catch (e) {}
      if (st && st.started && !st.ended && st.served && st.served[behind.id]) {
        return { ok: false, error: "Trip " + trip + " has gone past there." };
      }
    }
  } else if (split) {
    /* Back on its own route, which is split: after the stop before it there. */
    const line = raw.filter((s) => s.route === home && !s.depart);
    const i = line.findIndex((s) => s.id === x.id);
    const behind = line.slice(i + 1).find((s) => s.arrival || inTrip(s.id)) || null;
    if (behind && !behind.arrival) {
      let st = null;
      try { st = await tripState(env, key, to + "~" + trip); } catch (e) {}
      if (st && st.started && !st.ended && st.served && st.served[behind.id]) {
        return { ok: false, error: "Trip " + trip + " has gone past there." };
      }
    }
  }

  const keep = keyAddWeeks(key, -STOP_MOVES_KEEP_WEEKS);
  const next = all.filter((m) => m.sunday >= keep && !(m.sunday === key && m.id === x.id));
  if (!back) next.push(Object.assign({ sunday: key, id: x.id, to: away, after: after, time: trip === 2 ? "" : time, by: me.name, at: Date.now() },
                                     trip ? { trip } : {}));

  let seats = 0;
  const pids = [];
  for (const b of await liveBookings(env, key)) {
    if (b.stopId !== x.id) continue;
    seats += b.seats;
    if (b.pid && pids.indexOf(b.pid) === -1) pids.push(b.pid);
  }
  const day = shortDay(key);
  const seatTail = seats ? ", " + seatWord(seats) + " booked" : "";
  const tripTail = trip ? ", Trip " + trip : "";
  const words = back
    ? day + ". " + x.stop + " back on the " + home + " bus" + tripTail + seatTail + "."
    : day + ". " + x.stop + " moved to the " + away + " bus" + (trip === 2 ? ", Trip 2" : tripTail + " at " + time) +
      (afterStop ? ", after " + afterStop.stop : trip === 2 ? ", first on Trip 2" : ", first pickup") + seatTail + ". " + home + " again after that Sunday.";

  /* Passengers: what to do, no reason (Asim, 22 Nov 2026: "prompt
     instructions and no prose"). No stop codes. */
  const pTitle = back ? home + " bus at " + x.stop : away + " bus at " + x.stop;
  const pBody = back
    ? day + ": the " + home + " bus picks you up at " + x.time + ", as usual."
    : day + ": the " + away + " bus picks you up at " + time + ". After service, the " + home + " bus home.";
  const dTell = [];
  const toDrv = String(rotaDriverFor(rotaRow, to) || "").trim();
  const fromDrv = String(rotaDriverFor(rotaRow, from) || "").trim();
  const stopLine = x.stop + (trip === 2 ? " on Trip 2" : " at " + time + tripTail) +
                   (afterStop ? ", after " + afterStop.stop : back ? "" : trip === 2 ? ", first on Trip 2" : ", first pickup") + (seats ? ", " + seatWord(seats) : "");
  if (toDrv && !routeCancelled(rotaRow, to)) {
    dTell.push({ name: toDrv, title: back ? "Stop back" : "Stop added",
                 body: day + " " + to + ": " + (back ? x.stop + (trip === 2 ? " on Trip 2" : " at " + x.time + tripTail) + " back on your route" + (seats ? ", " + seatWord(seats) : "") : stopLine) + "." +
                       (back ? "" : " This Sunday only.") });
  }
  if (fromDrv && !sameName(fromDrv, toDrv) && !routeCancelled(rotaRow, from)) {
    dTell.push({ name: fromDrv, title: back ? "Stop taken off" : "Stop moved",
                 body: day + " " + from + ": " + x.stop + " is on the " + to + " bus" + (back ? "." : ". This Sunday only.") });
  }

  /* The time each booking was given moves with it, so no "New time" alert
     follows this one (fitBookingsToStops), and lateness there is measured
     from the time the passenger was told. */
  const stmts = [cachePut(env, STOP_MOVES_KEY, next)];
  if (await ensureBookSched(env)) {
    stmts.push(env.DB.prepare("UPDATE bookings SET sched=? WHERE sunday=? AND stop_id=? AND lower(status)<>'cancelled'")
      .bind(back ? x.time : time, key, x.id));
  }
  return { ok: true, sunday: key, local: back ? "moved back" : "moved",
           stmts: stmts,
           body: Object.assign({ stopId: x.id, to: to, after: after, back: back }, trip ? { trip } : {}),
           tell: [], words: words,
           after: async () => {
             let p2 = null;
             try { p2 = await splitStopMoved(env, key, x, from, to, trip, back ? "" : home); } catch (e) {}
             /* Trip 2 before 07:00: told then, with Trip 2's other passengers. */
             const body2 = p2 && p2.told ? splitMovedBody(day, to, p2.when, back ? "" : home) : "";
             for (const pid of pids) {
               if (trip === 2 && p2 && !p2.told) break;
               try { await tellBookingPhones(env, pid, (back ? "moveback-" : "move-") + key + "-" + x.id, pTitle, body2 || pBody, ""); } catch (e) {}
             }
             if (dTell.length) { try { await tellDriversEach(env, me, dTell, back ? "moveback" : "move"); } catch (e) {} }
             return 0;
           } };
}

const stopKind = (t) => t === "Depart" ? "depart" : t === "Arrival" ? "arrival" : "pickup";

/* What one change does to the stops table. A stop switched off leaves it, as
   the sheet's push would leave it out; one added or switched on goes in after
   the last of its route timed no later than it. */
function stopSql(env, b, pins) {
  const set = b.set || {};
  const id = String(b.id || "");
  if (set.active === false) return [env.DB.prepare("DELETE FROM stops WHERE stop_id=?").bind(id)];
  if (b.add || set.active === true) {
    const f = b.full || {};
    const k = stopKind(f.type);
    const r = f.route === "South" ? "South" : "North";
    const t = String(f.time || "");
    /* A pickup goes halfway to the next stop, so a second one added in the
       same gap goes between the first and that stop, not level with it. A
       new one goes after the last in use timed no later than it (a blank
       time says nothing, as on the tab); one switched back on keeps its own
       row, so it goes after the stop in use above that row (full.after, ""
       for none). */
    const mid = (p) => "(" + p + " + COALESCE((SELECT MIN(seq) FROM stops WHERE route=?1 AND stop_id<>?2 " +
                       "AND seq>" + p + "), " + p + " + 1)) / 2.0";
    const first = "(SELECT MIN(seq) FROM stops WHERE route=?1 AND stop_id<>?2) - 0.5";
    const byTime = mid("(SELECT MAX(seq) FROM stops WHERE route=?1 AND stop_id<>?2 AND kind<>'arrival' " +
                       "AND (kind='depart' OR (time<>'' AND time<=?3)))");
    const byRow = k === "pickup" && !b.add && typeof f.after === "string"
      ? (f.after ? mid("(SELECT seq FROM stops WHERE stop_id=?10 AND route=?1)") : first) : null;
    const seq = k === "depart" ? first
              : k === "arrival" ? "(SELECT MAX(seq) FROM stops WHERE route=?1 AND stop_id<>?2) + 0.5"
              : "COALESCE(" + (byRow ? byRow + ", " : "") + byTime + ", " + first + ")";
    const vals = "?2, ?1, ?3, ?4, ?5, ?6, ?7, COALESCE(" + seq + ", (SELECT MAX(seq) FROM stops) + 1, 0)" +
                 (pins ? ", ?8, ?9" : "");
    const st = env.DB.prepare("INSERT OR REPLACE INTO stops (stop_id, route, time, stop, postcode, place, kind, seq" +
                              (pins ? ", lat, lng" : "") + ") VALUES (" + vals + ")");
    const binds = [r, id, t, String(f.stop || ""), String(f.postcode || ""), String(f.where || ""), k];
    if (pins) binds.push(b.pinCleared ? null : numOrNull(f.lat), b.pinCleared ? null : numOrNull(f.lng));
    if (byRow && f.after) { if (!pins) binds.push(null, null); binds.push(String(f.after)); }
    return [st.bind(...binds)];
  }
  const cols = [], vals = [];
  if (set.time !== undefined) { cols.push("time=?"); vals.push(String(set.time)); }
  if (set.stop !== undefined) { cols.push("stop=?"); vals.push(String(set.stop)); }
  if (set.postcode !== undefined) { cols.push("postcode=?"); vals.push(String(set.postcode)); }
  if (set.where !== undefined) { cols.push("place=?"); vals.push(String(set.where)); }
  if (set.type !== undefined) { cols.push("kind=?"); vals.push(stopKind(set.type)); }
  if (b.pinCleared && pins) cols.push("lat=NULL", "lng=NULL");
  if (!cols.length) return [];
  return [env.DB.prepare("UPDATE stops SET " + cols.join(", ") + " WHERE stop_id=?").bind(...vals, id)];
}

async function reapplyStops(env) {
  const acts = await coordPending(env, ["stop"]);
  if (!acts.length) return 0;
  const pins = await ensureStopPins(env);
  let n = 0;
  /* One at a time: a stop going in takes its place from the rows already
     there, the one before it included. */
  for (const a of acts) {
    for (const st of stopSql(env, a.body || {}, pins)) { await st.run(); n++; }
  }
  return n;
}

async function actStop(env, me, act) {
  const view = await coordStopsView(env);
  if (!view) return { ok: false, error: "The Bus Stops tab has not reached the live server yet." };
  const list = view.stops;
  const add = !!act.add;
  const inp = act.set || {};
  let id, x = null;
  if (add) {
    if (["North", "South"].indexOf(inp.route) === -1) return { ok: false, error: "Pick North or South." };
    id = nextStopId(list, inp.route);
  } else {
    /* stopId: act.id is the action's own. */
    id = String(act.stopId || "").toUpperCase().trim();
    x = list.find((s) => s.id.toUpperCase() === id) || null;
    if (!x) return { ok: false, error: (id || "That stop") + " is not on the live server's list." };
    id = x.id;
  }
  const set = {};
  if (inp.time !== undefined) {
    const m = STOP_TIME.exec(String(inp.time || "").trim());
    if (!m) return { ok: false, error: "Type the time as 10:35." };
    set.time = m[1].padStart(2, "0") + ":" + m[2];
  }
  if (inp.stop !== undefined) {
    const t = String(inp.stop || "").replace(/\s+/g, " ").trim();
    if (t.length < 2 || t.length > 120) return { ok: false, error: "Type the stop's name." };
    set.stop = t;
  }
  if (inp.postcode !== undefined) {
    const p = String(inp.postcode || "").toUpperCase().replace(/\s+/g, "");
    if (p && !STOP_POSTCODE.test(p)) return { ok: false, error: "That is not a postcode." };
    set.postcode = p ? p.slice(0, -3) + " " + p.slice(-3) : "";
  }
  if (inp.where !== undefined) {
    const w = String(inp.where || "").replace(/\s+/g, " ").trim();
    if (w.length > 200) return { ok: false, error: "Where is 200 characters at most." };
    set.where = w;
  }
  if (inp.active !== undefined) set.active = inp.active === true;
  if (inp.type !== undefined) {
    if (STOP_TYPES.indexOf(inp.type) === -1) return { ok: false, error: "Pick Pickup, Arrival or Depart." };
    set.type = inp.type;
  }
  if (add) {
    if (!set.time) return { ok: false, error: "Type the time as 10:35." };
    if (!set.stop) return { ok: false, error: "Type the stop's name." };
    set.route = inp.route;
    if (set.active === undefined) set.active = true;
    if (!set.type) set.type = "Pickup";
    if (set.postcode === undefined) set.postcode = "";
    if (set.where === undefined) set.where = "";
  } else {
    const flat = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();
    for (const k of Object.keys(set)) {
      const same = k === "stop" || k === "where" || k === "postcode" ? set[k] === flat(x[k]) : set[k] === x[k];
      if (same) delete set[k];
    }
    if (!Object.keys(set).length) return { ok: false, error: "Nothing to change." };
  }

  /* The stop as it would be, in its place on the route. */
  const next = Object.assign(x ? Object.assign({}, x) : stopNorm({ id: id, route: inp.route }), set);
  const trial = list.slice();
  if (x) trial[trial.indexOf(x)] = next;
  else trial.splice(stopInsertIndex(list, next.route, next.time, next.type), 0, next);
  if (next.active && !String(next.stop || "").trim()) return { ok: false, error: "Type the stop's name." };
  const wrong = stopOrderProblem(trial, next);
  if (wrong) return { ok: false, error: wrong };

  /* Seats booked there: a stop nobody can be picked up at any more would
     leave them standing. */
  if (x && x.active && x.type === "Pickup" && (set.active === false || (set.type && set.type !== "Pickup"))) {
    /* From the Sunday the booking page offers: once this morning's run is
       over, its seats have been used. */
    let from = runSunday();
    try { from = await busCurrentSunday(env, pickupsAndArrivals(await getStops(env))); } catch (e) {}
    const q = await env.DB.prepare(
      "SELECT COALESCE(SUM(seats),0) AS n FROM bookings WHERE stop_id=? AND sunday>=? AND lower(status)='booked'")
      .bind(x.id, from).first();
    const n = Number(q && q.n) || 0;
    if (n) return { ok: false, error: seatWord(n) + " booked at " + x.id + "." };
  }

  /* Spacing and capitals tidied are not a new kerb. */
  const pinCleared = !add && set.postcode !== undefined && postcodeKey(set.postcode) !== postcodeKey(x.postcode) && !!x.hasPin;
  const body = { id: id, add: add, set: set };
  if (pinCleared) body.pinCleared = true;
  if (add || set.active === true) {
    body.full = { route: next.route, time: next.time, stop: next.stop, postcode: next.postcode, where: next.where,
                  type: next.type, lat: next.lat, lng: next.lng };
    if (!add) {
      const on = trial.filter((s) => s.active && s.route === next.route);
      const at = on.indexOf(next);
      body.full.after = at > 0 ? on[at - 1].id : "";
    }
  }
  const pins = await ensureStopPins(env);
  const words = [];
  if (add) words.push(next.time, next.stop);
  else {
    if (set.time !== undefined) words.push("at " + set.time);
    if (set.stop !== undefined) words.push("now " + set.stop);
    if (set.postcode !== undefined) words.push(set.postcode ? "postcode " + set.postcode : "postcode taken off");
    if (set.where !== undefined) words.push(set.where ? "where changed" : "where taken off");
    if (set.type !== undefined) words.push(set.type);
    if (set.active !== undefined) words.push(set.active ? "active" : "not active");
    if (pinCleared) words.push("pin cleared");
  }
  if (add && next.type !== "Pickup") words.push(next.type);
  return { ok: true, sunday: "", stmts: stopSql(env, body, pins), body: body, tellRoute: next.route,
           words: (add ? id + " added: " : id + ": ") + words.join(", ") + "." };
}

const ROTA_OFF = ["North cancelled", "South cancelled", "Cancelled/declined"];
/* The order the sheet writes them in, which is the order the status rule
   sees them in. The status goes last so a status set on purpose stands. */
const ROTA_SET_ORDER = ["north", "northCover", "south", "southCover", "northBus", "southBus", "status"];
const ROTA_DRIVER_FIELDS = ["north", "northCover", "south", "southCover"];

let coordReady = false;
async function ensureCoord(env) {
  if (coordReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS coord_actions (" +
    "  seq     INTEGER PRIMARY KEY AUTOINCREMENT," +
    "  id      TEXT NOT NULL UNIQUE," +
    "  kind    TEXT NOT NULL," +
    "  sunday  TEXT NOT NULL DEFAULT ''," +
    "  body    TEXT NOT NULL," +
    "  by_name TEXT NOT NULL DEFAULT ''," +
    "  made    INTEGER NOT NULL," +
    "  words   TEXT NOT NULL DEFAULT ''," +
    "  synced  INTEGER NOT NULL DEFAULT 0," +
    "  ok      INTEGER," +
    "  result  TEXT NOT NULL DEFAULT ''," +
    "  done_at INTEGER," +
    "  seen    INTEGER NOT NULL DEFAULT 0)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS coord_sync ON coord_actions(synced)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS coord_open ON coord_actions(seen, kind)").run();
  coordReady = true;
}

let fixColReady = false;
async function ensureFixCol(env) {
  if (fixColReady) return true;
  try {
    await env.DB.prepare("ALTER TABLE trip_events ADD COLUMN fix_note TEXT NOT NULL DEFAULT ''").run();
  } catch (e) { /* already there */ }
  try {
    await env.DB.prepare("SELECT fix_note FROM trip_events LIMIT 1").all();
    fixColReady = true;
  } catch (e) { fixColReady = false; }
  return fixColReady;
}

/* ---- who is asking ----------------------------------------------------- */

/* The same register of roles that may authorise a stopped bus and close
   another man's run. The name that goes on every action is the name whose
   hash matched, never the name the page sent. */
async function coordAuth(env, body) {
  const who = String((body && body.who) || "").trim();
  const pin = String((body && body.pin) || "").replace(/\D/g, "");
  if (!who) return { error: { ok: false, error: "no driver" } };

  const row = await env.DB.prepare(
    "SELECT name, role, pin_hash, active FROM drivers WHERE lower(name)=lower(?)").bind(who).first();
  if (!row || Number(row.active) === 0) return { error: { ok: false, error: "unknown driver" } };

  const rules = await authRules(env);
  if (rules.roles.indexOf(String(row.role || "").trim().toLowerCase()) === -1) {
    return { error: { ok: false, error: "not authorised" } };
  }
  const own = await ownPinOf(env, row.name);
  if (!pinWantedOf(row, own)) return { error: { ok: false, error: "no pin" } };

  /* pinGate clears this caller's count only when there is one: the app
     asks every thirty seconds while it is open. */
  const gate = await pinTry(env, row, own, pin);
  if (gate.locked) return { error: { ok: false, locked: true, minutes: gate.minutes || PIN_LOCK_MINUTES } };
  if (!gate.ok) return { error: { ok: false, error: "bad pin", left: gate.left } };
  /* A COORDINATOR'S OWN PIN, from w2.82.0 (audit, 4 Nov 2026). The number
     people ring is on every passenger page, and a default PIN is its last
     four digits, so a coordinator on the default sets his own before
     anything opens. Only after a right PIN, so it gives nothing away. */
  if (!hasOwnPin(own)) return { error: { ok: false, error: "default pin" } };
  return { me: { name: row.name, role: row.role || "" } };
}

/* ---- one Sunday, in one shape ------------------------------------------ */

/* The shelf's rows are decorate()'s shape, where actual is the cover OR the
   scheduled name. The rota table's are the tab's columns. Both come out as
   the tab's columns here, so one set of rules can act on either. */
function rotaNorm(r, shelf) {
  if (!r) return null;
  const t = (v) => String(v == null ? "" : v).trim();
  if (shelf) {
    const north = t(r.primary), act = t(r.actual);
    return { north: north, northCover: (act && act !== north) ? act : "",
             northBus: t(r.northBus), south: t(r.primary2), southCover: t(r.actual2),
             southBus: t(r.southBus), status: t(r.status), notes: String(r.notes || "") };
  }
  return { north: t(r.north), northCover: t(r.north_cover), northBus: t(r.north_bus),
           south: t(r.south), southCover: t(r.south_cover), southBus: t(r.south_bus),
           status: t(r.status), notes: String(r.notes || "") };
}

/* onEditRota in Code.gs, cell by cell, as the sheet runs it after each
   write. Only the North columns move the status there, and this matches it
   rather than improving on it: the overlay has to show what the sheet will
   show, or a phone flickers between two answers. */
function rotaEditRule(n, touchesDriver) {
  if (!n.north && !n.northCover) {
    if (n.status !== "Cancelled/declined") n.status = "No driver assigned";
  } else if (touchesDriver) {
    if (n.northCover && n.northCover !== n.north) n.status = "Covered";
    else if (n.status === "Covered" || n.status === "No driver assigned") n.status = "Confirmed";
  }
}

function rotaApplySet(n0, body, made) {
  const n = Object.assign({}, n0);
  const set = (body && body.set) || {};
  for (const f of ROTA_SET_ORDER) {
    if (!Object.prototype.hasOwnProperty.call(set, f)) continue;
    n[f] = String(set[f] == null ? "" : set[f]).trim();
    rotaEditRule(n, f === "north" || f === "northCover");
  }
  const note = String((body && body.note) || "").trim();
  if (note) {
    /* Once. The same action applied twice, which the overlay can do in the
       seconds before the sheet reports it, must not write the note twice. */
    const lines = String(n.notes || "").split("\n").map(noteLine);
    if (lines.indexOf(noteLine(note)) === -1) {
      n.notes = n.notes ? n.notes + "\n" + note : note;
      if (made) made.add(noteLine(note));
    }
    rotaEditRule(n, false);
  }
  /* A note changed or taken off, from w2.35.0. Applied twice, the second
     finds nothing to change. Laid over a copy that already has the change,
     the new line is there already: the change is made. made holds the lines
     this replay put in itself; a note added then changed takes that line
     off, or it would show twice. */
  const ed = body && body.noteEdit;
  if (ed && ed.was) {
    const lines = String(n.notes || "").split("\n");
    const flat = lines.map(noteLine);
    const i = flat.indexOf(noteLine(ed.was));
    const now = noteLine(ed.now);
    if (i !== -1) {
      if (!now) lines.splice(i, 1);
      else if (flat.indexOf(now) === -1) { lines[i] = now; if (made) made.add(now); }
      else if (made && made.has(flat[i])) lines.splice(i, 1);
      n.notes = lines.join("\n");
    }
    rotaEditRule(n, false);
  }
  return n;
}

/* One line of a Sunday's Notes, as the app and the sheet compare it (Code.gs
   coordRota nl). A line the sheet kept from turning into a formula has an
   apostrophe in front, which is not part of the note. */
function noteLine(x) { return String(x == null ? "" : x).replace(/\s+/g, " ").trim().replace(/^'/, ""); }
/* The lines the sheet writes and reads back: swaps, and a protected Sunday. */
const ROTA_NOTE_OWN = /^(swapped\s*:|protected\b)/i;

/* onEditRequests in Code.gs. A swap moves two Sundays and is left to the
   sheet, which answers in seconds. A Sunday that has been called off keeps
   its status: approving or refusing somebody's cover does not put a route
   back on for the passengers who read that cell. */
function decideApply(n0, b) {
  if (!b || String(b.type || "") === "Request a swap") return n0;
  const n = Object.assign({}, n0);
  const off = ROTA_OFF.indexOf(n.status) !== -1;
  const who = String(b.driver || "").trim();
  const onSouth = who && (sameName(n.south, who) || sameName(n.southCover, who));
  const onNorth = who && (sameName(n.north, who) || sameName(n.northCover, who));
  /* Not on that Sunday: nothing to apply (w2.152.0, no home route). */
  if (!onSouth && !onNorth) return n0;
  const route = onSouth ? "South" : "North";
  if (b.choice === "Approved" && b.cover) {
    n[route === "South" ? "southCover" : "northCover"] = String(b.cover);
    if (!off) n.status = "Covered";
  } else if (b.choice === "Approved") {
    if (!off) n.status = "No driver assigned";
  } else if (b.choice === "Rejected") {
    if (!off) n.status = "Confirmed";
  }
  return n;
}

/* The registration a route gets: the one written against the Sunday if it
   is a bus we know, the monthly rotation otherwise. Code.gs busOn. */
function busResolve(key, route, over, buses) {
  const known = {};
  for (const b of buses || []) known[String(b.reg || "").toUpperCase()] = b.reg;
  const o = String(over || "").trim();
  if (o && known[o.toUpperCase()]) return known[o.toUpperCase()];
  const pair = busRule(key, buses);
  if (!pair) return "";
  return known[String(pair[route] || "").toUpperCase()] || "";
}

/* What "running" means for a Sunday coming back on: the status the sheet
   would give a row nobody had called off. */
function runningStatus(n, hasPending) {
  if (hasPending) return "Change requested";
  if (n.northCover && n.northCover !== n.north) return "Covered";
  if (!n.north && !n.northCover) return "No driver assigned";
  return "Confirmed";
}

function shelfRowApply(row, a, ctx) {
  const n0 = rotaNorm(row, true);
  const made = ctx.made ? (ctx.made[row.date] = ctx.made[row.date] || new Set()) : null;
  const n = a.kind === "rota" ? rotaApplySet(n0, a.body, made) : decideApply(n0, a.body);
  const out = Object.assign({}, row);
  out.primary = n.north;
  out.actual = n.northCover || n.north;
  out.primary2 = n.south;
  out.actual2 = n.southCover;
  const set = (a.kind === "rota" && a.body && a.body.set) || {};
  if (Object.prototype.hasOwnProperty.call(set, "northBus")) out.northBus = busResolve(row.date, "North", n.northBus, ctx.buses);
  if (Object.prototype.hasOwnProperty.call(set, "southBus")) out.southBus = busResolve(row.date, "South", n.southBus, ctx.buses);
  out.status = n.status;
  out.notes = n.notes;
  if (!out.primary && !out.actual) out.status = "No driver assigned";
  if (a.kind === "decide") {
    const mark = (q) => (q && sameName(q.driver, a.body.driver)) ? Object.assign({}, q, { status: a.body.choice }) : q;
    if (Array.isArray(row.requests)) out.requests = row.requests.map(mark);
    if (row.request) out.request = mark(row.request);
  }
  /* So a screen can say this Sunday has a change on its way to the sheet. */
  out.coordPending = true;
  return out;
}

/* ---- the actions the sheet has not reported yet ------------------------ */

function coordParse(r) {
  let b = {};
  try { b = JSON.parse(r.body || "{}") || {}; } catch (e) { b = {}; }
  return { id: r.id, seq: Number(r.seq) || 0, kind: r.kind, sunday: r.sunday || "",
           by: r.by_name || "", made: Number(r.made) || 0, body: b };
}

/* A rota plan (w2.100.0) as the rota changes it makes, one per Sunday, in
   its place in the order. Only when rota changes were asked for. */
function rotaPlanExpand(list, kinds) {
  if (kinds.indexOf("rota") === -1 || kinds.indexOf("rotaplan") !== -1) return list;
  const out = [];
  for (const a of list) {
    if (a.kind !== "rotaplan") { out.push(a); continue; }
    for (const c of (a.body && a.body.changes) || []) {
      out.push({ id: a.id, seq: a.seq, kind: "rota", sunday: c.sunday, by: a.by, made: a.made,
                 body: { sunday: c.sunday, set: c.set || {} }, plan: true });
    }
  }
  return out;
}

/* Not refused, not yet named in a push as applied, and not so old that
   something must have gone wrong with it. */
async function coordPending(env, kinds, sundays) {
  try {
    await ensureCoord(env);
    const since = Date.now() - COORD_OVERLAY_DAYS * 86400000;
    /* A rota plan is one action that changes many Sundays: it is read as one
       rota change per Sunday by everything that lays changes over the rota. */
    const want = kinds.indexOf("rota") !== -1 && kinds.indexOf("rotaplan") === -1 ? kinds.concat(["rotaplan"]) : kinds;
    const q = await env.DB.prepare(
      "SELECT * FROM coord_actions WHERE seen=0 AND (ok IS NULL OR ok=1) AND made>? " +
      "AND kind IN (" + want.map(() => "?").join(",") + ") ORDER BY seq").bind(since, ...want).all();
    let list = rotaPlanExpand((q.results || []).map(coordParse), kinds);
    if (sundays) list = list.filter((a) => sundays.indexOf(a.sunday) !== -1);
    return list;
  } catch (e) { return []; }
}

/* THE ROTA TABLE, KEPT IN STEP.

   The copy every other part of this server reads a Sunday from: which bus is
   whose, whether a route is off, who the driver is for his reminders. It is
   rewritten by every push from the sheet, so anything still on its way is
   laid back over it straight after, and straight after the action itself. */
async function reapplyRawRota(env, onlySundays) {
  const acts = await coordPending(env, ["rota", "decide"], onlySundays);
  if (!acts.length) return 0;
  const by = {};
  for (const a of acts) (by[a.sunday] = by[a.sunday] || []).push(a);
  const stmts = [];
  for (const key of Object.keys(by)) {
    const raw = await getRotaRow(env, key);
    if (!raw) continue;          /* further ahead than the table holds; nothing reads it */
    let n = rotaNorm(raw, false);
    const made = new Set();
    for (const a of by[key]) n = a.kind === "rota" ? rotaApplySet(n, a.body, made) : decideApply(n, a.body);
    /* A note changed or taken off, from w2.35.0. The row here may already
       carry every change, and a note added then changed would come back if
       laid over it again, so the Notes are laid over the sheet's own copy
       instead, which has none of them yet. */
    if (by[key].some((a) => a.body && a.body.noteEdit)) {
      try {
        const c = await cacheGet(env, "cache_rota");
        const row = c && c.payload && (c.payload.rows || []).find((x) => x.date === key);
        if (row) {
          let m = rotaNorm(row, true);
          const mine = new Set();
          for (const a of by[key]) if (a.kind === "rota") m = rotaApplySet(m, a.body, mine);
          n.notes = m.notes;
        }
      } catch (e) {}
    }
    stmts.push(env.DB.prepare(
      "UPDATE rota SET north=?, north_cover=?, north_bus=?, south=?, south_cover=?, south_bus=?, " +
      "status=?, notes=? WHERE sunday=?").bind(n.north, n.northCover, n.northBus, n.south,
      n.southCover, n.southBus, n.status, n.notes, key));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return stmts.length;
}

/* The shelf's rows with the coordinator's changes laid over them. Called by
   cachedRota, so the driver app sees them as well. */
async function coordOverlayShelf(env, out) {
  const acts = await coordPending(env, ["rota", "decide", "defect"]);
  if (!acts.length) return;
  const ctx = { buses: await getBuses(env), made: {} };
  for (const a of acts) {
    if (a.kind === "defect") continue;
    const i = (out.rows || []).findIndex((x) => x.date === a.sunday);
    if (i === -1) continue;
    out.rows[i] = shelfRowApply(out.rows[i], a, ctx);
  }
  const closes = acts.filter((a) => a.kind === "defect" && DEFECT_CLOSED.indexOf(a.body.status) !== -1);
  if (closes.length && out.openDefects) out.openDefects = defectsWithout(out.openDefects, closes);
  const judged = acts.filter((a) => a.kind === "defect" && (a.body.crit || a.body.type));
  if (judged.length && out.openDefects) out.openDefects = defectsJudged(out.openDefects, judged);
}

/* One defect, one key, worked out the same way in Code.gs (defectKey). */
function defectKeyOf(d) {
  return [String(d.checkId || ""), String(d.reg || "").trim().toUpperCase(),
          String(d.item || "").trim(), String(d.date || "")].join("|");
}

function defectsWithout(map, closes) {
  const gone = {};
  for (const a of closes) for (const k of defectKeysOf(a.body)) gone[k] = 1;
  const out = {};
  for (const reg of Object.keys(map || {})) {
    const left = (map[reg] || []).filter((d) => !gone[defectKeyOf(d)]);
    if (left.length) out[reg] = left;
  }
  return out;
}

/* Critical and Kind as the coordinator has just set them, from w2.33.0, so
   the driver app has them before the sheet's next copy comes back. */
function defectsJudged(map, acts) {
  const set = {};
  for (const a of acts) for (const k of defectKeysOf(a.body)) set[k] = a.body;
  const out = {};
  for (const reg of Object.keys(map || {})) {
    out[reg] = (map[reg] || []).map((d) => {
      const b = set[defectKeyOf(d)];
      if (!b) return d;
      const x = Object.assign({}, d);
      if (b.crit) x.crit = b.crit === "YES";
      if (b.type) x.kind = b.type;
      return x;
    });
  }
  return out;
}

/* ---- what the screens are built from ----------------------------------- */

function activityRow(r) {
  if (!r) return null;
  const synced = Number(r.synced);
  return { id: r.id, kind: r.kind, sunday: r.sunday || "", by: r.by_name || "",
           made: Number(r.made) || 0, words: r.words || "",
           state: synced === 1 ? (Number(r.ok) === 0 ? "refused" : "done") : "waiting",
           result: r.result || "", doneAt: Number(r.done_at) || 0 };
}

async function coordActivity(env, n) {
  try {
    await ensureCoord(env);
    const q = await env.DB.prepare("SELECT * FROM coord_actions ORDER BY seq DESC LIMIT ?")
      .bind(Math.max(1, Math.min(100, Number(n) || 40))).all();
    return (q.results || []).map(activityRow);
  } catch (e) { return []; }
}

/* Rota requests: what the sheet sent, what this server took and the sheet
   has not filed, and any decision still on its way. */
/* Cover requests from that Sunday on, with who covers and morning only. */
async function coverAsks(env, from) {
  await ensureRequests(env);
  const q = await env.DB.prepare(
    "SELECT body FROM requests WHERE type='Request cover' AND sunday>=?").bind(String(from)).all();
  const out = [];
  for (const r of (q.results || [])) {
    let b = null;
    try { b = JSON.parse(r.body); } catch (e) { continue; }
    if (b && b.id && b.coverBy) out.push({ id: String(b.id), sunday: String(b.date), driver: String(b.driver),
                                           coverBy: String(b.coverBy), morning: !!b.morning });
  }
  return out;
}

async function coordRequestsView(env, opts) {
  const shelf = await cacheGet(env, "coord_shelf");
  const today = runSunday();
  const list = [], have = {};
  for (const r of ((shelf && shelf.requests) || [])) {
    const one = Object.assign({}, r, { onSheet: true });
    list.push(one); have[one.id] = one;
  }
  try {
    await ensureRequests(env);
    const q = await env.DB.prepare(
      "SELECT body, received FROM requests WHERE synced<>1 OR received>?")
      .bind(Number(shelf && shelf.readAt) || 0).all();
    for (const r of (q.results || [])) {
      let b = null;
      try { b = JSON.parse(r.body); } catch (e) { continue; }
      if (!b || !b.id || have[b.id]) continue;
      const one = { id: b.id, sunday: b.date, driver: b.driver, type: b.type || "",
                    reason: b.reason || "", swapWith: b.swapWith || "",
                    theirSunday: b.swapDate || "", bothAgreed: b.agreed ? "YES" : "",
                    status: "Pending", received: Number(r.received) || 0, onSheet: false };
      if (b.coverBy) { one.coverBy = b.coverBy; one.morning = !!b.morning; }
      list.push(one); have[one.id] = one;
    }
  } catch (e) {}
  /* Who covers, and morning only (w2.85.0): kept here, not on the sheet. */
  try {
    for (const c of await coverAsks(env, today)) {
      const one = have[c.id];
      if (one && !one.coverBy) { one.coverBy = c.coverBy; one.morning = c.morning; }
    }
  } catch (e) {}

  /* Decided from an email link, not yet on the sheet. */
  try {
    await ensureLinks(env);
    const d = await env.DB.prepare(
      "SELECT subject, choice, cover, used_by, used_at FROM links " +
      "WHERE kind='rota' AND used=1 AND synced=0").all();
    for (const r of (d.results || [])) {
      let s = {};
      try { s = JSON.parse(r.subject || "{}"); } catch (e) { continue; }
      const one = have[s.id];
      if (!one || one.status !== "Pending") continue;
      one.status = r.choice; one.replacement = r.cover || "";
      one.decidedBy = r.used_by || ""; one.decidedAt = Number(r.used_at) || 0; one.waiting = true;
    }
  } catch (e) {}

  for (const a of await coordPending(env, ["decide"])) {
    const one = have[a.body.requestId];
    if (!one) continue;
    one.status = a.body.choice; one.replacement = a.body.cover || "";
    one.decidedBy = a.by; one.decidedAt = a.made; one.waiting = true;
  }

  const keep = list.filter((r) => r.status !== "Pending" || String(r.sunday || "") >= today);
  if (!(opts && opts.noCandidates)) {
    for (const r of keep) {
      if (r.status !== "Pending" || r.type === "Request a swap") continue;
      try { r.candidates = await coverCandidates(env, r.sunday, r.driver); } catch (e) { r.candidates = []; }
    }
  }
  keep.sort((a, b) => {
    const pa = a.status === "Pending" ? 0 : 1, pb = b.status === "Pending" ? 0 : 1;
    if (pa !== pb) return pa - pb;
    if (pa === 0) return String(a.sunday) < String(b.sunday) ? -1 : String(a.sunday) > String(b.sunday) ? 1 : 0;
    return (Number(b.decidedAt || b.decidedOn) || 0) - (Number(a.decidedAt || a.decidedOn) || 0);
  });
  return keep;
}

/* Open defects: the sheet's list, with anything changed here laid over it.
   A sheet older than v1.82.0 sends no list; the public one stands in. */
async function coordDefectsView(env) {
  const shelf = await cacheGet(env, "coord_shelf");
  let list = [];
  if (shelf && Array.isArray(shelf.defects)) {
    list = shelf.defects.map((d) => Object.assign({}, d));
  } else {
    const c = await cacheGet(env, "cache_rota");
    const map = (c && c.payload && c.payload.openDefects) || {};
    for (const reg of Object.keys(map)) {
      for (const d of map[reg] || []) {
        list.push({ key: defectKeyOf(d), checkId: d.checkId || "", reg: d.reg || reg,
                    date: d.date || "", item: d.item || "", crit: !!d.crit,
                    found: d.note || "", kind: d.kind || "Defect", status: d.status || "Open",
                    action: "", driver: "" });
      }
    }
  }
  for (const a of await coordPending(env, ["defect"])) {
    for (const k of defectKeysOf(a.body)) {
      const d = list.find((x) => x.key === k);
      if (!d) continue;
      d.status = a.body.status;
      if (a.body.crit) d.crit = a.body.crit === "YES";
      if (a.body.type) d.kind = a.body.type;
      const add = String(a.body.action || "").trim();
      if (add && String(d.action || "").split("\n").map((x) => x.trim()).indexOf(add) === -1) {
        d.action = d.action ? d.action + "\n" + add : add;
      }
      d.waiting = true;
    }
  }
  /* From w2.30.0 a defect ticked as put right on a Vehicle Log entry is
     closed by the sheet as it writes the entry; until then it goes here. */
  for (const a of await coordPending(env, ["vlog"])) {
    for (const k of (a.body && a.body.defects) || []) {
      const d = list.find((x) => x.key === k);
      if (d) d.status = "Fixed";
    }
  }
  const open = list.filter((d) => DEFECT_CLOSED.indexOf(d.status) === -1);
  try { await attachPhotos(env, open); } catch (e) { /* the cards still show */ }
  return open;
}

/* ---- words ------------------------------------------------------------- */

const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MON_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MON_LONG = ["January", "February", "March", "April", "May", "June", "July", "August",
                  "September", "October", "November", "December"];

function keyParts(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ""));
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  return { y, mo, d, dow: new Date(Date.UTC(y, mo - 1, d)).getUTCDay() };
}
function shortDay(key) {
  const p = keyParts(key);
  return p ? DAY_SHORT[p.dow] + " " + p.d + " " + MON_SHORT[p.mo - 1] : String(key || "");
}
/* "Sunday 13 Dec" (w2.120.0). */
function sundayWords(key) {
  const p = keyParts(key);
  return p ? DAY_LONG[p.dow] + " " + p.d + " " + MON_SHORT[p.mo - 1] : String(key || "");
}
function longDay(key) {
  const p = keyParts(key);
  return p ? DAY_LONG[p.dow] + " " + p.d + " " + MON_LONG[p.mo - 1] : String(key || "");
}
function isSundayKey(key) {
  const p = keyParts(key);
  return !!p && p.dow === 0;
}
const seatWord = (n) => n + (Number(n) === 1 ? " seat" : " seats");

function rotaWords(key, cur, set, note, noteEdit) {
  const day = shortDay(key);
  const bits = [];
  const name = { north: "North", northCover: "North", south: "South", southCover: "South" };
  for (const f of ["north", "south"]) {
    if (!(f in set)) continue;
    bits.push(set[f] ? name[f] + ": " + set[f] + " drives" + (cur[f] ? " (was " + cur[f] + ")" : "") + "."
                     : name[f] + ": nobody down to drive.");
  }
  for (const f of ["northCover", "southCover"]) {
    if (!(f in set)) continue;
    bits.push(set[f] ? name[f] + ": " + set[f] + " covers." : name[f] + ": cover taken off.");
  }
  if ("northBus" in set && "southBus" in set) {
    bits.push("Buses: North " + (set.northBus || "back to the monthly bus") +
              ", South " + (set.southBus || "back to the monthly bus") + ".");
  } else {
    for (const f of ["northBus", "southBus"]) {
      if (!(f in set)) continue;
      const rt = f === "northBus" ? "North" : "South";
      bits.push(set[f] ? rt + " bus: " + set[f] + "." : rt + " bus: back to the monthly bus.");
    }
  }
  if ("status" in set) {
    const st = set.status;
    bits.push(st === "North cancelled" ? "North called off."
            : st === "South cancelled" ? "South called off."
            : st === "Cancelled/declined" ? "Whole Sunday called off."
            : "Both routes running.");
  }
  if (note) bits.push("Note added.");
  if (noteEdit) bits.push(noteEdit.now ? "Note changed." : "Note taken off.");
  return day + ". " + bits.join(" ");
}

/* ---- the reads ----------------------------------------------------------- */

/* ---- who takes emergency calls, from w2.41.0 --------------------------

   Anybody active holding a coordinator title, with a phone number on the
   Drivers tab, may be picked. "today" runs out at midnight London time;
   "changed" stays until somebody changes it back. clear goes back to the
   sheet's own answer at once. */
async function contactCandidates(env) {
  const R = await coordDriversView(env);
  const rules = await authRules(env);
  return ((R && R.drivers) || []).filter((d) => d.active &&
      rules.roles.indexOf(String(d.role || "").trim().toLowerCase()) !== -1)
    .map((d) => ({ name: d.name, role: d.role || "", phone: normalisePhone(d.phone) }))
    .filter((d) => d.phone);
}

function contactView(now) {
  const o = contactOverrideLive(now);
  return { usual: coordinator || { name: "", phone: "" },
           chosen: o ? { name: o.name, phone: o.phone, until: o.until, by: o.by, at: o.at } : null };
}

/* EVERYBODY WITH A COORDINATOR TITLE IS TOLD, from w2.41.1, on their phones
   and in the coordinator app's Alerts, except whoever made the change. The
   person picked most of all: being put on the calls without knowing is the
   one way this can go wrong. Urgent, so it is never held for the quiet
   hours: a choice made at seven on a Sunday morning is for that morning.
   Fenced: the choice is made whether or not a phone could be woken.

   From w2.54.0 (Asim, 11 Oct 2026, when the Sent line named only the two
   drivers): one Sent line names every coordinator and driver whose phone
   took it, and a coordinator no phone took it for is emailed it by the
   sheet, through the queue the drain already carries. */
async function contactTell(env, me, id, title, body, drivers) {
  try {
    const msg = coordAlertOf({ id: "contact-" + id, kind: "contact", urgent: true,
                               title: title, body: body, not: [me.name] });
    if (!msg) return;
    await coordLogAdd(env, msg);
    const heard = [];
    await deliverCoordAlert(env, msg, heard);
    const missed = await contactMissed(env, me, heard);
    if (missed.length) await contactMail(env, me, msg, missed);
    if (drivers) await contactTellDrivers(env, me, msg, drivers, heard);
    if (heard.length) {
      try { await sentNote(env, { g: "contact|" + msg.id, title: msg.title, who: heard }); } catch (e) {}
    }
  } catch (e) { /* the choice stands; the alert is a courtesy on top */ }
}

/* Every active coordinator but the maker whose phone did not take it. */
async function contactMissed(env, me, heard) {
  const rules = await authRules(env);
  if (!rules.roles.length) return [];
  const marks = rules.roles.map(() => "?").join(",");
  const { results } = await env.DB.prepare(
    "SELECT name FROM drivers WHERE active = 1 AND lower(trim(role)) IN (" + marks + ") ORDER BY ord, name"
  ).bind(...rules.roles).all();
  const low = (n) => String(n || "").trim().toLowerCase();
  const got = heard.map(low).concat([low(me.name)]);
  return (results || []).map((r) => String(r.name || "").trim())
    .filter((n) => n && got.indexOf(low(n)) === -1);
}

/* For the sheet to email (Code.gs coordMail). On What I have done as the
   email it is. */
async function contactMail(env, me, msg, names) {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO coord_actions (id, kind, sunday, body, by_name, made, words) VALUES (?,?,?,?,?,?,?)")
    .bind(msg.id + "-mail", "mail", "",
          JSON.stringify({ names: names, title: msg.title, body: msg.body || "" }),
          me.name, Date.now(), "Email to " + names.join(", ") + ": " + msg.title + ".").run();
  /* Emailed because no phone took it (w2.210.0, grid with pushes failing
     first): the phone is not pushed again for it as well. Only a push of
     its box: a line of its own (tagged) still has to arrive. */
  for (const n of names || []) {
    try {
      const { results: rows } = await env.DB.prepare("SELECT id, endpoint FROM push_subs WHERE " + DRIVER_SUB_MATCH).bind(n).all();
      const results = rows;
      /* Out of the phone's box as well, as boxAndPush does: emailed, so
         the next thing that phone is woken for is not this too. */
      for (const r of rows || []) {
        const bk = coordBoxKey(r.endpoint);
        const box = (await cacheGet(env, bk)) || [];
        const left = box.filter((m) => m && m.id !== msg.id);
        if (left.length !== box.length) await cachePut(env, bk, left).run();
      }
      for (const r of results || []) {
        const had = await env.DB.prepare("SELECT v FROM settings WHERE k=?").bind("pr|" + r.id).first();
        let it = null; try { it = had ? JSON.parse(had.v) : null; } catch (e) {}
        if (it && !it.tag) await env.DB.prepare("DELETE FROM settings WHERE k=?").bind("pr|" + r.id).run();
      }
    } catch (e) {}
  }
}

/* THE DRIVERS TOO, from w2.42.0 (Asim): who to ring is worth knowing before
   anything goes wrong. Today only tells the drivers on today's rota, cover
   first; Until changed back tells every active driver. Coordinators were
   told above and are not told twice. The driver's alert opens the driver
   app, not the coordinator's. */
async function contactDriverNames(env, scope) {
  const rules = await authRules(env);
  const lead = (r) => rules.roles.indexOf(String(r || "").trim().toLowerCase()) !== -1;
  const q = await env.DB.prepare("SELECT name, role, active FROM drivers").all();
  const active = (q.results || []).filter((d) => Number(d.active) !== 0);
  let names;
  if (scope === "today") {
    const row = await getRotaRow(env, londonKey(new Date()));
    names = row ? ["North", "South"].map((rt) => rotaDriverFor(row, rt)).filter(Boolean) : [];
  } else {
    names = active.map((d) => d.name);
  }
  const seen = {};
  return names.filter((n) => {
    const k = String(n).trim().toLowerCase();
    if (!k || seen[k]) return false;
    seen[k] = 1;
    const d = active.find((x) => String(x.name).trim().toLowerCase() === k);
    return !(d && lead(d.role));
  });
}

async function contactTellDrivers(env, me, msg, d, heard) {
  const names = (await contactDriverNames(env, d.scope))
    .filter((n) => n.trim().toLowerCase() !== String(me.name || "").trim().toLowerCase());
  if (!names.length) return 0;
  const one = Object.assign({}, msg, { id: msg.id + "-d", body: d.body, url: "./" });
  const keys = await vapidKeys(env);
  let sent = 0;
  for (const n of names) {
    for (const sub of await driverWakeSubs(env, n)) {
      const box = ((await cacheGet(env, coordBoxKey(sub.endpoint))) || [])
        .filter((m) => m && Date.now() - (Number(m.at) || 0) < COORD_ALERT_MAX_AGE_MS);
      box.push(one);
      while (box.length > COORD_BOX_MAX) box.shift();
      await cachePut(env, coordBoxKey(sub.endpoint), box).run();
      if (await pushOne(env, sub, keys)) { sent++; if (heard.indexOf(n) === -1) heard.push(n); }
    }
  }
  return sent;
}

/* ---- A MESSAGE FROM A COORDINATOR, from w2.56.0 ------------------------

   Asim, 11 Oct 2026: a message centre in the coordinator app, in place of a
   button that only sent the booking reminder. The coordinator's own words,
   to the groups ticked: coordinators, every active driver or the drivers on
   the coming Sunday's rota, and passengers with alerts on (all of them, or
   only those booked or not booked for the Sunday bookings are open for).

   Through each phone's box (coordAlertNext), as the other coordinator
   alerts go, so the words are the coordinator's and never worked out from
   the run. Sent at once, quiet hours or not: a coordinator chose to send
   it now. Each person once, whatever groups they are in. A coordinator no
   phone took it for is emailed it, as with a change. */
const MESSAGE_TO = ["coord", "drivers", "rota", "passengers", "booked", "unbooked"];
const MESSAGE_MAX = 200;

/* The Sunday bookings are open for, as the booking reminder works it out. */
function messageSunday() {
  return seatSunday();
}
/* WHILE TODAY'S BUS IS STILL OUT (w2.199.0, grid test). After 12:00 the
   Sunday a message is about moved to next week, so a Trip 2 still on the
   road, or a run late back, could not be messaged ("Sent to 0 phones"). */
async function messageKeyNow(env) {
  const key = messageSunday(), today = londonKey(new Date());
  if (key === today || !isSundayKey(today)) return key;
  for (const rt of ["North", "South"]) {
    try {
      const ph = await splitPhase(env, today, rt);
      if (ph.t1 && !ph.t1Ended) return today;
      if (ph.t2 && !ph.t2Ended) return today;
      if (ph.t1 && (await splitActive(env, today, rt)) && !ph.t2Ended) return today;
    } catch (e) {}
  }
  return key;
}

async function actMessage(env, me, act, id) {
  const text = String((act && act.text) || "").replace(/\s+/g, " ").trim();
  if (!text) return { ok: false, error: "Type the message." };
  if (text.length > MESSAGE_MAX) return { ok: false, error: "The message is over " + MESSAGE_MAX + " characters." };
  const want = Array.isArray(act && act.to) ? act.to.map(String) : [];
  const to = MESSAGE_TO.filter((g) => want.indexOf(g) !== -1);
  if (!to.length) return { ok: false, error: "Pick who it goes to." };
  let key = await messageKeyNow(env);
  /* ONE STOP OR ONE ROUTE (w2.158.0, Asim, 27 Dec 2026): from the stop's own
     line, to the passengers booked there (or on that route) only. */
  const stopId = String((act && act.stopId) || "").toUpperCase().trim();
  const route = act && (act.route === "North" || act.route === "South") ? act.route : "";
  if (stopId || route) {
    /* A special event's passengers, from its own page (w2.175.0). */
    const day = String((act && act.date) || "").trim();
    /* Until six hours after it ends (w2.199.0, grid test): the drop-off is
       after the service, and its page still offers the button. */
    let spMsg = null;
    if (day) {
      spMsg = specialFor(day) || specialList().find((x) => x && x.key === day && specialEnd(x) &&
                                                     Date.now() < specialEnd(x).getTime() + 6 * 3600000) || null;
      if (!spMsg) return { ok: false, error: "That special event is not on the live server." };
      key = day;
    }
    const dayStops = spMsg ? await nightStops(env, spMsg) : await getStops(env, key);
    let label = route + " passengers";
    if (stopId) {
      const x = dayStops.find((y) => y.id === stopId) || null;
      if (!x) return { ok: false, error: stopId + " is not a stop on the live server." };
      label = "passengers at " + x.stop;
    }
    const only = { ids: stopId ? [stopId]
      : pickupsAndArrivals(dayStops).filter((y) => baseRoute(y.route) === route).map((y) => y.id) };
    const reply1 = { message: { phones: 0, people: [] } };
    return { ok: true, local: "Sent.", sunday: key, body: { to: ["booked"], text: text, stopId, route },
             words: "Message to " + label + ": " + text, reply: reply1,
             after: async () => { Object.assign(reply1.message, await messageSend(env, me, id, ["booked"], text, key, only));
                                  await sentPhones(env, id, reply1.message.phones); } };
  }
  const names = { coord: "coordinators", drivers: "drivers", rota: "drivers on " + shortDay(key),
                  passengers: "passengers", booked: "passengers booked for " + shortDay(key),
                  unbooked: "passengers not booked for " + shortDay(key) };
  const toWords = to.filter((g) => !(g === "rota" && to.indexOf("drivers") !== -1) &&
                                   !((g === "booked" || g === "unbooked") && to.indexOf("passengers") !== -1))
    .map((g) => names[g]).join(", ");
  const reply = { message: { phones: 0, people: [] } };
  return { ok: true, local: "Sent.", sunday: key, body: { to: to, text: text },
           words: "Message to " + toWords + ": " + text,
           reply: reply,
           after: async () => { Object.assign(reply.message, await messageSend(env, me, id, to, text, key));
                                await sentPhones(env, id, reply.message.phones); } };
}

/* ---- SENT, from w2.213.0 (Asim, 30 Dec 2026) --------------------------------
   Every message sent from Send a message, kept for good, newest first, for
   every coordinator: when, who sent it, who it went to, the words and how
   many phones took it. Each send is already its own coord_actions row
   (kind "message"); the phones it reached are added to its body once sent.
   Rows from before w2.213.0 have no count. */
const SENT_PAGE = 20;
async function sentPhones(env, id, phones) {
  try {
    const row = await env.DB.prepare("SELECT body FROM coord_actions WHERE id=?").bind(id).first();
    let b = {};
    try { b = JSON.parse((row && row.body) || "{}") || {}; } catch (e) {}
    b.phones = Number(phones) || 0;
    await env.DB.prepare("UPDATE coord_actions SET body=? WHERE id=?").bind(JSON.stringify(b), id).run();
  } catch (e) {}
}
function sentRow(r) {
  let b = {};
  try { b = JSON.parse(r.body || "{}") || {}; } catch (e) {}
  const words = String(r.words || "");
  const text = String(b.text || "");
  let to = words.replace(/^Message to /, "");
  if (text && to.slice(-(text.length + 2)) === ": " + text) to = to.slice(0, -(text.length + 2));
  else { const i = to.indexOf(": "); if (i !== -1) to = to.slice(0, i); }
  return { id: r.id, by: r.by_name || "", at: Number(r.made) || 0, to: to, text: text || words,
           phones: typeof b.phones === "number" ? b.phones : null };
}
/* By whom (Asim, 30 Dec 2026): all, or one sender's alone; the senders
   listed for the filter. */
async function coordSent(env, before, by) {
  const lim = SENT_PAGE + 1;
  let sql = "SELECT * FROM coord_actions WHERE kind='message'";
  const args = [];
  if (Number(before) > 0) { sql += " AND seq < ?"; args.push(Number(before)); }
  if (by) { sql += " AND by_name = ?"; args.push(String(by)); }
  const q = await env.DB.prepare(sql + " ORDER BY seq DESC LIMIT ?").bind(...args, lim).all();
  const rows = q.results || [];
  const more = rows.length > SENT_PAGE;
  const page = rows.slice(0, SENT_PAGE);
  const w = await env.DB.prepare("SELECT by_name, MAX(seq) AS s FROM coord_actions WHERE kind='message' GROUP BY by_name ORDER BY s DESC").all();
  return { ok: true, sent: page.map(sentRow), next: more ? Number(page[page.length - 1].seq) : 0,
           senders: (w.results || []).map((r) => r.by_name).filter(Boolean) };
}

async function messageSend(env, me, id, to, text, key, only) {
  const msg = coordAlertOf({ id: "msg-" + id, kind: "message", title: "Message from " + me.name,
                             body: text, not: [me.name] });
  if (!msg) return { phones: 0, people: [] };
  const keys = await vapidKeys(env);
  const low = (n) => String(n || "").trim().toLowerCase();
  const told = {}, people = [];
  let phones = 0, riders = 0;
  const into = async (sub, m) => {
    const box = ((await cacheGet(env, coordBoxKey(sub.endpoint))) || [])
      .filter((x) => x && Date.now() - (Number(x.at) || 0) < COORD_ALERT_MAX_AGE_MS);
    box.push(m);
    while (box.length > COORD_BOX_MAX) box.shift();
    await cachePut(env, coordBoxKey(sub.endpoint), box).run();
    if (!(await pushOne(env, sub, keys))) return;
    phones++;
    if (sub.role !== "driver") { riders++; return; }
    const n = String(sub.driver || "").trim();
    if (n && people.indexOf(n) === -1) people.push(n);
  };

  if (to.indexOf("coord") !== -1) {
    await coordLogAdd(env, msg);
    for (const sub of await coordinatorSubs(env, msg.not)) {
      told[low(sub.driver)] = 1;
      await into(sub, msg);
    }
    const missed = await contactMissed(env, me, people);
    if (missed.length) await contactMail(env, me, msg, missed);
  }

  let drivers = [];
  if (to.indexOf("drivers") !== -1) {
    const q = await env.DB.prepare("SELECT name FROM drivers WHERE active = 1 ORDER BY ord, name").all();
    drivers = (q.results || []).map((d) => d.name);
  } else if (to.indexOf("rota") !== -1) {
    const row = await getRotaRow(env, key);
    drivers = row ? ["North", "South"].map((rt) => rotaDriverFor(row, rt)) : [];
  }
  const asDriver = Object.assign({}, msg, { id: msg.id + "-d", url: "./" });
  for (const n of drivers) {
    const k = low(n);
    if (!k || told[k] || k === low(me.name)) continue;
    told[k] = 1;
    for (const sub of await driverWakeSubs(env, n)) await into(sub, asDriver);
  }

  const all = to.indexOf("passengers") !== -1;
  const onlyBooked = !all && to.indexOf("booked") !== -1 && to.indexOf("unbooked") === -1;
  const onlyNot = !all && to.indexOf("unbooked") !== -1 && to.indexOf("booked") === -1;
  if (all || to.indexOf("booked") !== -1 || to.indexOf("unbooked") !== -1) {
    const booked = {};
    if (onlyBooked || onlyNot) {
      for (const b of await liveBookings(env, key)) {
        if (!(Number(b.seats) > 0)) continue;
        if (only && only.ids && only.ids.indexOf(b.stopId) === -1) continue;
        if (b.device && !b.pid) booked["d:" + b.device] = 1;
        if (b.pid) booked["p:" + b.pid] = 1;
      }
    }
    const asRider = Object.assign({}, msg, { id: msg.id + "-p", url: "./" });
    for (const sub of await subsWhere(env, "role <> 'driver'", [])) {
      const has = !!((sub.ref && booked["d:" + sub.ref]) || (sub.pid && booked["p:" + sub.pid]));
      if (onlyBooked && !has) continue;
      if (onlyNot && has) continue;
      await into(sub, asRider);
    }
  }

  if (phones) {
    try {
      await sentNote(env, { g: "message|" + msg.id, title: msg.title + ": " + text, who: people, phones: riders });
    } catch (e) {}
  }
  return { phones: phones, people: people, passengers: riders };
}

async function actContact(env, me, act) {
  const usual = (coordinator && coordinator.name) || "the usual coordinator";
  const was = contactOverrideLive();
  if (act && act.clear) {
    return { ok: true, local: "On the live server.", body: { clear: true },
             words: "Emergency calls go back to " + usual + ".",
             stmts: [env.DB.prepare("DELETE FROM settings WHERE k='contact_override'")],
             after: async () => {
               contactOverride = null;
               await contactTell(env, me, String(act.id || Date.now()),
                 "Emergency calls: back to " + usual,
                 me.name + " put emergency calls back to " + usual + ".",
                 was ? { scope: was.until ? "today" : "all",
                         body: "Ring " + usual + (coordinator && coordinator.phone ? " \u00B7 " + coordinator.phone : "") +
                               " for anything to do with the bus." } : null);
             },
             reply: { contact: Object.assign(contactView(), { chosen: null }) } };
  }
  const name = String((act && act.name) || "").trim();
  if (!name) return { ok: false, error: "Pick who takes the calls." };
  const pick = (await contactCandidates(env)).find((d) => d.name.toLowerCase() === name.toLowerCase());
  if (!pick) {
    return { ok: false, error: name + " cannot take the calls: they need a coordinator title, Active YES and a phone number on the Drivers tab." };
  }
  const how = String((act && act.until) || "today");
  if (how !== "today" && how !== "changed") return { ok: false, error: "Pick today only or until changed back." };
  const now = Date.now();
  let until = 0;
  if (how === "today") {
    const today = londonKey(new Date(now));
    const [y, m, d] = today.split("-").map(Number);
    const x = new Date(Date.UTC(y, m - 1, d + 1));
    const tomorrow = x.getUTCFullYear() + "-" + p2(x.getUTCMonth() + 1) + "-" + p2(x.getUTCDate());
    const end = londonMoment(tomorrow, "00:00");
    until = end ? end.getTime() : now + 24 * 3600000;
  }
  const o = { name: pick.name, phone: pick.phone, until: until, by: me.name, at: now };
  return { ok: true, local: "On the live server.", body: { name: pick.name, until: until },
           words: "Emergency calls go to " + pick.name + (until ? " until midnight." : " until changed back."),
           stmts: [cachePut(env, "contact_override", o)],
           after: async () => {
             contactOverride = contactOverrideOf(o);
             const till = until ? "until midnight" : "until it is changed back";
             await contactTell(env, me, String(act.id || now),
               "Emergency calls: " + pick.name + " " + (until ? "today" : "from now"),
               me.name + " put " + pick.name + " on emergency calls " + till +
               ". " + pick.name + " \u00B7 " + pick.phone + ".",
               { scope: until ? "today" : "all",
                 body: "Ring " + pick.name + " \u00B7 " + pick.phone + " for anything to do with the bus" +
                       (until ? " today." : ".") });
           },
           reply: { contact: { usual: coordinator || { name: "", phone: "" }, chosen: o } } };
}

async function coordLoad(env, me) {
  const out = { ok: true, me: me, now: Date.now() };
  const today = runSunday();
  out.today = today;
  out.londonToday = londonKey(new Date());
  out.special = specialPublic();
  try { out.specials = await specialsForCoord(env); } catch (e) { out.specials = []; }
  /* Each coming special's seats (w2.214.0, audit PR 1-318): the first
     screen's red "South is over by 2 on Thu 31 Dec", as on a Sunday. */
  out.specialSeats = {};
  for (const sp of specialsOpen()) {
    if (isJourney(sp) || String(sp.status || "") === "Cancelled/declined") continue;
    /* Kept 30 s (w2.216.0, audit of PRs 319-320, Asim 30 Dec 2026): the app
       asks every 5 s. A booking or coordinator change on this server drops
       it at once. */
    /* And only while its bookings are as they were: one small count, so a
       seat taken by any road shows at once. */
    let mark = "";
    try {
      const f = await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(seats),0) AS s, COALESCE(MAX(received),0) AS r, " +
        "SUM(CASE WHEN lower(status)='cancelled' THEN 1 ELSE 0 END) AS c FROM bookings WHERE sunday = ?").bind(sp.key).first();
      mark = f ? [f.n, f.s, f.r, f.c].join("|") : "";
    } catch (e) { mark = String(Math.random()); }
    const kept = spSeatsKept(env)[sp.id];
    if (kept && kept.mark === mark && Date.now() - kept.at < SP_SEATS_KEEP_MS) { out.specialSeats[sp.id] = kept.v; continue; }
    try {
      let row = null;
      try { row = await getRotaRow(env, sp.key); } catch (e) { row = null; }
      const all = await nightStops(env, sp);
      const routes = routeNames(pickupsAndArrivals(all)).filter((rt) => !routeCancelled(row, rt));
      out.specialSeats[sp.id] = await specialSeatsNow(env, sp, row, all, routes);
      spSeatsKept(env)[sp.id] = { at: Date.now(), mark: mark, v: out.specialSeats[sp.id] };
    } catch (e) {}
  }

  /* Without a second trip laid over it (w2.106.0): out.splits says that. */
  const all = await getStops(env, today, { noSplit: true });
  const stops = pickupsAndArrivals(all);
  out.splits = {};
  for (const rt of routeNames(stops)) {
    try { const sv = await splitView(env, today, rt, all); if (sv) out.splits[rt] = sv; } catch (e) {}
  }
  out.stops = stops.map((s) => ({ route: s.route, id: s.id, time: s.time, stop: s.stop,
                                  arrival: !!s.arrival }));
  out.routes = routeNames(stops);
  try { out.open = await busCurrentSunday(env, stops); } catch (e) { out.open = today; }
  out.cutoff = cutoffWords();

  /* Twelve weeks back, for who drove last, and a year ahead. Inside what the
     shelf holds (LIVE_CACHE_BACK and LIVE_CACHE_AHEAD in Code.gs). */
  const rota = await cachedRota(env, keyAddWeeks(today, -12), 64);
  out.rota = rota && rota.ok
    ? { rows: rota.rows || [], builtAt: rota.builtAt || 0 }
    : { rows: [], error: (rota && rota.cache) || "none" };

  /* From w2.100.0: the rota plan last saved, for the Plan screen. */
  try { out.rotaPlan = (await cacheGet(env, "rota_plan")) || null; } catch (e) { out.rotaPlan = null; }
  out.planEdits = true;
  try {
    const d = await env.DB.prepare(
      "SELECT name, role, active FROM drivers ORDER BY name").all();
    out.drivers = (d.results || []).map((x) => ({
      name: x.name, role: x.role || "", active: Number(x.active) !== 0 }));
  } catch (e) { out.drivers = []; }

  const buses = await getBuses(env);
  /* From w2.35.0 also what the Buses screen changes, and whether it is still
     on its way to the sheet. */
  out.buses = buses.map((b) => ({ reg: b.reg, seats: b.seats, active: b.active, dates: b.dates || {},
                                  oddRoute: b.oddRoute || "", notes: b.notes || "", noNotes: !!b.noNotes,
                                  waiting: !!b.waiting }));
  out.busEdits = true;
  /* From w2.37.0: PDF reports, made through the sheet. */
  out.pdf = true;
  /* From w2.35.0 a note on the rota can be changed or taken off. */
  out.noteEdits = true;
  /* From w2.35.0: the Bus Stops tab, for the Bus stops screen. null until a
     v1.98.0 sheet has sent it. */
  try { out.stopsReg = await coordStopsView(env); } catch (e) { out.stopsReg = null; }

  out.requests = await coordRequestsView(env);
  out.defects = await coordDefectsView(env);
  /* From w2.34.0: the Drivers tab, for the Drivers screen. */
  try { out.register = await coordDriversView(env); } catch (e) { out.register = null; }
  /* From w2.41.0: who takes emergency calls, and who may be picked. */
  try { out.contact = Object.assign(contactView(), { can: await contactCandidates(env) }); }
  catch (e) { out.contact = null; }
  /* The message centre, from w2.56.0: the Sunday its booked groups mean. */
  out.message = { sunday: await messageKeyNow(env), max: MESSAGE_MAX };
  /* From w2.30.0: each bus's Vehicle Log and jobs to arrange, and the last
     mileage a walkaround read, for the Record form. */
  try { out.vehicles = await coordVehiclesView(env); } catch (e) { out.vehicles = { log: {}, jobs: {} }; }
  try {
    const c = await cacheGet(env, "cache_last");
    const last = (c && c.payload && c.payload.last) || {};
    out.lastMiles = {};
    /* From w2.89.0 with the latest fuel reading, as the sheet sends it. */
    for (const reg of Object.keys(last)) out.lastMiles[reg] = { miles: last[reg].miles, date: last[reg].date || "",
                                                                fuel: last[reg].fuel || null };
  } catch (e) { out.lastMiles = {}; }
  /* From w2.65.0: each bus's parked reading since its last walkaround. */
  try { out.parked = await parkedLatest(env); } catch (e) { out.parked = null; }
  /* From w2.94.0: the buses a coordinator may key a parked reading for now. */
  try { out.parkKey = await parkedOpen(env, Date.now(), true); } catch (e) { out.parkKey = []; }
  /* From w2.77.0: drivers' hand overs waiting for a coordinator. */
  out.handAsks = [];
  try {
    await ensureHandAsks(env);
    const days = [londonKey(new Date())].concat(evHandKeys());
    const q = await env.DB.prepare("SELECT * FROM handasks WHERE status='pending' AND sunday IN (" + days.map(() => "?").join(",") + ") ORDER BY made")
      .bind(...days).all();
    for (const r of (q.results || [])) {
      const a = askOf(r);
      if (a.status !== "pending") continue;
      const t = await tripState(env, a.sunday, a.route);
      if (t && t.trip === a.trip && sameName(t.driver, a.from)) out.handAsks.push(a);
    }
  } catch (e) {}

  /* Today's walkarounds and runs, for the two things that cannot wait: a bus
     the check stopped, and a run left open. */
  try { out.checks = await checksToday(env); } catch (e) { out.checks = {}; }
  /* From w2.36.0: buses stopped by an expired MOT or insurance, with any MOT
     run, for the first screen. */
  try { out.papers = await papersToday(env); } catch (e) { out.papers = {}; }
  out.runs = {};
  for (const rt of out.routes) {
    try {
      const t = await tripState(env, today, rt);
      out.runs[rt] = { trip: t.trip, driver: t.driver, reg: t.reg, reg0: t.reg0 || t.reg, hired: !!t.hired,
                       started: t.started, ended: t.ended, lastStop: t.lastStop,
                       handed: t.handed || null };
    } catch (e) {}
  }
  /* A special event's night (w2.172.0, audit 27 Dec 2026): its runs,
     from 12:00 on its day until 00:00, for the first screen. */
  try {
    /* Until six hours after its end (w2.223.0): Hand over stays. */
    const sp = specialRunning() || evHandSp("");
    if (sp) {
      const night = pickupsAndArrivals(await nightStops(env, sp));
      const nr = {};
      for (const rt of routeNames(night)) {
        const t = await tripState(env, sp.key, rt);
        const arr = night.find((x) => x.route === rt && x.arrival) || null;
        nr[rt] = { trip: t.trip, driver: t.driver, reg: t.reg, started: t.started, ended: t.ended,
                   lastStop: t.lastStop, arrival: arr ? arr.time : "",
                   /* Over with its parked mileage still to key: Hand over stays (w2.223.0). */
                   parkedOwed: !!(t.started && t.ended && !isJourney(sp) && (await parkedOpenEvents(env, Date.now()))
                     .some((o) => o.day === sp.key && o.reg === String(t.reg0 || t.reg || "").toUpperCase() && !o.parked)) };
      }
      out.night = { key: sp.key, name: String(sp.name || ""), runs: nr };
    }
  } catch (e) {}
  /* From w2.76.0: an ended run whose parked mileage is still to key can be
     handed over too. */
  try {
    const open = await parkedOpen(env);
    for (const rt of Object.keys(out.runs)) {
      const r = out.runs[rt];
      if (!r.started || !r.ended) continue;
      const o = open.filter((x) => x.reg === String(r.reg0 || r.reg || "").toUpperCase())[0];
      r.parkedOwed = !!(o && !o.parked);
    }
  } catch (e) {}

  /* Seats for the Sunday being driven and, once bookings have rolled over,
     the one they are open for. */
  out.seats = {};
  /* From 16:00 on the Sunday (w2.153.0) also the Sunday after next, for
     the Bookings days. */
  const seatKeys = [today, out.open];
  if (sundayOverNow()) seatKeys.push(keyAddWeeks(today, 1), keyAddWeeks(today, 2));
  for (const key of seatKeys.filter((k, i, a) => k && a.indexOf(k) === i)) {
    try {
      const rows = await liveBookings(env, key);
      const rotaRow = await getRotaRow(env, key);
      const s = {};
      for (const rt of out.routes) {
        s[rt] = await seatsFor(env, key, rt, stops, buses, rotaRow, rows);
        s[rt].off = routeCancelled(rotaRow, rt);
      }
      out.seats[key] = s;
    } catch (e) {}
  }

  out.activity = await coordActivity(env, 40);
  try {
    const w = await env.DB.prepare("SELECT COUNT(*) AS n FROM coord_actions WHERE synced<>1").first();
    out.waiting = Number((w && w.n) || 0);
  } catch (e) { out.waiting = 0; }
  try {
    const c = await cacheGet(env, "clock");
    out.clockAgoSec = (c && c.at) ? Math.round((Date.now() - Number(c.at)) / 1000) : null;
  } catch (e) { out.clockAgoSec = null; }
  return out;
}

/* Who is booked where, with the numbers to ring. For the Sunday being
   driven, the one after, and the last few for looking back. */
async function coordBookings(env, me, sundayIn) {
  const today = runSunday();
  const key = anyToKey(sundayIn) || today;
  if (!specialFor(key) && !isSundayKey(key)) return { ok: false, error: "That is not a Sunday." };
  /* The Sunday after next too from Sunday 16:00 (w2.174.0, Asim, 27 Dec
     2026: Sun 10 Jan was refused at 16:54; booking it already worked). */
  if (!specialFor(key) && (key > keyAddWeeks(today, sundayOverNow() ? 2 : 1) || key < keyAddWeeks(today, -FIX_WINDOW_WEEKS))) {
    return { ok: false, error: "Only the last few Sundays and the next one are kept here." };
  }
  const all = await getStops(env, key, { noSplit: true });
  const stops = pickupsAndArrivals(all);
  /* A journey (w2.192.0, audit of PRs 292-297): Bus 1, Bus 2 and a hired
     Bus 3, each one Church. */
  const jyB = specialFor(key);
  if (isJourney(jyB) && Number(jyB.bus3) > 0) {
    stops.push({ id: JOURNEY_BUS3, route: "Hired", time: jyB.church, stop: "Church", kind: "pickup", arrival: false, depart: false });
  }
  const q = await env.DB.prepare(
    "SELECT id, route, stop_id, stop, seats, device, pid, phone, status, received, note " +
    "FROM bookings WHERE sunday=? ORDER BY received, id").bind(key).all();
  const rows = q.results || [];
  const live = await liveBookings(env, key);
  const buses = await getBuses(env);
  const rotaRow = await getRotaRow(env, key);

  const homes = specialFor(key) ? await specialHomes(env, key) : null;
  const one = (b) => ({ id: Number(b.id), stopId: b.stop_id, stop: b.stop, seats: Number(b.seats) || 0,
                        home: homes ? homes[String(b.id)] === true : undefined,
                        phone: b.phone || "", status: b.status, received: Number(b.received) || 0,
                        note: b.note || "", coord: String(b.device || "").indexOf("coord-") === 0 });
  const out = { ok: true, sunday: key, cutoff: cutoffWordsFor(key), closed: bookingsClosed(key),
                mayAct: busDateAllowed(key), routes: [], cancelled: [], journey: isJourney(jyB) };
  for (const rt of routeNames(stops)) {
    let seats;
    if (rt === "Hired") {
      const bk = live.filter((b) => b.stopId === JOURNEY_BUS3).reduce((n, b) => n + (Number(b.seats) || 0), 0);
      seats = { route: "Hired", reg: "Hired", from: "hired", seats: Number(jyB.bus3) || 0, booked: bk, left: (Number(jyB.bus3) || 0) - bk };
    } else seats = await seatsFor(env, key, rt, stops, buses, rotaRow, live);
    let run = null;
    if (key === today) { try { run = await tripState(env, key, rt); } catch (e) {} }
    const list = stops.filter((s) => s.route === rt && !s.arrival).map((s) => {
      const here = rows.filter((b) => b.stop_id === s.id && String(b.status || "").toLowerCase() !== "cancelled");
      return { id: s.id, time: s.time, stop: s.stop,
               passed: !!(run && run.served && run.served[s.id]),
               /* What the driver tapped there, in the driver app's own
                  words (Asim, 8 Nov 2026: not "Passed"). */
               skipped: !!(run && !(run.served && run.served[s.id]) && run.skipped && run.skipped[s.id]),
               mark: !(run && run.served && run.served[s.id]) ? ""
                 : TAP_EMPTY.indexOf(String(run.served[s.id].event || "").toLowerCase()) !== -1 ? "Nobody here" : "Picked up",
               seats: here.reduce((n, b) => n + (Number(b.seats) || 0), 0),
               bookings: here.map(one) };
    });
    const homeSeats = homes ? list.reduce((n, s) => n + s.bookings.filter((b) => b.home === true).reduce((m, b) => m + b.seats, 0), 0) : undefined;
    out.routes.push({ route: rt, label: isJourney(jyB) ? journeyBusName(rt) : undefined, off: routeCancelled(rotaRow, rt), bus: seats, home: homeSeats,
                      ended: !!(run && run.ended), started: !!(run && run.started), stops: list });
  }
  /* Seats at a stop no longer on the timetable, from w2.61.0: on no route
     above, so listed on their own (fitBookingsToStops moves the ones it can). */
  const onTable = {};
  for (const s of stops) if (!s.arrival) onTable[s.id] = 1;
  out.gone = rows.filter((b) =>
    String(b.status || "").toLowerCase() !== "cancelled" && !onTable[b.stop_id]).map(one);
  out.cancelled = rows.filter((b) => String(b.status || "").toLowerCase() === "cancelled")
    .sort((a, b) => (Number(b.received) || 0) - (Number(a.received) || 0)).slice(0, 30).map(one);
  return out;
}

/* The run record for one Sunday, stop by stop, with what can be put right. */
async function coordRuns(env, me, sundayIn) {
  const today = runDay();
  const earliest = keyAddWeeks(today, -FIX_WINDOW_WEEKS);
  const key = anyToKey(sundayIn) || londonKey(new Date());
  const out = { ok: true, sunday: key, earliest: earliest, routes: [], recent: [] };
  try {
    const r = await env.DB.prepare(
      "SELECT DISTINCT sunday FROM trip_events WHERE sunday>=? AND sunday<=? " +
      "ORDER BY sunday DESC").bind(earliest, londonKey(new Date())).all();
    out.recent = (r.results || []).map((x) => x.sunday);
  } catch (e) {}
  if (key < earliest || key > londonKey(new Date())) return out;

  await ensureFixCol(env);
  /* The day's timetable without the second trip laid over it (w2.109.0):
     on a split day each run lists its own trip's stops, below. */
  const all = await getStops(env, key, { noSplit: true });
  const q = await env.DB.prepare(
    "SELECT * FROM trip_events WHERE sunday=? ORDER BY happened, id").bind(key).all();
  const rows = (q.results || []).filter((r) => String(r.status || "") !== "Undone");
  /* WHAT WAS BOOKED, BY NUMBER. A stop nobody tapped is either one nobody
     booked, where the driver app asks for no tap at all, or one with seats
     the driver did not mark. The record has to tell those apart, or every
     quiet stop reads as a missed one. */
  const booked = {};
  try {
    for (const b of await liveBookings(env, key)) {
      if (!b.stopId) continue;
      const x = booked[b.stopId] || (booked[b.stopId] = { seats: 0, stop: "" });
      x.seats += b.seats;
      if (!x.stop) x.stop = b.stop;
    }
  } catch (e) { /* the taps still show; every untapped stop reads as nobody booked */ }
  const ev = (r) => r ? ({ id: Number(r.id), event: r.event, at: Number(r.happened) || 0,
                            off: (r.off_min === null || r.off_min === undefined) ? null : Number(r.off_min),
                            status: r.status || "", note: r.fix_note || "",
                            corrected: /Corrected/.test(String(r.status || "")) }) : null;
  for (const rt of routeNames(all)) {
    const promised = await bookedTimes(env, key, rt);
    const mine = rows.filter((r) => r.route === rt);
    const trips = [];
    for (const r of mine) if (trips.indexOf(r.trip) === -1) trips.push(r.trip);
    /* A SPLIT DAY (w2.109.0, audit 22 Nov 2026): Trip 1's run shows Trip 1's
       stops and Trip 2's run Trip 2's, with Trip 2's own times. */
    let split = null, legs = { t1: "", t2: "" };
    try { split = await splitActive(env, key, rt); } catch (e) {}
    if (split) legs = splitRuns(mine);
    const legOf = (trip) => !split ? 0 : trip === legs.t1 ? 1 : trip === legs.t2 ? 2 : 0;
    const onLeg = (s, leg) => !leg || (leg === 2) === ((split.t2 || []).indexOf(s.id) !== -1);
    const runs = trips.map((trip) => {
      const tr = mine.filter((r) => r.trip === trip);
      const leg = legOf(trip);
      const start = tr.find((r) => r.event === "start") || null;
      const end = tr.find((r) => r.event === "end") || null;
      const first = start || tr[0];
      return {
        trip: trip, driver: (first && first.driver) || "", reg: (first && first.reg) || "",
        endedBy: (end && end.ended_by) || "",
        start: ev(start), end: ev(end),
        leg: leg || undefined,
        stops: stopsOnRoute(all, rt).filter((s) => !s.depart && !s.arrival && onLeg(s, leg)).map((s) => {
          const tap = tr.find((r) => isStopTap(r.event) && r.stop_id === s.id) || null;
          const bk = booked[s.id] || null;
          /* The name this number had that morning, from the tap or the seat,
             when it is not the name it has now. */
          const then = (tap && tap.stop) || (bk && bk.stop) || "";
          /* The time early or late is measured from: the one on the tap, or
             the one the passenger was given, before today's timetable. */
          const time = (tap && /^\d{1,2}:\d{2}$/.test(String(tap.scheduled || "")) && tap.scheduled) ||
                       (leg === 2 ? (split.times || {})[s.id] : s.planned ? s.time : promised[s.id]) || s.time;
          /* Skipped (w2.116.0), and whether Go to Church followed. */
          const sk = tr.find((r) => r.event === "skip" && r.stop_id === s.id) || null;
          const gone = tr.find((r) => r.event === "tochurch" && r.stop_id === s.id) || null;
          return { id: s.id, stop: s.stop, time: time, ev: ev(tap),
                   skip: sk ? { at: Number(sk.happened) || 0, church: !!gone } : undefined,
                   booked: bk ? bk.seats : 0,
                   then: then && !sameStopName(then, s.stop) ? then : "" };
        })
      };
    });
    out.routes.push({ route: rt, runs: runs });
  }
  return out;
}

/* ---- the reports ----------------------------------------------------------

   Four are answered here, from the live copy, because this is where the
   bookings, the alerts and the buses actually live. Two are the sheet's own,
   and are asked of it: the health check reads every tab, and who is carrying
   the load counts twenty six Sundays of the Rota tab. */

/* THE SHEET, BY WAY OF HERE, from w2.67.0.

   The web app's address used to be in config.js, so the driver app could
   fall back to the sheet when this server had nothing for it. config.js is
   public, so the address was too. Now config.js names /sheet on this server
   instead, and this passes the call on to the address the sheet itself sent
   on its last sync, which no page ever sees.

   It passes on what a phone could always send and nothing more. The calls
   only this server makes of the sheet are refused here, and the sheet's own
   password is never added: a phone has not got it, so neither does a call
   that came from one. The sheet's answer goes back exactly as it came.

   Only with SHEET_TOKEN set. Without it anybody holding the public token
   could send a sync naming an address of their own, and this would hand
   them what phones send. */
const RELAY_REFUSED = ["decision", "report", "pdf", "drainnow"];

async function sheetRelay(request, env, url) {
  const set = await cacheGet(env, "sheet_url");
  const to = set && String(set.url || "");
  if (!to || !sheetTokenOf(env)) return json({ ok: false, error: "no sheet" });
  let go;
  if (request.method === "GET") {
    go = fetch(to + url.search, { method: "GET", redirect: "follow" });
  } else if (request.method === "POST") {
    let body;
    try { body = JSON.parse(await request.text() || "{}"); } catch (e) { body = null; }
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ ok: false, error: "bad request" });
    if (RELAY_REFUSED.indexOf(String(body.action || "")) !== -1) return json({ ok: false, error: "bad sheet token" });
    delete body.sheetToken;
    go = fetch(to, { method: "POST", redirect: "follow",
                     headers: { "content-type": "text/plain;charset=utf-8" }, body: JSON.stringify(body) });
  } else {
    return json({ ok: false, error: "bad request" });
  }
  let text = "";
  try {
    const r = await go;
    if (!r || !r.ok) return json({ ok: false, error: "the sheet did not answer" });
    text = await r.text();
    JSON.parse(text);
  } catch (e) {
    return json({ ok: false, error: "the sheet did not answer" });
  }
  return new Response(text, { headers: {
    "content-type": "application/json;charset=UTF-8",
    "access-control-allow-origin": "*",
    "cache-control": "no-store"
  } });
}

async function sheetAsk(env, payload, capMs) {
  const set = await cacheGet(env, "sheet_url");
  const url = set && String(set.url || "");
  if (!url) return null;
  const body = JSON.stringify(Object.assign({ token: tokenOf(env) },
    sheetTokenOf(env) ? { sheetToken: sheetTokenOf(env) } : {}, payload));
  const go = fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: body })
    .then(async (r) => {
      if (!r || !r.ok) return null;
      try { return JSON.parse(await r.text()); } catch (e) { return null; }
    }).catch(() => null);
  const cap = Number((env && env.SHEET_PUSH_MS) || capMs || SHEET_PUSH_MS);
  let timer = null;
  const wait = new Promise((done) => { timer = setTimeout(() => done(null), cap); });
  return Promise.race([go, wait]).finally(() => clearTimeout(timer));
}

async function reportBookings(env) {
  const key = runSunday();
  /* Every stop of the route, Trip 2's too on a split day (w2.109.0). */
  const all = await getStops(env, key, { noSplit: true });
  const stops = pickupsAndArrivals(all).filter((s) => !s.arrival);
  const counts = bookingCounts(await liveBookings(env, key));
  const sections = [];
  let grand = 0;
  for (const rt of routeNames(stops)) {
    let sum = 0, split = null;
    try { split = await splitActive(env, key, rt); } catch (e) {}
    const t2 = new Set((split && split.t2) || []);
    const lines = stops.filter((s) => s.route === rt).map((s) => {
      const n = Number(counts[s.id]) || 0;
      sum += n;
      return s.time + "  " + s.stop + "  " + (n ? n + (n === 1 ? " person" : " people") : "nobody") +
             (split ? (t2.has(s.id) ? ", Trip 2" : ", Trip 1") : "");
    });
    grand += sum;
    sections.push({ head: rt + " Liverpool, " + sum + " booked" + (split ? ", two trips" : ""), lines: lines });
  }
  return { ok: true, name: "bookings", title: "Bookings for " + longDay(key),
           lead: grand ? grand + (grand === 1 ? " person" : " people") + " booked." : "Nobody booked yet.",
           sections: sections, foot: "Bookings close " + cutoffWordsFor(key) + "." };
}

async function reportSeats(env) {
  /* Every stop of the route, Trip 2's too on a split day (w2.109.0). */
  const all = await getStops(env, runSunday(), { noSplit: true });
  const stops = pickupsAndArrivals(all);
  const buses = await getBuses(env);
  const today = runSunday();
  let open = today;
  try { open = await busCurrentSunday(env, stops); } catch (e) {}
  const sections = [];
  let over = 0;
  for (const key of [today, open].filter((k, i, a) => a.indexOf(k) === i)) {
    const rows = await liveBookings(env, key);
    const rotaRow = await getRotaRow(env, key);
    const lines = [];
    for (const rt of routeNames(stops)) {
      if (routeCancelled(rotaRow, rt)) { lines.push(rt + ": called off."); continue; }
      const f = await seatsFor(env, key, rt, stops, buses, rotaRow, rows);
      const tail = !f.seats ? ", seats unknown"
                 : f.booked > f.seats ? ", over by " + (f.booked - f.seats)
                 : f.booked === f.seats ? ", full" : ", " + (f.seats - f.booked) + " left";
      let split = null;
      try { split = await splitActive(env, key, rt); } catch (e) {}
      if (f.seats && f.booked > f.seats && !split) over++;
      lines.push(rt + ": " + (f.reg || "no bus set") + (f.seats ? ", " + f.seats + " seats" : "") +
                 ", " + f.booked + " booked" + tail + "." +
                 (split ? " Two trips: Trip 1 " + (split.b1 || 0) + ", Trip 2 " + (split.b2 || 0) + "." : ""));
    }
    sections.push({ head: longDay(key), lines: lines });
  }
  return { ok: true, name: "seats", title: "Are we over on seats?",
           lead: over ? (over === 1 ? "One route is over." : over + " routes are over.") : "Nobody is over.",
           sections: sections, tone: over ? "bad" : "good" };
}

async function reportAlerts(env) {
  const roll = await alertRoll(env);
  if (roll.driversOff === null) {
    return { ok: true, name: "alerts", title: "Who has alerts on",
             lead: "Could not read who has alerts on" + (roll.rollError ? ": " + roll.rollError : "") + ".",
             sections: [], tone: "bad" };
  }
  const sections = [{ head: "Drivers", lines: [
    "Alerts on for " + roll.driversOn + " of " + roll.onRegister + " drivers on the register."
  ].concat(roll.driversOff.length ? ["No alerts yet: " + roll.driversOff.join(", ") + "."] : []) }];
  /* From w2.54.0 (Asim, 11 Oct 2026). On means a phone in either app,
     which is where a coordinator alert goes. */
  let coordsOff = null, coordsAll = 0;
  try {
    coordsOff = await coordUnalerted(env, []);
    const rules = await authRules(env);
    if (rules.roles.length) {
      const c = await env.DB.prepare("SELECT COUNT(*) AS n FROM drivers WHERE active = 1 AND lower(trim(role)) IN (" +
        rules.roles.map(() => "?").join(",") + ")").bind(...rules.roles).first();
      coordsAll = Number(c && c.n) || 0;
    }
  } catch (e) { coordsOff = null; }
  if (coordsOff && coordsAll) {
    sections.push({ head: "Coordinators", lines: [
      "Alerts on for " + (coordsAll - coordsOff.length) + " of " + coordsAll + " coordinators."
    ].concat(coordsOff.length ? ["No alerts yet: " + coordsOff.join(", ") + "."] : []) });
  }
  sections.push({ head: "Passengers", lines: [
    roll.passengers + " passenger phone" + (roll.passengers === 1 ? " has" : "s have") + " alerts on." ] });
  return { ok: true, name: "alerts", title: "Who has alerts on",
           lead: roll.driversOff.length ? roll.driversOff.length + " driver" +
                 (roll.driversOff.length === 1 ? " has" : "s have") + " no alerts yet."
               : "Every driver has alerts on.",
           sections: sections };
}

async function reportBuses(env) {
  const today = runSunday();
  const r = await cachedRota(env, today, 8);
  if (!r || !r.ok) {
    return { ok: true, name: "buses", title: "Which bus is on which route",
             lead: "The rota has not reached the live server. Send everything to it from the spreadsheet.",
             sections: [], tone: "bad" };
  }
  const lines = (r.rows || []).filter((x) => x.date >= today).slice(0, 8).map((x) => {
    const st = String(x.status || "");
    const off = (rt) => st === "Cancelled/declined" || st === rt + " cancelled";
    return shortDay(x.date) + ":  North " + (off("North") ? "off" : (x.northBus || "not known")) +
           ",  South " + (off("South") ? "off" : (x.southBus || "not known"));
  });
  return { ok: true, name: "buses", title: "Which bus is on which route",
           sections: [{ head: "The next " + lines.length + " Sundays", lines: lines }],
           foot: "The rotation swaps every calendar month. A bus written against a Sunday wins for that Sunday." };
}

/* The live server's own half of "is everything working". */
async function liveHealthLines(env) {
  const bad = [], good = [];
  good.push("Live server " + SCRIPT_VERSION + ".");
  try {
    const c = await cacheGet(env, "clock");
    const ago = (c && c.at) ? Math.round((Date.now() - Number(c.at)) / 1000) : null;
    if (ago === null) bad.push("The live server's clock has never ticked. Add the Cron Trigger (every minute) in Cloudflare.");
    else if (ago > 180) bad.push("The live server's clock last ticked " + Math.round(ago / 60) + " minutes ago.");
    else good.push("The live server's clock is ticking.");
  } catch (e) {}
  try {
    const k = await cacheGet(env, "poke");
    if (k && k.at && k.ok === false) {
      const u = await sheetUrlKept(env);
      const m = /\/s\/([^/]+)\/exec/.exec(u);
      bad.push("The last time it asked the sheet to collect, the sheet did not answer. " +
               (m ? "It knocks on the web app ending \u2026" + m[1].slice(-6) + ". In Apps Script, " +
                    "Deploy, Manage deployments must show that one, with Who has access: Anyone; " +
                    "if it shows another, put that one's Web app URL in the Script Property WEB_APP_URL " +
                    "and Send everything to the live server now."
                  : "It has no address for the sheet. Send everything to the live server now."));
    }
  } catch (e) {}
  const waits = [];
  for (const [label, sql] of [
    ["booking", "SELECT COUNT(*) AS n FROM bookings WHERE synced < 1"],
    ["stop tap", "SELECT COUNT(*) AS n FROM trip_events WHERE synced < 1"],
    ["walkaround", "SELECT COUNT(*) AS n FROM checks_in WHERE synced = 0"],
    ["rota request", "SELECT COUNT(*) AS n FROM requests WHERE synced < 1"],
    ["coordinator change", "SELECT COUNT(*) AS n FROM coord_actions WHERE synced < 1"],
    ["parked reading", "SELECT COUNT(*) AS n FROM parked WHERE synced < 1"]
  ]) {
    try {
      const r = await env.DB.prepare(sql).first();
      const n = Number((r && r.n) || 0);
      if (n) waits.push(n + " " + label + (n === 1 ? "" : "s"));
    } catch (e) {}
  }
  if (waits.length) bad.push("Not on the sheet yet: " + waits.join(", ") + ".");
  const refused = await keyRefusedLines(env);
  if (refused.length) bad.push(keyRefusedWords(refused));
  else good.push("Everything phones have done is on the sheet.");
  try {
    const c = await cacheGet(env, "cache_rota");
    const m = (c && c.builtAt) ? Math.round((Date.now() - Number(c.builtAt)) / 60000) : null;
    if (m === null) bad.push("The rota has never been sent to the live server.");
    else if (m > 360) bad.push("The live server's rota is " + Math.round(m / 60) + " hours old.");
    else good.push("The live server's rota is " + (m < 1 ? "under a minute" : m + " minute" + (m === 1 ? "" : "s")) + " old.");
  } catch (e) {}
  try {
    const none = await driversUnalerted(env);
    if (none.length) bad.push("Alerts on no phone: " + none.join(", ") + ".");
    else good.push("Every active driver has alerts on a phone.");
  } catch (e) {}
  return { bad: bad, good: good };
}

async function reportFromSheet(env, name, title) {
  const got = await sheetAsk(env, { action: "report", name: name }, SHEET_REPORT_MS);
  const rep = got && got.ok === true && got.report;
  const mine = name === "health" ? await liveHealthLines(env) : null;
  if (!rep) {
    const sections = [];
    if (mine && mine.bad.length) sections.push({ head: "Live server: needs attention", tone: "bad", lines: mine.bad });
    if (mine && mine.good.length) sections.push({ head: "Live server: fine", tone: "good", lines: mine.good });
    return { ok: true, name: name, title: title, tone: "bad", sheetDown: true,
             lead: "The spreadsheet did not answer in " + Math.round(SHEET_REPORT_MS / 1000) +
                   " seconds.",
             sections: sections };
  }
  const out = { ok: true, name: name, title: rep.title || title, lead: rep.lead || "",
                sections: (rep.sections || []).slice(), foot: rep.foot || "", tone: rep.tone || "" };
  if (mine) {
    if (mine.bad.length) {
      out.sections.unshift({ head: "Live server: needs attention", tone: "bad", lines: mine.bad });
      out.tone = "bad";
    }
    out.sections.push({ head: "Live server: fine", tone: "good", lines: mine.good });
  }
  return out;
}

/* ---- PDF reports, from w2.37.0 ----------------------------------------------

   The sheet holds the whole record, so it gathers each report and keeps the
   finished file in Drive. This only carries the two calls, after the PIN. */
const PDF_SHEET_MS = 40000;
const PDF_NAMES = ["outstanding", "fleet", "sunday", "summary"];
const PDF_MAX_CHARS = 11 * 1024 * 1024;   /* base64 of the sheet's 8 MB */

async function coordPdf(env, me, body) {
  const name = String(body.name || "");
  if (PDF_NAMES.indexOf(name) === -1) return { ok: false, error: "no such report" };
  const got = await sheetAsk(env, { action: "pdf", step: "data", name: name,
                                    from: String(body.from || ""), to: String(body.to || "") }, PDF_SHEET_MS);
  if (!got) return { ok: false, error: "The spreadsheet did not answer." };
  if (got.ok !== true) return { ok: false, error: String(got.error || "The spreadsheet could not make that report.") };
  return { ok: true, report: got.report };
}

async function coordPdfSave(env, me, body) {
  const f = body.file || {};
  const data = String(f.data || "");
  if (!data || data.length > PDF_MAX_CHARS) return { ok: false, error: "That file is empty or too big." };
  const got = await sheetAsk(env, { action: "pdf", step: "save", who: me.name,
                                    file: { name: String(f.name || ""), data: data } }, PDF_SHEET_MS);
  if (!got) return { ok: false, error: "The spreadsheet did not answer. The PDF is not in Drive." };
  if (got.ok !== true) return { ok: false, error: String(got.error || "The spreadsheet did not keep it.") };
  return { ok: true, url: String(got.url || ""), name: String(got.name || "") };
}

async function coordReport(env, me, name) {
  if (name === "bookings") return reportBookings(env);
  if (name === "seats") return reportSeats(env);
  if (name === "alerts") return reportAlerts(env);
  if (name === "buses") return reportBuses(env);
  if (name === "health") return reportFromSheet(env, "health", "Is everything working?");
  if (name === "load") return reportFromSheet(env, "load", "Who is carrying the load");
  /* From w2.26.0: three more off the Minibus menu, built by the same code. */
  if (name === "tapping") return reportFromSheet(env, "tapping", "Who is tapping");
  if (name === "live") return reportFromSheet(env, "live", "Is the live server working?");
  if (name === "remind") return reportFromSheet(env, "remind", "Duty reminders");
  return { ok: false, error: "no such report" };
}

/* ---- the acts --------------------------------------------------------------

   Each one checks what it has been asked against what every phone can see
   right now, and refuses in a sentence before anything is written. What it
   hands back is the statements to run with the action's own row, so the two
   land together or not at all. */

/* A Sunday as every phone sees it now: the shelf's copy with anything still
   on its way laid over it, or the rota table if the shelf cannot answer. */
async function currentRota(env, key) {
  try {
    const r = await cachedRota(env, key, 1);
    if (r && r.ok) {
      const row = (r.rows || []).find((x) => x.date === key);
      if (row) return rotaNorm(row, true);
    }
  } catch (e) {}
  const raw = await getRotaRow(env, key);
  return raw ? rotaNorm(raw, false) : null;
}

/* HAND OVER ON A SPECIAL EVENT'S NIGHT (w2.223.0, Asim, 31 Dec 2026): the
   run, open or over with its parked mileage still to key, given to another driver.
   The run's record, its Trip Events start row and the parked mileage ask follow
   the new driver from then on. Nothing goes to the sheet's rota. */
async function actSpHand(env, me, act) {
  const sp = evHandSp(String(act.sunday || "")) || specialRunning();
  if (!sp) return { ok: false, error: "No event is running." };
  const route = String(act.route || "").trim();
  const d = await env.DB.prepare("SELECT name FROM drivers WHERE active=1 AND lower(name)=lower(?)")
    .bind(String(act.to || "").trim()).first();
  if (!d) return { ok: false, error: "Pick a driver from the list." };
  const to = String(d.name);
  const set = { [route === "South" ? "southCover" : "northCover"]: to };
  const hand = await handoverPlan(env, me, sp.key, { north: sp.north || "", south: sp.south || "" }, { handover: route }, set);
  if (hand.error) return { ok: false, error: hand.error };
  /* A driver's own ask, approved (as on a Sunday). */
  if (act.ask) {
    await ensureHandAsks(env);
    const ask = askOf(await env.DB.prepare("SELECT * FROM handasks WHERE id=?").bind(String(act.ask)).first());
    if (!ask || ask.status !== "pending" || ask.trip !== hand.trip) return { ok: false, error: askAnswered(ask) };
    hand.stmts.push(env.DB.prepare("UPDATE handasks SET status='approved', by_name=?, done_at=? WHERE id=?")
      .bind(me.name, Date.now(), ask.id));
    hand.words = hand.words.replace(/\.$/, ", asked by " + ask.from + ".");
  }
  return { ok: true, sunday: sp.key, local: "handed", body: { sunday: sp.key, route: hand.route, from: hand.from, to: hand.to, note: hand.note },
           words: hand.words.replace(/^/, String(sp.name || "") + " "), stmts: hand.stmts,
           after: async () => {
             try {
               const r = await wake(env, await driverWakeSubs(env, hand.to), "handed|" + sp.key + "|" + hand.route + "|" + hand.trip);
               await trail(env, { once: "d|handed|" + sp.key + "|" + hand.route + "|" + hand.trip + "|" + hand.to,
                                  title: hand.route + " run handed to you",
                                  body: "To " + hand.to + ": " + trailPhones(r) + ".", not: [hand.to] });
             } catch (e) {}
           } };
}

async function actRota(env, me, act) {
  const key = anyToKey(act.sunday);
  if (!key || !isSundayKey(key)) return { ok: false, error: "That is not a Sunday." };
  if (key < runSunday()) return { ok: false, error: "That Sunday has been and gone. Its record stays as it is." };

  const s = act.set || {};
  const set = {};
  const d = await env.DB.prepare("SELECT name FROM drivers WHERE active=1").all();
  const names = {};
  for (const x of (d.results || [])) names[String(x.name || "").trim().toLowerCase()] = String(x.name).trim();
  for (const f of ROTA_DRIVER_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(s, f)) continue;
    const v = String(s[f] == null ? "" : s[f]).trim();
    if (v && !names[v.toLowerCase()]) return { ok: false, error: v + " is not an active driver on the Drivers tab." };
    set[f] = v ? names[v.toLowerCase()] : "";
  }
  const buses = await getBuses(env);
  const regs = {};
  for (const b of buses) if (b.active) regs[String(b.reg).toUpperCase()] = b.reg;
  for (const f of ["northBus", "southBus"]) {
    if (!Object.prototype.hasOwnProperty.call(s, f)) continue;
    const v = String(s[f] == null ? "" : s[f]).trim();
    if (v && !regs[v.toUpperCase()]) return { ok: false, error: v + " is not an active bus on the Buses tab." };
    set[f] = v ? regs[v.toUpperCase()] : "";
  }
  if (Object.prototype.hasOwnProperty.call(s, "status")) {
    const v = String(s.status || "").trim();
    if (v !== "running" && ROTA_OFF.indexOf(v) === -1) return { ok: false, error: "unknown status" };
    /* NOT ONCE ITS RUN IS OVER (w2.199.0, grid test, audit PR 1-304). Called
       off after the bus is back, the passengers it carried were told "No bus
       today", twice, and missed next Sunday's booking nudge. */
    if (v !== "running" && key === londonKey(new Date())) {
      for (const rt of v === "Cancelled/declined" ? ["North", "South"] : [v.split(" ")[0]]) {
        /* Its Trip 2 too, on a day with two trips. */
        let over = false;
        try {
          const ph = await splitPhase(env, key, rt);
          over = (await splitActive(env, key, rt)) ? !!ph.t2Ended : !!ph.t1Ended;
        } catch (e) { over = false; }
        if (over) return { ok: false, error: "The " + rt + " run is over." };
      }
    }
    set.status = v;
  }
  const note = String(act.note || "").replace(/\s+/g, " ").trim().slice(0, 300);
  /* From w2.35.0 a note already there, changed or taken off. The sheet's own
     lines are left to the sheet: a Swapped line is what the rota reads a
     swap back from, and PROTECTED is what keeps a Sunday as it is. */
  let noteEdit = null;
  if (act.noteEdit && typeof act.noteEdit === "object") {
    const was = noteLine(act.noteEdit.was), now = noteLine(act.noteEdit.now);
    if (!was) return { ok: false, error: "Pick a note." };
    /* A line typed longer on the Rota tab can stay as long; it is never cut. */
    const most = Math.max(300, was.length);
    if (now.length > most) return { ok: false, error: "Notes are " + most + " characters at most." };
    if (ROTA_NOTE_OWN.test(was) || ROTA_NOTE_OWN.test(now)) {
      return { ok: false, error: "Swapped and PROTECTED lines are changed on the Rota tab." };
    }
    if (now === was) return { ok: false, error: "Nothing to change." };
    noteEdit = { was: was, now: now };
  }
  if (!Object.keys(set).length && !note && !noteEdit) return { ok: false, error: "Nothing to change." };

  const cur = await currentRota(env, key);
  if (!cur) {
    return { ok: false, error: "That Sunday is not on the live server's copy of the rota yet. " +
                               "On the sheet: Minibus, Rota and setup, Send everything to the live server now." };
  }
  if (set.status === "running") {
    const reqs = await coordRequestsView(env, { noCandidates: true });
    set.status = runningStatus(rotaApplySet(cur, { set: Object.assign({}, set, { status: cur.status }) }),
                               reqs.some((r) => r.sunday === key && r.status === "Pending"));
  }
  if (noteEdit) {
    const flat = String(cur.notes || "").split("\n").map(noteLine);
    if (flat.indexOf(noteEdit.was) === -1) {
      return { ok: false, error: "That note is not on the live server's copy." };
    }
    if (noteEdit.now && flat.indexOf(noteEdit.now) !== -1) return { ok: false, error: "That note is there already." };
  }
  /* HAND OVER (w2.76.0): the route's cover becomes the driver taking the run,
     and the run goes with it. */
  let hand = null;
  if (act.handover) {
    hand = await handoverPlan(env, me, key, cur, act, set);
    if (hand.error) return { ok: false, error: hand.error };
  }
  const next = rotaApplySet(cur, { set: set, note: hand ? hand.note : note, noteEdit: noteEdit });

  /* One man, one bus, one morning. A run handed to the man whose own run
     that morning is over is the exception. */
  const nDrv = next.northCover || next.north, sDrv = next.southCover || next.south;
  if (nDrv && sDrv && sameName(nDrv, sDrv) && !(hand && hand.otherDone)) {
    return { ok: false, error: nDrv + " cannot drive both routes that morning." };
  }
  if (hand && act.ask) {
    await ensureHandAsks(env);
    const ask = askOf(await env.DB.prepare("SELECT * FROM handasks WHERE id=?").bind(String(act.ask)).first());
    if (!ask || ask.status !== "pending" || ask.trip !== hand.trip) {
      return { ok: false, error: askAnswered(ask) };
    }
    hand.stmts.push(env.DB.prepare("UPDATE handasks SET status='approved', by_name=?, done_at=? WHERE id=?")
      .bind(me.name, Date.now(), ask.id));
    hand.words = hand.words.replace(/\.$/, ", asked by " + ask.from + ".");
  }
  if (hand) {
    /* MORNING ONLY (w2.106.0, Asim, 22 Nov 2026): the run goes back to the
       driver it came from once the morning's last trip has ended (Trip 2 on
       a split day), with the parked mileage and the return. Full day, the
       default, stays with the new driver as before. */
    const morning = act.span === "morning" && !hand.same;
    if (morning) hand.words = hand.words.replace(/\.$/, ", morning only.");
    const field = hand.route === "South" ? "southCover" : "northCover";
    return { ok: true, sunday: key, body: { sunday: key, set: set, note: hand.note, handover: hand.route, span: morning ? "morning" : "day" },
             tell: [hand.from], words: hand.words, stmts: hand.stmts,
             after: async () => {
               await reapplyRawRota(env, [key]);
               if (morning) {
                 try {
                   await handBackAdd(env, { sunday: key, route: hand.route, trip: hand.trip, to: hand.to,
                                            back: hand.from, cover: String(cur[field] || ""), field, by: me.name, at: Date.now() });
                 } catch (e) {}
               }
               if (hand.same) return;
               /* The new driver gets his own push, not "Change by". */
               try {
                 const r = await wake(env, await driverWakeSubs(env, hand.to),
                                      "handed|" + key + "|" + hand.route + "|" + hand.trip);
                 await trail(env, { once: "d|handed|" + key + "|" + hand.route + "|" + hand.trip + "|" + hand.to,
                                    title: hand.route + " run handed to you",
                                    body: "To " + hand.to + ": " + trailPhones(r) + ".", not: [hand.to] });
               } catch (e) {}
             } };
  }
  const nBus = busResolve(key, "North", next.northBus, buses), sBus = busResolve(key, "South", next.southBus, buses);
  if (("northBus" in set || "southBus" in set) && nBus && sBus && nBus === sBus) {
    return { ok: false, clash: nBus,
             error: nBus + " is already on " + ("northBus" in set ? "South" : "North") + " that Sunday." };
  }

  const body = { sunday: key, set: set, note: note };
  if (noteEdit) body.noteEdit = noteEdit;
  /* Everybody down to drive that Sunday, before the change and after it. */
  let tell = [];
  for (const x of [cur, next]) {
    for (const f of ROTA_DRIVER_FIELDS) if (x && x[f]) tell.push(String(x[f]));
  }
  /* A BUS CHANGE OR SWAP IS TOLD, from w2.102.0 (Asim, 22 Nov 2026): the
     driver of each route whose bus is now a different one is told once, his
     own route's line, Driver App or else email. A change of buses alone
     tells no other driver. */
  const busTold = busChangeTold(key, cur, next, set, nBus, sBus, buses);
  const busOnly = Object.keys(set).every((f) => f === "northBus" || f === "southBus") && !note && !noteEdit;
  if (busTold.length && busOnly) tell = [];
  /* THE MORNING ONLY HAND BACK (w2.109.0, audit 22 Nov 2026): told to the
     driver it goes back to and the one who drove it, not every driver down
     that Sunday, and not as a coordinator's change. */
  const hb = act.handBack && typeof act.handBack === "object" ? act.handBack : null;
  if (hb) tell = [String(hb.back || ""), String(hb.from || "")].filter(Boolean);
  /* MORNING ONLY ON A COVER, today, from w2.109.0 (audit 22 Nov 2026):
     between Trip 1 and Trip 2 there is no run to hand over, so the cover
     takes Morning only too, and goes back the same way once Trip 2 ends. */
  let coverMorning = null;
  if (!hb && act.span === "morning" && key === londonKey(new Date())) {
    const f = ["northCover", "southCover"].find((x) => x in set && set[x]);
    if (f) {
      const rt = f === "southCover" ? "South" : "North";
      const back = String((rt === "South" ? (cur.southCover || cur.south) : (cur.northCover || cur.north)) || "").trim();
      if (back && !sameName(back, set[f])) coverMorning = { sunday: key, route: rt, trip: "", to: set[f], back: back,
                                                          cover: String(cur[f] || ""), field: f, by: me.name, at: Date.now() };
    }
  }
  let words = hb ? note : rotaWords(key, cur, set, note, noteEdit);
  if (coverMorning) words = words.replace(/\.$/, ", morning only.");
  if (coverMorning) body.span = "morning";
  return { ok: true, sunday: key, body: body, tell: tell,
           title: hb ? String(hb.route || "") + " handed back" : undefined,
           words: words,
           after: async () => {
             await reapplyRawRota(env, [key]);
             if (coverMorning) { try { await handBackAdd(env, coverMorning); } catch (e) {} }
             if (busTold.length) { try { await tellDriversEach(env, me, busTold); } catch (e) {} }
           } };
}

/* Each route running that Sunday whose bus is now a different one, with
   the driver down for it: [{ name, title, body }]. */
const BUS_TELL_TITLE = "Bus changed";
function busChangeTold(key, cur, next, set, nBus, sBus, buses) {
  if (!("northBus" in set) && !("southBus" in set)) return [];
  const was = { North: busResolve(key, "North", cur.northBus, buses),
                South: busResolve(key, "South", cur.southBus, buses) };
  const now = { North: nBus, South: sBus };
  const st = String(next.status || "");
  const out = [];
  for (const rt of ["North", "South"]) {
    if (!now[rt] || now[rt] === was[rt]) continue;
    if (st === "Cancelled/declined" || st === rt + " cancelled") continue;
    const drv = String((rt === "North" ? (next.northCover || next.north) : (next.southCover || next.south)) || "").trim();
    if (!drv) continue;
    out.push({ name: drv, title: BUS_TELL_TITLE,
               body: shortDay(key) + " " + rt + " bus: " + now[rt] + (was[rt] ? " (was " + was[rt] + ")." : ".") });
  }
  return out;
}

/* ---- THE ROTA PLAN, from w2.100.0 (Asim, 19 Nov 2026) -------------------

   A list of names for each route, repeated Sunday after Sunday from a start
   Sunday, with any Sunday changed by hand on top (over). A name may be in a
   list more than once, and on both lists. One action writes every Sunday it
   changes. A Sunday with a cover, a request, a status other than Confirmed
   or No driver assigned, or a PROTECTED note is left as it is. The plan is
   kept here for the app, and on the sheet for the Sundays it adds later. */
const PLAN_MAX = 16;

function planName(plan, key, route) {
  const o = plan.over && plan.over[key];
  if (o && o[route]) return o[route];
  const list = route === "South" ? plan.south : plan.north;
  if (!list || !list.length) return "";
  const p = keyParts(key), q = keyParts(plan.start);
  const w = Math.round((Date.UTC(p.y, p.mo - 1, p.d) - Date.UTC(q.y, q.mo - 1, q.d)) / 604800000);
  return list[((w % list.length) + list.length) % list.length];
}

function planKept(n, pendingSundays, key) {
  if (n.northCover || n.southCover) return true;
  if (["", "Confirmed", "No driver assigned"].indexOf(n.status) === -1) return true;
  if (pendingSundays[key]) return true;
  return String(n.notes || "").split("\n").some((l) => /^protected\b/i.test(noteLine(l)));
}

async function actRotaPlan(env, me, act) {
  const start = anyToKey(act.start);
  if (!start || !isSundayKey(start)) return { ok: false, error: "Pick the first Sunday." };
  if (start < runSunday()) return { ok: false, error: "That Sunday has been and gone." };
  const d = await env.DB.prepare("SELECT name FROM drivers WHERE active=1").all();
  const names = {};
  for (const x of (d.results || [])) names[String(x.name || "").trim().toLowerCase()] = String(x.name).trim();
  const one = (v) => {
    const t = String(v == null ? "" : v).trim();
    return t && names[t.toLowerCase()] ? names[t.toLowerCase()] : null;
  };
  const plan = { start: start, north: [], south: [], over: {} };
  for (const [rt, f] of [["North", "north"], ["South", "south"]]) {
    const list = Array.isArray(act[f]) ? act[f] : [];
    if (!list.length) return { ok: false, error: "Add a driver to " + rt + "." };
    if (list.length > PLAN_MAX) return { ok: false, error: rt + " takes " + PLAN_MAX + " names at most." };
    for (const v of list) {
      const n = one(v);
      if (!n) return { ok: false, error: String(v || "") + " is not an active driver on the Drivers tab." };
      plan[f].push(n);
    }
  }
  const over = (act.over && typeof act.over === "object") ? act.over : {};
  for (const k of Object.keys(over)) {
    const key = anyToKey(k);
    if (!key || !isSundayKey(key) || key < start) continue;
    for (const rt of ["North", "South"]) {
      const v = over[k] && over[k][rt];
      if (!v) continue;
      const n = one(v);
      if (!n) return { ok: false, error: String(v) + " is not an active driver on the Drivers tab." };
      (plan.over[key] = plan.over[key] || {})[rt] = n;
    }
  }

  /* The window the app reads, so the plan sees what the screen showed. */
  const rota = await cachedRota(env, keyAddWeeks(runSunday(), -12), 64);
  if (!rota || !rota.ok) return { ok: false, error: "The rota has not reached the live server." };
  const reqs = await coordRequestsView(env, { noCandidates: true });
  const pend = {};
  for (const q of reqs) if (q.status === "Pending") pend[q.sunday] = true;
  const changes = [];
  for (const row of (rota.rows || [])) {
    if (!row || row.date < start) continue;
    const n = rotaNorm(row, true);
    if (planKept(n, pend, row.date)) continue;
    const N = planName(plan, row.date, "North"), S = planName(plan, row.date, "South");
    if (N && S && sameName(N, S)) return { ok: false, error: N + " is on both routes on " + shortDay(row.date) + "." };
    const set = {};
    if (N !== n.north) set.north = N;
    if (S !== n.south) set.south = S;
    if (Object.keys(set).length) changes.push({ sunday: row.date, set: set, was: { north: n.north, south: n.south } });
  }
  const had = await cacheGet(env, "rota_plan");
  const same = had && JSON.stringify([had.start, had.north, had.south, had.over || {}]) ===
                      JSON.stringify([plan.start, plan.north, plan.south, plan.over]);
  if (!changes.length && same) return { ok: false, error: "Nothing to change." };

  /* The coordinators' line names the Sundays in the next seven days. */
  const soon = keyAddWeeks(londonKey(new Date()), 1);
  const lines = [];
  const affected = [];
  for (const c of changes) {
    for (const [f, rt] of [["north", "North"], ["south", "South"]]) {
      if (!(f in c.set)) continue;
      if (c.sunday <= soon) lines.push(shortDay(c.sunday) + " " + rt + ": " + (c.set[f] || "nobody") + (c.was[f] ? " (was " + c.was[f] + ")" : "") + ".");
      if (c.set[f]) affected.push(c.set[f]);
      if (c.was[f]) affected.push(c.was[f]);
    }
  }
  const words = "Rota from " + shortDay(start) + ": " +
    (changes.length ? changes.length + " Sunday" + (changes.length === 1 ? "" : "s") + " changed." : "pattern saved.") +
    (lines.length ? " " + lines.join(" ") : "");
  const keep = Object.assign({}, plan, { at: Date.now(), by: me.name });
  /* Every driver whose Sundays change, on any date, is told once on his own
     (w2.101.0, Asim, 20 Nov 2026), not with the coordinators' line. */
  return { ok: true, sunday: start, tell: [], words: words,
           body: { sunday: start, plan: plan, changes: changes.map((c) => ({ sunday: c.sunday, set: c.set })) },
           stmts: [cachePut(env, "rota_plan", keep)],
           reply: { changed: changes.length },
           after: async () => {
             await reapplyRawRota(env, changes.map((c) => c.sunday));
             try { await planTellDrivers(env, me, affected); } catch (e) {}
           } };
}

/* "Rota updated" to each driver named before or after on a Sunday the plan
   changed: his Driver App, and an email from the sheet when no phone of his
   took it. Coordinators have the Change by line already. */
const PLAN_TELL = { title: "Rota updated", body: "Check your Sundays in Driving rota." };
async function planTellDrivers(env, me, names) {
  return tellDriversEach(env, me, names.map((n) => ({ name: n, title: PLAN_TELL.title, body: PLAN_TELL.body })), "plan");
}

/* One alert to each driver named, [{ name, title, body }], the first line
   for a name standing: his Driver App, and an email from the sheet when no
   phone of his took it. Not the maker, not a coordinator (the Change by line
   reaches them), not a driver who is not active. From w2.102.0, the plan's
   own sender made general for the bus change. */
/* noMail (w2.114.0): the sheet asked (drivertell) and emails a name no phone
   took itself, in its own fuller words. */
/* withLeads (w2.118.0): a coordinator on the list is told too, for the
   Wednesday duty alert, which is about his own Sunday at the wheel. */
/* Where a driver's tap on each of these opens (w2.151.0): a duty or rota
   change opens the Rota, today's run (two trips, a moved stop, Leave
   Church) opens Stops and bookings. */
function tellDriverGo(tag, title) {
  if (tag === "plan") return title === PLAN_TELL.title ? "rota" : "stops";
  if (["split", "trip2", "move", "moveback", "sptonight", "sptime", "added", "gone"].indexOf(tag) !== -1) return "stops";
  return "rota";   /* wedduty, sheet (duty changed, now driving, request decided), Bus changed */
}

async function tellDriversEach(env, me, list, tag, noMail, withLeads) {
  const q = await env.DB.prepare("SELECT name FROM drivers WHERE active=1").all();
  const on = (q.results || []).map((d) => String(d.name || "").trim().toLowerCase());
  const named = list.map((x) => String(x.name || "").trim())
    .filter((n, i, all) => n && all.findIndex((m) => sameName(m, n)) === i);
  const who = (withLeads ? named : await changeDriverNames(env, "rota", { tell: named }))
    .filter((n) => !sameName(n, me.name) && on.indexOf(n.toLowerCase()) !== -1);
  const pushed = [], mailed = [];
  if (!who.length) return { pushed, mailed };
  const keys = await vapidKeys(env);
  const stamp = (tag || "bus") + "-" + Date.now().toString(36);
  const groups = {};
  for (const n of who) {
    const x = list.find((y) => sameName(y.name, n));
    const g = x.title + "\n" + x.body;
    if (!groups[g]) {
      groups[g] = { names: [], heard: [],
                    msg: coordAlertOf({ id: stamp + (Object.keys(groups).length ? "-" + Object.keys(groups).length : ""),
                                        kind: "change", title: x.title, body: x.body }) };
    }
    groups[g].names.push(n);
  }
  for (const g of Object.values(groups)) {
    const one = Object.assign({}, g.msg, { url: driverUrl(tellDriverGo(tag, g.msg.title)) });
    for (const n of g.names) {
      for (const sub of await driverWakeSubs(env, n)) {
        const box = ((await cacheGet(env, coordBoxKey(sub.endpoint))) || [])
          .filter((m) => m && Date.now() - (Number(m.at) || 0) < COORD_ALERT_MAX_AGE_MS);
        box.push(one);
        while (box.length > COORD_BOX_MAX) box.shift();
        await cachePut(env, coordBoxKey(sub.endpoint), box).run();
        if (await pushOne(env, sub, keys)) {
          if (g.heard.indexOf(n) === -1) g.heard.push(n);
          await rcptQueue(env, sub, (tag || "bus") + "|" + g.msg.id, n);
        }
      }
    }
    const missed = g.names.filter((n) => g.heard.indexOf(n) === -1);
    if (missed.length && !noMail) await contactMail(env, me, g.msg, missed);
    if (g.heard.length) { try { await sentNote(env, { g: (tag || "bus") + "|" + g.msg.id, title: g.msg.title, who: g.heard, words: g.msg.body }); } catch (e) {} }
    pushed.push(...g.heard); mailed.push(...missed);
  }
  return { pushed, mailed };
}

/* What a hand over needs, checked before anything is written: today's run on
   the route, started, and still open or with its parked mileage still to key;
   an active driver who is not holding it already and is not out on the other
   route. Answers the statements that move the run, or an error. */
async function handoverPlan(env, me, key, cur, act, set) {
  const route = String(act.handover || "").trim();
  if (route !== "North" && route !== "South") return { error: "Pick North or South." };
  const field = route === "South" ? "southCover" : "northCover";
  const to = String(set[field] || "").trim();
  const others = Object.keys(set).filter((f) => f !== field);
  if (!to || others.length) return { error: "Choose who takes the run." };
  /* A SPECIAL EVENT'S NIGHT (w2.223.0, Asim, 31 Dec 2026: "I need to formally
     hand it over to him", the Crossover's drop-off driven by another): its
     run, while it is running, handed over as a Sunday's is. No bus change. */
  const sp = evHandSp(key);
  const night = !!sp;
  if (!night && (key !== runSunday() || key !== londonKey(new Date()) || londonParts(new Date()).dow !== 0)) {
    return { error: "Only today's run can be handed over." };
  }
  if (night && act.bus) return { error: "Only the driver can be changed tonight." };
  const t = await tripState(env, key, route);
  if (!t || !t.trip || !t.started) return { error: "The " + route + " run has not started." };
  const from = String(t.driver || "").trim();
  /* A REPLACEMENT BUS (w2.79.0, Asim, 3 Nov 2026): one of ours, nothing more
     asked; a hired one, its reg and seats. No walkaround. */
  let bus = null;
  if (act.bus && typeof act.bus === "object") {
    bus = await busPick(env, key, route, t, act.bus);
    if (bus.error) return { error: bus.error };
  }
  if (sameName(from, to) && !bus) return { error: to + " has the " + route + " run already." };
  if (bus && t.ended) return { error: "The " + route + " run is over." };
  if (t.ended && night) {
    /* Over, until its parked mileage is keyed: that is who is asked for it. */
    const open = (await parkedOpenEvents(env, Date.now())).filter((o) => o.day === key && o.reg === String(t.reg0 || t.reg || "").toUpperCase())[0];
    if (!open || open.parked) return { error: "The " + route + " run is over and its parked mileage is in." };
  } else if (t.ended) {
    const open = (await parkedOpen(env)).filter((o) => o.reg === String(t.reg0 || t.reg || "").toUpperCase())[0];
    if (!open || open.parked) return { error: "The " + route + " run is over and its parked mileage is in." };
  }
  const ot = route === "North" ? "South" : "North";
  const o = await tripState(env, key, ot);
  const oDrv = (o && o.started) ? String(o.driver || "")
             : String((ot === "South" ? (cur.southCover || cur.south) : (cur.northCover || cur.north)) || "");
  let otherDone = false;
  if (oDrv && sameName(oDrv, to) && !sameName(from, to)) {
    if (!(o && o.started && o.ended)) return { error: to + " is driving " + ot + (night ? "." : " this morning.") };
    otherDone = true;
  }
  await ensureHandovers(env);
  await ensureRunPhones(env);
  const now = Date.now(), hhmm = londonHHMM(new Date(now));
  const same = sameName(from, to);
  const busLine = bus ? "Bus " + bus.reg + (bus.hired ? " (hired, " + bus.seats + " seats)" : "") + " (was " + (t.reg || "not known") + ")." : "";
  const line = same
    ? route + " bus changed at " + hhmm + " by " + me.name + ". " + busLine
    : route + " run handed to " + to + " at " + hhmm + " by " + me.name + " (was " + (from || "nobody") + ")." + (bus ? " " + busLine : "");
  const stmts = [
    env.DB.prepare("INSERT INTO handovers (trip, sunday, route, from_driver, to_driver, by_name, at, reg, seats, hired) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .bind(t.trip, key, route, from, to, me.name, now, bus ? bus.reg : "", bus ? bus.seats : 0, bus && bus.hired ? 1 : 0),
    /* The new driver's phone takes the run at once. */
    env.DB.prepare("DELETE FROM run_phones WHERE trip=?").bind(t.trip)
  ];
  if (await ensureFixCol(env)) {
    stmts.push(env.DB.prepare(
      "UPDATE trip_events SET fix_note=CASE WHEN fix_note='' THEN ? ELSE fix_note || ' ' || ? END, synced=0 " +
      "WHERE trip=? AND event='start' AND status<>'Undone'").bind(line, line, t.trip));
  }
  const busWords = bus ? "bus " + bus.reg + (bus.hired ? " (hired, " + bus.seats + " seats)" : "") : "";
  return { route, from, to, otherDone, stmts, note: line, trip: t.trip, same, bus,
           words: same ? route + ": " + busWords + "."
                       : route + ": run handed to " + to + " (was " + (from || "nobody") + ")" + (bus ? ", " + busWords : "") + "." };
}

/* The replacement bus a hand over names: { reg } for one of ours, or
   { hired: true, reg, seats }. Answers { reg, seats, hired } or an error. */
async function busPick(env, key, route, t, b) {
  const reg = String(b.reg || "").toUpperCase().replace(/\s+/g, " ").trim();
  if (!reg) return { error: "Type the reg." };
  if (!/^[A-Z0-9 ]{2,10}$/.test(reg)) return { error: "Type the reg, e.g. AB12 CDE." };
  if (reg.replace(/ /g, "") === String(t.reg || "").toUpperCase().replace(/\s+/g, "")) {
    return { error: reg + " is on the " + route + " run already." };
  }
  const buses = await getBuses(env);
  const ours = buses.filter((x) => x.active && String(x.reg).toUpperCase().replace(/\s+/g, "") === reg.replace(/ /g, ""))[0];
  if (!b.hired && !ours) return { error: reg + " is not an active bus on the Buses tab." };
  const ot = route === "North" ? "South" : "North";
  const o = await tripState(env, key, ot);
  if (o && o.started && !o.ended && String(o.reg || "").toUpperCase().replace(/\s+/g, "") === reg.replace(/ /g, "")) {
    return { error: reg + " is on the " + ot + " run." };
  }
  if (ours) return { reg: ours.reg, seats: Number(ours.seats) || 0, hired: false };
  const n = Number(String(b.seats == null ? "" : b.seats).trim());
  if (!(n >= 1 && n <= 99 && Math.floor(n) === n)) return { error: "Type the seats." };
  return { reg, seats: n, hired: true };
}

/* A driver's hand over turned down (w2.77.0). Kept on this server: the
   sheet has nothing to file. The driver is told on his phone. */
async function actHandNo(env, me, act) {
  await ensureHandAsks(env);
  const ask = askOf(await env.DB.prepare("SELECT * FROM handasks WHERE id=?").bind(String(act.ask || "")).first());
  if (!ask || ask.status !== "pending") return { ok: false, error: askAnswered(ask) };
  const words = ask.route + ": hand over to " + ask.to + " turned down.";
  return { ok: true, sunday: ask.sunday, local: "declined", body: { ask: ask.id, route: ask.route, from: ask.from, to: ask.to },
           words: words,
           stmts: [env.DB.prepare("UPDATE handasks SET status='declined', by_name=?, done_at=? WHERE id=? AND status='pending'")
             .bind(me.name, Date.now(), ask.id)],
           after: async () => {
             try {
               const r = await wake(env, await driverWakeSubs(env, ask.from), "handno|" + ask.sunday + "|" + ask.route + "|" + ask.id);
               await trail(env, { once: "d|handno|" + ask.id, title: words,
                                  body: "To " + ask.from + ": " + trailPhones(r) + ".", not: [ask.from] });
             } catch (e) {}
           } };
}

async function actDecide(env, me, act) {
  const id = String(act.requestId || "").trim();
  const choice = String(act.choice || "");
  if (choice !== "Approved" && choice !== "Rejected") return { ok: false, error: "choice" };
  const reqs = await coordRequestsView(env, { noCandidates: true });
  const rq = reqs.find((r) => r.id === id);
  if (!rq) return { ok: false, error: "That request is not on the live server's copy." };
  if (rq.status !== "Pending") {
    return { ok: false, error: "That request has already been " +
                               (rq.status === "Approved" ? "approved" : "turned down") + "." };
  }
  const swap = rq.type === "Request a swap";
  if (choice === "Approved" && !swap) {
    const now = await currentRota(env, rq.sunday);
    if (now && !(sameName(now.north, rq.driver) || sameName(now.northCover, rq.driver) ||
                 sameName(now.south, rq.driver) || sameName(now.southCover, rq.driver))) {
      return { ok: false, error: rq.driver + " is not on the rota that Sunday." };
    }
  }
  let cover = "";
  if (choice === "Approved" && !swap && String(act.cover || "").trim()) {
    const d = await env.DB.prepare(
      "SELECT name FROM drivers WHERE active=1 AND lower(name)=lower(?)").bind(String(act.cover).trim()).first();
    if (!d) return { ok: false, error: String(act.cover).trim() + " is not an active driver on the Drivers tab." };
    cover = String(d.name);
    if (sameName(cover, rq.driver)) return { ok: false, error: cover + " is the one asking to be covered." };
    const cur = await currentRota(env, rq.sunday);
    if (cur) {
      const onSouth = sameName(cur.south, rq.driver) || sameName(cur.southCover, rq.driver);
      const other = onSouth ? (cur.northCover || cur.north) : (cur.southCover || cur.south);
      if (other && sameName(other, cover)) {
        return { ok: false, error: cover + " is already driving " + (onSouth ? "North" : "South") + " that morning." };
      }
    }
  }
  const body = { requestId: id, choice: choice, cover: cover, driver: rq.driver, type: rq.type || "",
                 sunday: rq.sunday, swapWith: rq.swapWith || "", theirSunday: rq.theirSunday || "" };
  const day = shortDay(rq.sunday);
  const words = choice === "Rejected"
    ? "Turned down " + rq.driver + "'s request for " + day + "."
    : swap ? "Approved " + rq.driver + "'s swap for " + day + "."
    : "Approved " + rq.driver + "'s request for " + day +
      (cover ? ", " + cover + " covering" + (rq.morning ? " the morning." : ".") : ", nobody covering yet.");

  /* The email link for this request is spent, so a second answer cannot be
     given from an inbox. Marked as carried, because this action carries it. */
  const stmts = [];
  try {
    await ensureLinks(env);
    const esc = id.replace(/[\\%_]/g, (c) => "\\" + c);
    stmts.push(env.DB.prepare(
      "UPDATE links SET used=1, used_at=?, used_by=?, choice=?, synced=1 " +
      "WHERE kind='rota' AND used=0 AND subject LIKE ? ESCAPE '\\'")
      .bind(Date.now(), me.name, choice, '%"id":"' + esc + '"%'));
  } catch (e) {}
  return { ok: true, sunday: rq.sunday, body: body, words: words, stmts: stmts,
           after: () => reapplyRawRota(env, [rq.sunday]) };
}

/* WHERE A CHANGED BOOKING NOW IS (w2.195.0, audit of PR 300): the new stop
   when it moved; on a journey, where every pickup is Church, the bus. */
function movedTo(wasId, wasStop, stop) {
  if (!stop || stop.id === wasId) return "";
  const bus = (id) => id === JOURNEY_BUS3 ? "Hired" : id === JOURNEY_PICK.South ? "South" : id === JOURNEY_PICK.North ? "North" : "";
  if (bus(stop.id) && bus(wasId)) return ", " + journeyBusName(bus(stop.id));
  return stop.stop !== wasStop ? " at " + stop.stop : "";
}
async function actBooking(env, me, act, actionId) {
  const op = String(act.op || "");
  const all = await getStops(env);
  /* A split route's trips ("North~2") are booked under the route itself
     (w2.138.0). */
  const stops = pickupsAndArrivals(all).map((s) => String(s.route || "").indexOf("~") === -1 ? s : Object.assign({}, s, { route: baseRoute(s.route) }));

  if (op === "cancel") {
    const bid = Number(act.bookingId);
    const row = bid > 0 ? await env.DB.prepare("SELECT * FROM bookings WHERE id=?").bind(bid).first() : null;
    if (!row) return { ok: false, error: "That booking is not on the live server." };
    /* A special's own day, not the coming Sunday (w2.199.0, grid test): a
       seat on the Crossover could not be cancelled at all, any day before it. */
    if (String(row.sunday) < (specialFor(String(row.sunday)) ? londonKey(new Date()) : runSunday())) {
      return { ok: false, error: specialFor(String(row.sunday)) || !isSundayKey(String(row.sunday)) ? "That day has been and gone." : "That Sunday has been and gone." };
    }
    const st = String(row.status || "").toLowerCase();
    if (st === "cancelled") return { ok: false, error: "That booking is already cancelled." };
    const note = "Cancelled by " + me.name + " in the Coordinator App at " + londonHHMM(new Date()) + ".";
    const tail = row.phone ? ", number ending " + String(row.phone).slice(-3) : "";
    return { ok: true, sunday: row.sunday,
             stmts: [env.DB.prepare(
               "UPDATE bookings SET status='Cancelled', note=?, received=?, synced=0 WHERE id=?")
               .bind(note, Date.now(), bid)],
             body: { op: "cancel", bookingId: bid, sunday: row.sunday, stopId: row.stop_id, seats: Number(row.seats) || 0 },
             after: async () => {
               try { await tellSeatGone(env, { pid: row.pid, row: bid, stop: row.stop }, String(row.sunday), "", me.name); } catch (e) {}
               try { await tellRunDriverGone(env, String(row.sunday), { route: row.route, stopId: row.stop_id, stop: row.stop, seats: row.seats }, me.name); } catch (e) {}
               return 0;
             },
             words: shortDay(row.sunday) + ". Cancelled " + seatWord(Number(row.seats) || 0) +
                    " at " + row.stop + tail + "." };
  }

  /* EDIT, from w2.83.0 (Asim, 8 Nov 2026): seats and stop changed on the
     same row, any booking, the passenger's own included, the way the
     passenger would change it themselves. No cancel and rebook, so the list
     never shows a cancelled seat and a new one for the same person. Each
     phone signed in with the number gets "Booking changed" with the old and
     new seats and stop. A coordinator's own note stays (it names
     who booked it); a passenger's row is noted with who changed it. */
  if (op === "edit") {
    const bid = Number(act.bookingId);
    const row = bid > 0 ? await env.DB.prepare("SELECT * FROM bookings WHERE id=?").bind(bid).first() : null;
    if (!row) return { ok: false, error: "That booking is not on the live server." };
    if (String(row.status || "").toLowerCase() === "cancelled") return { ok: false, error: "That booking is cancelled." };
    const key = String(row.sunday);
    /* A special before the coming Sunday is judged by its own date
       (w2.192.0, audit of PRs 292-297): the Crossover was refused. */
    if (key < (specialFor(key) ? londonKey(new Date()) : runSunday())) return { ok: false, error: isSundayKey(key) ? "That Sunday has been and gone." : "That day has been and gone." };
    if (!busDateAllowed(key)) return { ok: false, error: "Only this Sunday and next can be booked." };
    let stop = stops.find((s) => s.id === String(act.stopId || "").trim() && !s.arrival) || null;
    /* A special event's own time at that stop (w2.163.0). */
    if (stop && specialFor(key)) {
      const sx = (await getStops(env, key)).find((s) => s.id === stop.id);
      if (sx) stop = Object.assign({}, stop, { time: sx.time });
    }
    /* A journey (w2.192.0, audit of PRs 292-297): Church, the bus by first
       come first served, as on Church Bus. */
    const jyE = specialFor(key);
    if (isJourney(jyE)) {
      const n = Math.floor(Number(act.seats)) || 0;
      /* Called off (w2.204.0, audit PR 309): fewer seats on the same bus
         still go, so the list is right if it is put back on; more are refused. */
      const jOff = journeyOff(jyE, await getRotaRow(env, key).catch(() => null));
      if (jOff && n > (Number(row.seats) || 0)) return { ok: false, error: journeyOffWords(jyE) };
      stop = n >= 1 && n <= 12 && !jOff ? await journeyPick(env, jyE, n, "", "", bid) : { id: String(row.stop_id || ""), route: String(row.route || ""), stop: "Church", time: jyE.church };
      if (!stop) return { ok: false, error: "Bus full." };
    }
    if (!stop) return { ok: false, error: "Choose a stop." };
    const seats = Math.floor(Number(act.seats));
    if (!(seats >= 1 && seats <= 12)) return { ok: false, error: "Between 1 and 12 seats." };
    const wasSeats = Number(row.seats) || 0, wasId = String(row.stop_id || "");
    /* Drop-off / Return alone may change (w2.215.0, UI check 30 Dec 2026:
       the Coordinator App's Edit booking asks it, as Church Bus does). */
    const homeWas = specialFor(key) ? (await specialHomes(env, key))[String(bid)] : undefined;
    const homeNew = specialFor(key) && typeof act.home === "boolean" && act.home !== homeWas;
    if (seats === wasSeats && stop.id === wasId && !homeNew) return { ok: false, error: "Nothing changed." };
    const rotaRow = await getRotaRow(env, key);
    /* Fewer seats at the same stop still go on a bus that is off (w2.204.0). */
    if (routeCancelled(rotaRow, stop.route) && !(stop.id === wasId && seats < wasSeats)) {
      return { ok: false, error: "The " + stop.route + " bus is not running " + (isSundayKey(key) ? "that Sunday." : "that day.") };
    }
    if (key === runSunday()) {
      const trips = {};
      const tripOf = async (route) => {
        if (!(route in trips)) { try { trips[route] = await tripState(env, key, route); } catch (e) { trips[route] = null; } }
        return trips[route];
      };
      const tNew = await tripOf(stop.route);
      if (tNew && tNew.ended) return { ok: false, error: "The " + stop.route + " run is over." };
      if (tNew && tNew.served && tNew.served[stop.id]) return { ok: false, error: "The bus has already been to " + stop.stop + "." };
      const tOld = row.route ? await tripOf(String(row.route)) : null;
      if (tOld && tOld.served && tOld.served[wasId]) return { ok: false, error: "The bus has already been to " + row.stop + "." };
      const full = await splitTrip1Full(env, key, stop, seats, bid);
      if (full) {
        const late = await splitLateToTrip2(env, key, stop);
        if (!late) return { ok: false, error: full };
        stop = late;
      } else {
        const late = await splitLateOneTrip(env, key, stop, seats, bid);
        if (late) stop = late;
      }
    }
    const coordMade = String(row.device || "").indexOf("coord-") === 0;
    const note = coordMade ? String(row.note || "")
      : "Changed by " + me.name + " in the Coordinator App at " + londonHHMM(new Date()) + ".";
    const tail = row.phone ? ", number ending " + String(row.phone).slice(-3) : "";
    const homeOnly = homeNew && seats === wasSeats && stop.id === wasId;
    /* Never asked before (w2.216.0, audit of PRs 319-320): "No drop-off",
       not "taken off", for a booking made before the question came in. */
    const homeWord = isJourney(specialFor(key)) ? "Return" : "Drop-off";
    const homeLine = act.home ? homeWord + " added" : typeof homeWas === "boolean" ? homeWord + " taken off" : "No " + homeWord.toLowerCase();
    const stmts = [env.DB.prepare(
      "UPDATE bookings SET route=?, stop_id=?, stop=?, seats=?, note=?, received=?, synced=0 WHERE id=?")
      .bind(stop.route, stop.id, stop.stop, seats, note, Date.now(), bid)];
    return { ok: true, sunday: key, stmts: stmts,
             body: { op: "edit", bookingId: bid, sunday: key, stopId: stop.id, seats: seats,
                     wasStopId: wasId, wasSeats: wasSeats },
             words: homeOnly ? shortDay(key) + ". " + homeLine + " for " + seatWord(seats) + " at " + row.stop + tail + "."
                    : shortDay(key) + ". Changed " + seatWord(wasSeats) + " at " + row.stop + " to " +
                    seatWord(seats) + movedTo(wasId, row.stop, stop) + tail + ".",
             after: async () => {
               await stampBooked(env, bid, stop.time, stop.id !== wasId);
               if (specialFor(key) && typeof act.home === "boolean") await specialHomeSet(env, key, bid, act.home);
               /* "Booking changed. Sun 15 Nov: 3 seats at Fountains Road by
                  Stanley Close, now 1 seat." No stop codes for passengers. */
               try {
                 await tellBookingPhones(env, row.pid, "changed-" + bid, "Booking changed by " + me.name,
                   homeOnly ? shortDay(key) + ": " + homeLine + " for " + seatWord(seats) + " at " + row.stop + "." :
                   shortDay(key) + ": " + seatWord(wasSeats) + " at " + row.stop + ", now " + seatWord(seats) +
                   movedTo(wasId, row.stop, stop) + ".", "");
               } catch (e) {}
               return 0;
             },
             reply: { bookingId: bid,
                      seatsNow: await (async () => {
                        try {
                          const rows = (await liveBookings(env, key)).map((b) =>
                            Number(b.row) === bid ? Object.assign({}, b, { stopId: stop.id, seats: seats, route: stop.route }) : b);
                          return await seatsFor(env, key, stop.route, stops, await getBuses(env), rotaRow, rows);
                        } catch (e) { return null; }
                      })() } };
  }

  if (op === "add") {
    const key = anyToKey(act.sunday);
    if (!busDateAllowed(key)) return { ok: false, error: "Only this Sunday and next can be booked." };
    let stop = stops.find((s) => s.id === String(act.stopId || "").trim() && !s.arrival) || null;
    /* A special event's own time at that stop (w2.163.0). */
    if (stop && specialFor(key)) {
      const sx = (await getStops(env, key)).find((s) => s.id === stop.id);
      if (sx) stop = Object.assign({}, stop, { time: sx.time });
    }
    /* A journey (w2.192.0): first come first served, as on Church Bus. */
    const jyA = specialFor(key);
    if (isJourney(jyA)) {
      const n = Math.floor(Number(act.seats));
      if (!(n >= 1 && n <= 12)) return { ok: false, error: "Between 1 and 12 seats." };
      if (journeyOff(jyA, await getRotaRow(env, key).catch(() => null))) return { ok: false, error: journeyOffWords(jyA) };
      const ph0 = normalisePhone(String(act.phone || "").trim());
      stop = await journeyPick(env, jyA, n, ph0 ? await passengerId(env, ph0) : "", "");
      if (!stop) return { ok: false, error: "Bus full." };
    }
    if (!stop) return { ok: false, error: "Choose a stop." };
    const seats = Math.floor(Number(act.seats));
    if (!(seats >= 1 && seats <= 12)) return { ok: false, error: "Between 1 and 12 seats." };
    const rotaRow = await getRotaRow(env, key);
    if (routeCancelled(rotaRow, stop.route)) {
      return { ok: false, error: "The " + stop.route + " bus is not running " + (isSundayKey(key) ? "that Sunday." : "that day.") };
    }
    /* A special's own run too (w2.199.0, grid test). */
    if (key === runSunday() || specialFor(key)) {
      let t = null;
      try { t = await tripState(env, key, stop.route); } catch (e) {}
      if (t && t.ended) return { ok: false, error: "The " + stop.route + " run is over." };
      if (t && t.served && t.served[stop.id]) return { ok: false, error: "The bus has already been to " + stop.stop + "." };
    }
    const raw = String(act.phone || "").trim();
    if (key === runSunday()) {
      const ph = raw ? normalisePhone(raw) : "";
      const pidA = ph ? await passengerId(env, ph) : "";
      const mine = pidA ? (await liveBookings(env, key)).find((b) => b.pid === pidA) : null;
      const full = await splitTrip1Full(env, key, stop, seats, mine ? Number(mine.row) : 0);
      if (full) {
        const late = await splitLateToTrip2(env, key, stop);
        if (!late) return { ok: false, error: full };
        stop = late;
      } else {
        const late = await splitLateOneTrip(env, key, stop, seats, mine ? Number(mine.row) : 0);
        if (late) stop = late;
      }
    }
    const phone = raw ? normalisePhone(raw) : "";
    if (raw && !phone) return { ok: false, error: "Eleven digits, starting with 0." };
    const pid = phone ? await passengerId(env, phone) : "";
    const device = "coord-" + actionId;
    const note = "Booked by " + me.name + " in the Coordinator App.";

    /* By the number if one was given, so the passenger's own phone finds it,
       and by this action's own handle if the call is a retry. */
    let bid = 0;
    const again = await env.DB.prepare("SELECT id FROM bookings WHERE device=?").bind(device).first();
    const rows = await liveBookings(env, key);
    const existing = again ? { row: Number(again.id) } : (pid ? rows.find((b) => b.pid === pid) : null);
    /* The booking as it stood, for the driver's line (w2.198.0). */
    const before = existing ? rows.find((b) => Number(b.row) === Number(existing.row)) || null : null;
    if (existing) {
      bid = Number(existing.row);
      await env.DB.prepare(
        "UPDATE bookings SET route=?, stop_id=?, stop=?, seats=?, status='Booked', note=?, received=?, synced=0 WHERE id=?")
        .bind(stop.route, stop.id, stop.stop, seats, note, Date.now(), bid).run();
      const was = rows.find((b) => Number(b.row) === bid);
      await stampBooked(env, bid, stop.time, !was || was.stopId !== stop.id);
    } else {
      const res = await env.DB.prepare(
        "INSERT INTO bookings (sunday, route, stop_id, stop, seats, device, pid, phone, status, received, note, synced) " +
        "VALUES (?,?,?,?,?,?,?,?,'Booked',?,?,0)")
        .bind(key, stop.route, stop.id, stop.stop, seats, device, pid, phone, Date.now(), note).run();
      bid = Number(res && res.meta && res.meta.last_row_id) || 0;
      if (!bid) {
        const got = await env.DB.prepare("SELECT id FROM bookings WHERE device=?").bind(device).first();
        bid = got ? Number(got.id) : 0;
      }
      await stampBooked(env, bid, stop.time, true);
    }
    if (specialFor(key)) await specialHomeSet(env, key, bid, act.home);
    /* THE PASSENGER IS TOLD, from w2.117.0 (Asim, 29 Nov 2026): every phone
       signed in to Church Bus with that number, alerts on, gets the booking
       as their own booking would read. */
    if (pid && bid) {
      try {
        const subs = await subsWhere(env, "role='passenger' AND pid=?", [pid]);
        /* The seats and stop in the tag too (w2.120.0): a booking changed
           again is told again. */
        if (subs.length) await wake(env, subs, "cbooked|" + key + "|" + bid + "|" + seats + "|" + stop.id,
                                    { route: stop.route, stop: stop.stop, seats: seats });
      } catch (e) { /* the seat is booked; this was only the alert */ }
    }
    /* The driver too, once his day's line has gone (w2.197.0, audit PR 1-302). */
    const prev = before && Number(before.seats) > 0
      ? { route: before.route, stopId: before.stopId, stop: before.stop, seats: Number(before.seats) } : null;
    try { await tellRunDriverAdded(env, key, { route: stop.route, stopId: stop.id, stop: stop.stop, seats: seats, prev: prev }, me.name); } catch (e) {}
    /* Moved to the other route: the old route's driver, if he is out (w2.198.0). */
    if (prev && baseRoute(String(prev.route || "")) !== baseRoute(String(stop.route || ""))) {
      try { await tellRunDriverGone(env, key, prev, me.name); } catch (e) {}
    }
    const after = await liveBookings(env, key);
    const buses = await getBuses(env);
    const f = await seatsFor(env, key, stop.route, stops, buses, rotaRow, after);
    return { ok: true, sunday: key,
             body: { op: "add", bookingId: bid, sunday: key, stopId: stop.id, seats: seats,
                     phoneEnd: phone ? phone.slice(-3) : "" },
             words: shortDay(key) + ". Booked " + seatWord(seats) + " at " + stop.stop +
                    (phone ? ", number ending " + phone.slice(-3) : "") + ".",
             reply: { bookingId: bid, seatsNow: f } };
  }
  return { ok: false, error: "unknown booking change" };
}

/* ONE FAULT, HOWEVER MANY TIMES IT WAS REPORTED.

   Every walkaround that finds the same fault writes another row, so a key
   remote nobody has fixed is on the Defects tab once per inspection. From
   w2.31.0 an update names every report it is for (keys), and one Close with
   one "what was done" closes them all, each with its own History line. The
   coordinator's app sends every open report of the fault, ticked, and he
   can untick one that turns out to be a different fault under the same
   heading. One key alone, as before, is still one report. */
function defectKeysOf(body) {
  const b = body || {};
  const keys = Array.isArray(b.keys) && b.keys.length ? b.keys : [b.key];
  return keys.map((k) => String(k || "")).filter(Boolean);
}

async function actDefect(env, me, act) {
  const list = await coordDefectsView(env);
  const keys = [...new Set(defectKeysOf(act))].slice(0, 50);
  const ds = keys.map((k) => list.find((x) => x.key === k) || null);
  if (!keys.length || ds.some((d) => !d)) {
    return { ok: false, error: keys.length > 1
      ? "One of those reports is not open on the live server's copy."
      : "That defect is not open on the live server's copy." };
  }
  const d = ds[0];
  if (ds.some((x) => x.reg !== d.reg)) return { ok: false, error: "Those reports are not all on one bus." };
  const status = String(act.status || "").trim();
  if (DEFECT_STATES.indexOf(status) === -1) return { ok: false, error: "unknown status" };
  /* From w2.33.0: Critical and Kind, judged again by the coordinator. Either
     missing is no change. */
  const crit = act.crit == null || act.crit === "" ? "" : String(act.crit);
  /* type, not kind: kind names the change itself ("defect"). */
  const kind = act.type == null || act.type === "" ? "" : String(act.type);
  if (crit && DEFECT_CRIT.indexOf(crit) === -1) return { ok: false, error: "unknown critical" };
  if (kind && DEFECT_KINDS.indexOf(kind) === -1) return { ok: false, error: "unknown kind" };
  const critChange = !!crit && ds.some((x) => (x.crit ? "YES" : "NO") !== crit);
  const kindChange = !!kind && ds.some((x) => (x.kind === "Advisory" ? "Advisory" : "Defect") !== kind);
  const action = String(act.action || "").replace(/\s+/g, " ").trim().slice(0, 500);
  const closing = DEFECT_CLOSED.indexOf(status) !== -1;
  if (closing && !action) return { ok: false, error: "Say what was done before closing it." };
  if (ds.every((x) => status === (x.status || "Open")) && !action && !critChange && !kindChange) {
    return { ok: false, error: "Nothing to change." };
  }
  const many = keys.length > 1 ? " (" + keys.length + " reports)" : "";
  /* Whether each report stops the bus before and after (w2.114.0): told
     only when that changes for one of them. */
  const stopsBefore = (x) => !!x.crit && x.kind !== "Advisory";
  const stopsAfter = (x) => !closing &&
    (crit ? crit === "YES" : !!x.crit) &&
    (kind ? kind !== "Advisory" : x.kind !== "Advisory");
  const quiet = !ds.some((x) => stopsBefore(x) !== stopsAfter(x));
  return { ok: true, sunday: "", quiet: quiet,
           /* key and the first report's details stay, for a sheet from
              before v1.93.0, which reads key alone. */
           body: { key: keys[0], keys: keys, checkId: d.checkId || "", reg: d.reg, item: d.item, date: d.date || "",
                   status: status, action: action,
                   crit: critChange ? crit : undefined, type: kindChange ? kind : undefined },
           words: d.reg + ", " + d.item + many + ": " + (closing ? "closed, " + status.toLowerCase() : status.toLowerCase()) +
                  (critChange ? (crit === "YES" ? ", critical" : ", not critical") : "") +
                  (kindChange ? (kind === "Advisory" ? ", an advisory" : ", a defect") : "") +
                  (action ? ". " + action : "") + "." };
}

const EVENT_WORDS = { start: "left Church", end: "back at Church" };

async function actFix(env, me, act) {
  const key = anyToKey(act.sunday);
  const todayKey = londonKey(new Date());
  if (!key || key > todayKey) return { ok: false, error: "Only a run that has happened can be corrected." };
  if (key < keyAddWeeks(runSunday(), -FIX_WINDOW_WEEKS)) {
    return { ok: false, error: "That run is too old to correct here." };
  }
  const hhmm = String(act.time || "").trim();
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(hhmm)) return { ok: false, error: "Give the time as hours and minutes." };
  const when = londonMoment(key, hhmm);
  if (!when || when.getTime() > Date.now()) return { ok: false, error: "That time has not happened yet." };
  const at = when.getTime();
  await ensureTripCols(env);
  if (!(await ensureFixCol(env))) return { ok: false, error: "The live server could not add its correction column." };
  const stampNow = me.name + ", " + shortDay(todayKey) + " " + londonHHMM(new Date());

  if (act.eventId) {
    const row = await env.DB.prepare("SELECT * FROM trip_events WHERE id=? AND sunday=?")
      .bind(Number(act.eventId), key).first();
    if (!row) return { ok: false, error: "That time is not on the live server." };
    const st = String(row.status || "");
    if (st === "Undone") return { ok: false, error: "The driver took that tap back." };
    const wasAt = Number(row.happened) || 0;
    const wasHHMM = wasAt ? londonHHMM(new Date(wasAt)) : "";
    if (wasHHMM === hhmm) return { ok: false, error: "That is the time it already says." };
    const sched = row.scheduled ? londonMoment(key, row.scheduled) : null;
    const off = sched ? Math.round((at - sched.getTime()) / 60000) : null;
    /* The first time it was recorded as, however many times it is put right. */
    const first = /(Recorded as \d{2}:\d{2}|No tap was recorded)/.exec(row.fix_note || "");
    const note = "Corrected by " + stampNow + ". " + (first ? first[1] : "Recorded as " + wasHHMM) + ".";
    const status = /Corrected/.test(st) ? st : (st ? st + ", Corrected" : "Corrected");
    const label = EVENT_WORDS[row.event] || row.stop || "a stop";
    return { ok: true, sunday: key,
             stmts: [env.DB.prepare(
               "UPDATE trip_events SET happened=?, off_min=?, status=?, fix_note=?, synced=0 WHERE id=?")
               .bind(at, off, status, note, Number(row.id))],
             body: { eventId: Number(row.id), sunday: key, route: row.route, event: row.event,
                     stopId: row.stop_id || "", stop: row.stop || "", time: hhmm, was: wasHHMM },
             words: row.route + ", " + shortDay(key) + ": " + label + " corrected to " + hhmm +
                    (wasHHMM ? " (was " + wasHHMM + ")" : "") + "." };
  }

  const trip = String(act.trip || "").trim();
  const any = trip ? await env.DB.prepare(
    "SELECT * FROM trip_events WHERE trip=? AND sunday=? AND status<>'Undone' ORDER BY id LIMIT 1")
    .bind(trip, key).first() : null;
  if (!any) return { ok: false, error: "That run is not on the live server." };
  /* That Sunday's stops without the second trip laid over it (w2.109.0): a
     Trip 1 stop is still on its route once Trip 1 has ended. */
  const all = await getStops(env, key, { noSplit: true });
  const stop = all.find((s) => s.id === String(act.stopId || "").trim() &&
                               s.route === any.route && !s.depart && !s.arrival) || null;
  if (!stop) return { ok: false, error: "That stop is not on the " + any.route + " route." };
  const live = await env.DB.prepare(
    "SELECT id FROM trip_events WHERE trip=? AND stop_id=? AND event IN " + TAP_SQL + " AND status<>'Undone' LIMIT 1")
    .bind(trip, stop.id).first();
  if (live) return { ok: false, error: stop.stop + " already has a time." };
  const anchor = (await bookedTimes(env, key, any.route))[stop.id] || stop.time;
  const sched = londonMoment(key, anchor);
  const off = sched ? Math.round((at - sched.getTime()) / 60000) : null;
  const note = "Added by " + stampNow + ". No tap was recorded.";
  return { ok: true, sunday: key,
           stmts: [env.DB.prepare(
             "INSERT INTO trip_events (trip, sunday, route, driver, reg, rota_bus, event, stop_id, stop, " +
             "scheduled, happened, off_min, status, geo, acc, away, logged, synced, fix_note) " +
             "VALUES (?,?,?,?,?,'','pickup',?,?,?,?,?,'Corrected','',NULL,NULL,?,0,?) " +
             "ON CONFLICT(trip, event, stop_id) DO UPDATE SET happened=excluded.happened, " +
             "off_min=excluded.off_min, status=excluded.status, logged=excluded.logged, " +
             "fix_note=excluded.fix_note, synced=0 WHERE trip_events.status='Undone'")
             .bind(trip, key, any.route, any.driver || "", any.reg || "", stop.id, stop.stop,
                   anchor, at, off, Date.now(), note)],
           body: { trip: trip, sunday: key, route: any.route, event: "pickup", stopId: stop.id,
                   stop: stop.stop, time: hhmm, added: true },
           words: any.route + ", " + shortDay(key) + ": " + stop.stop + " added at " + hhmm + ".",
           after: async () => {
             /* The row's own id, so the sheet can say when it has it. */
             const r = await env.DB.prepare(
               "SELECT id FROM trip_events WHERE trip=? AND event='pickup' AND stop_id=?").bind(trip, stop.id).first();
             return r ? Number(r.id) : 0;
           } };
}

async function coordAct(env, me, act) {
  spSeatsDrop(env);
  const id = String((act && act.id) || "").trim();
  if (!/^[A-Za-z0-9_.-]{6,64}$/.test(id)) return { ok: false, error: "no action id" };
  await ensureCoord(env);

  /* A retry of an action already taken gets the same answer, and nothing is
     done twice. */
  const had = await env.DB.prepare("SELECT * FROM coord_actions WHERE id=?").bind(id).first();
  if (had) return { ok: true, duplicate: true, action: activityRow(had) };

  const kind = String(act.kind || "");
  let r = null;
  if (kind === "rota") r = await actRota(env, me, act);
  else if (kind === "sphand") r = await actSpHand(env, me, act);
  else if (kind === "rotaplan") r = await actRotaPlan(env, me, act);
  else if (kind === "decide") r = await actDecide(env, me, act);
  else if (kind === "booking") r = await actBooking(env, me, act, id);
  else if (kind === "defect") r = await actDefect(env, me, act);
  else if (kind === "fix") r = await actFix(env, me, act);
  else if (kind === "vlog") r = await actVlog(env, me, act, id);
  else if (kind === "vfix") r = await actVfix(env, me, act, id);
  else if (kind === "job") r = await actJob(env, me, act);
  else if (kind === "driver") r = await actDriver(env, me, act);
  else if (kind === "bus") r = await actBus(env, me, act);
  else if (kind === "stop") r = await actStop(env, me, act);
  else if (kind === "stopmove") r = await actStopMove(env, me, act);
  else if (kind === "tripsplit") r = await actTripSplit(env, me, act);
  else if (kind === "motrun") r = await actMotrun(env, me, act);
  else if (kind === "pin") r = await actPinReset(env, me, act);
  else if (kind === "contact") r = await actContact(env, me, act);
  else if (kind === "message") r = await actMessage(env, me, act, id);
  else if (kind === "handno") r = await actHandNo(env, me, act);
  else if (kind === "parked") r = await actParked(env, me, act);
  else if (kind === "special") r = await actSpecial(env, me, act);
  else return { ok: false, error: "unknown kind" };
  if (!r || !r.ok) return r || { ok: false, error: "refused" };

  const stmts = (r.stmts || []).slice();
  /* A change that lives on this server alone (local) is done as it is made,
     so it is never offered to a sheet that has nothing to file. */
  stmts.push(r.local
    ? env.DB.prepare(
        "INSERT OR IGNORE INTO coord_actions (id, kind, sunday, body, by_name, made, words, synced, ok, result, done_at) " +
        "VALUES (?,?,?,?,?,?,?,1,1,?,?)")
        .bind(id, kind, r.sunday || "", JSON.stringify(r.body || {}), me.name, Date.now(), r.words || "",
              String(r.local), Date.now())
    : env.DB.prepare(
        "INSERT OR IGNORE INTO coord_actions (id, kind, sunday, body, by_name, made, words) VALUES (?,?,?,?,?,?,?)")
        .bind(id, kind, r.sunday || "", JSON.stringify(r.body || {}), me.name, Date.now(), r.words || ""));
  await env.DB.batch(stmts);

  /* Another coordinator saved the events first (w2.199.0): this one is not
     kept, and says so. */
  if (r.specialJson !== undefined) {
    let now = null;
    try { const row = await env.DB.prepare("SELECT v FROM settings WHERE k=?").bind(SPECIAL_KEY).first(); now = row ? String(row.v) : null; } catch (e) {}
    if (now !== r.specialJson) {
      try { await env.DB.prepare("DELETE FROM coord_actions WHERE id=?").bind(id).run(); } catch (e) {}
      let by = "";
      try {
        const o = await env.DB.prepare("SELECT by_name FROM coord_actions WHERE kind='special' ORDER BY made DESC LIMIT 1").first();
        by = o ? String(o.by_name || "").trim() : "";
      } catch (e) {}
      SPECIALS = null; try { await loadSpecials(env); } catch (e) {}
      return { ok: false, error: "Changed by " + (by && !sameName(by, me.name) ? by : "another coordinator") + " just now. Try again." };
    }
    SPECIALS = JSON.parse(r.specialJson);
  }

  if (r.after) {
    try {
      const extra = await r.after();
      /* An added stop time learns its row id only once the row exists. */
      if (kind === "fix" && r.body && r.body.added && extra) {
        r.body.eventId = extra;
        await env.DB.prepare("UPDATE coord_actions SET body=? WHERE id=?")
          .bind(JSON.stringify(r.body), id).run();
      }
    } catch (e) {}
  }
  await changeTell(env, me, kind, id, r);
  const row = await env.DB.prepare("SELECT * FROM coord_actions WHERE id=?").bind(id).first();
  return Object.assign({ ok: true, action: activityRow(row) }, r.reply || {});
}

/* ---- SPECIAL EVENTS, made in the Coordinator App, from w2.165.0 ---------
   Asim, 27 Dec 2026: a special event at any date and Church time, live at
   once or from a set time. Saved here alone (settings "special_services"). */
async function specialSeats(env, key) {
  try { return (await liveBookings(env, key)).reduce((n, b) => n + (Number(b.seats) || 0), 0); } catch (e) { return 0; }
}
function specialView(sp, now) {
  const t = (now || new Date()).getTime();
  const open = t >= (Number(sp.openAt) || 0);
  const shut = specialCloseAt(sp);
  return { id: sp.id, name: sp.name, date: sp.key, church: sp.church, closeDate: sp.closeDate || sp.key, close: sp.close,
           openAt: Number(sp.openAt) || 0, open: open, closed: !!(shut && t > shut.getTime()),
           north: sp.north || "", south: sp.south || "", status: String(sp.status || ""), check: !!sp.check, ends: String(sp.ends || ""),
           kind: isJourney(sp) ? "journey" : "", bus3: Number(sp.bus3) || 0, stops: (sp.stops || []).slice() };
}
async function specialsForCoord(env) {
  const t = Date.now();
  const out = [];
  for (const sp of specialList()) {
    if (!sp || !sp.key) continue;
    /* Kept until 06:00 the morning after (w2.177.0, audit of PRs 278-281):
       the bus home may still be out at 00:00. Over: no bookings or changes,
       its runs under Run record. */
    const over = specialOver(sp, t);
    /* Six hours after it ends (w2.190.0); 06:00 for one ending at 00:00. */
    const keepTo = new Date(specialEnd(sp).getTime() + 6 * 3600000);
    if (over && (!keepTo || t >= keepTo.getTime())) continue;
    const v = specialView(sp);
    if (over) { v.over = true; v.open = false; }
    v.booked = await specialSeats(env, sp.key);
    /* Each night stop's time as passengers see it, worked out when none was typed. */
    try {
      const night = await nightStops(env, sp);
      v.stops = v.stops.map((x) => Object.assign({}, x, { time: (night.find((y) => y.id === x.id) || {}).time || x.time || "" }));
    } catch (e) {}
    /* Each route's seats booked and bus (w2.173.0, Asim, 27 Dec 2026: its
       own card on the first screen, stacked with the Sunday's). */
    v.routes = {};
    try {
      const rows = await liveBookings(env, sp.key);
      const buses = await getBuses(env);
      const rotaRow = await getRotaRow(env, sp.key);
      for (const rt of ["North", "South"]) {
        let bus = "", cap = 0;
        try { const bb = await busFor(env, sp.key, rt, buses, rotaRow); bus = bb.reg || ""; cap = Number(bb.seats) || 0; } catch (e) {}
        v.routes[rt] = { booked: rows.filter((b) => baseRoute(b.route) === rt).reduce((n, b) => n + (Number(b.seats) || 0), 0), bus: bus, seats: cap };
      }
      /* A journey's hired Bus 3 (w2.191.0). */
      if (isJourney(sp)) v.routes.Hired = { booked: rows.filter((b) => b.route === "Hired").reduce((n, b) => n + (Number(b.seats) || 0), 0), bus: "Hired", seats: Number(sp.bus3) || 0 };
    } catch (e) {}
    out.push(v);
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}
/* The list written only over the one the change was made on. */
function specialPutIf(env, list, raw0) {
  if (raw0 === null) {
    return env.DB.prepare("INSERT INTO settings (k,v) VALUES (?,?) ON CONFLICT(k) DO NOTHING").bind(SPECIAL_KEY, JSON.stringify(list));
  }
  return env.DB.prepare("UPDATE settings SET v=? WHERE k=? AND v=?").bind(JSON.stringify(list), SPECIAL_KEY, raw0);
}
/* After the close, a changed time at Church (w2.199.0, audit PR 1-304):
   each booked phone hears "New time at <stop>" once, as a Sunday's Bus Stops
   change does before its close, and each driver who stays on his route his
   new departure. A driver newly named was told his time just now. */
async function specialRetimed(env, me, sp, before, after, was) {
  if (!(await ensureBookSched(env))) return;
  const q = await env.DB.prepare(
    "SELECT id, route, stop_id, stop, seats, device, pid, sched FROM bookings " +
    "WHERE sunday=? AND lower(status)<>'cancelled' AND seats>0").bind(sp.key).all();
  for (const b of (q.results || [])) {
    const stop = after.find((x) => x.id === b.stop_id && !x.arrival) || null;
    if (!stop || !HHMM.test(String(stop.time || ""))) continue;
    if (routeCancelled({ status: sp.status || "" }, baseRoute(b.route))) continue;
    if (String(b.sched || "") === stop.time) continue;
    const r = await env.DB.prepare("UPDATE bookings SET sched=?, synced=0 WHERE id=? AND COALESCE(sched,'')=?")
      .bind(stop.time, Number(b.id), String(b.sched || "")).run();
    if (!(r && r.meta && r.meta.changes)) continue;
    try { await tellNewTime(env, b, stop, sp.key); } catch (e) {}
  }
  const tell = [];
  for (const rt of ["North", "South"]) {
    const name = rt === "North" ? sp.north : sp.south;
    if (!name || !sameName(name, was[rt]) || routeCancelled({ status: sp.status || "" }, rt)) continue;
    const dep = after.find((x) => x.route === rt && x.depart) || null;
    const old = before.find((x) => x.route === rt && x.depart) || null;
    if (!dep || !dep.time || (old && old.time === dep.time)) continue;
    const rtWord = isJourney(sp) ? journeyBusName(rt) : rt;
    tell.push({ name, title: "New time: " + sp.name,
                body: shortDay(sp.key) + ", " + rtWord + ". Depart " + (isJourney(sp) ? "Church " : "") + dep.time + "." });
  }
  if (tell.length) await tellDriversEach(env, me, tell, "sptime", false, true);
}
async function actSpecial(env, me, act) {
  const op = String(act.op || "");
  const t = Date.now();
  /* TWO COORDINATORS AT ONCE (w2.199.0, audit PR 1-304, Asim: "Go"). The
     events are one saved list, so the change is made on the list as stored
     now, and written only if nobody has saved it since (coordAct checks). */
  let raw0 = null;
  try { const row = await env.DB.prepare("SELECT v FROM settings WHERE k=?").bind(SPECIAL_KEY).first(); raw0 = row ? String(row.v) : null; } catch (e) {}
  let base = specialList();
  if (raw0 !== null) { try { const v = JSON.parse(raw0); if (Array.isArray(v)) { base = v; SPECIALS = v; } } catch (e) {} }
  const list = base.filter((x) => x && x.key && !specialOver(x, t)).map((x) => Object.assign({}, x));
  const hhmm = (v) => /^\d{2}:\d{2}$/.test(String(v || "")) && hhmmMin(v) < 1440 ? String(v) : "";
  const sid = String(act.sid || "");
  const had = sid ? list.find((x) => x.id === sid) || null : null;
  if (sid && !had) return { ok: false, error: "That special event is not on the live server." };
  /* A JOURNEY THAT HAS LEFT (w2.199.0, grid test): it has no run to say so,
     and its passengers were told "No bus" or a new time after the bus had gone. */
  let departed = false;
  if (had && isJourney(had) && ["save", "bus", "status"].indexOf(op) !== -1) {
    const dep = londonMoment(had.key, had.church);
    departed = !!(dep && t >= dep.getTime());
    if (departed && op !== "save") return { ok: false, error: had.name + " has departed." };
  }
  const put = (words, keyFor) => ({ ok: true, local: "saved", sunday: keyFor || "", stmts: [specialPutIf(env, list, raw0)], specialJson: JSON.stringify(list),
                                    body: { op: op, sid: sid }, words: words, reply: { specials: null } });
  /* SERVICE ENDS, AFTER IT HAS LEFT (w2.202.0, audit PR 306, Asim: "Yes").
     An event that overruns: "Remember your bus" and the Bus used ask hang
     from its end, so that one time can still be moved. Anything else
     changed is refused, as before. */
  if (departed) {
    const name = String(act.name || had.name || "").replace(/\s+/g, " ").trim().slice(0, 40);
    const same = name === had.name && (!act.date || anyToKey(act.date) === had.key) &&
                 (act.church === undefined || hhmm(act.church) === had.church) &&
                 (act.north === undefined || sameName(String(act.north || ""), String(had.north || ""))) &&
                 (act.south === undefined || sameName(String(act.south || ""), String(had.south || ""))) &&
                 (act.bus3 === undefined || (Number(act.bus3) || 0) === (Number(had.bus3) || 0)) &&
                 (act.spKind === undefined || (act.spKind === "journey") === isJourney(had));
    const ends = act.ends === undefined ? String(had.ends || "") : hhmm(act.ends);
    if (!same || ends === String(had.ends || "")) return { ok: false, error: had.name + " has departed." };
    if (act.ends && !ends) return { ok: false, error: "Type when the event ends, e.g. 01:00." };
    if (ends && hhmmMin(ends) === hhmmMin(had.church)) return { ok: false, error: "The event must end after the time at Church." };
    had.ends = ends;
    had.by = me.name;
    had.at = t;
    return put(had.name + ", " + shortDay(had.key) + ": event ends " + (ends || "00:00") + ".", had.key);
  }
  const stopsOf = (sp) => nightStops(env, sp);

  if (op === "save") {
    const name = String(act.name || "").replace(/\s+/g, " ").trim().slice(0, 40);
    const key = anyToKey(act.date);
    const church = hhmm(act.church), close = hhmm(act.close);
    const closeDate = anyToKey(act.closeDate) || key;
    if (!name) return { ok: false, error: "Type a name." };
    if (!key) return { ok: false, error: "Choose a date." };
    if (isSundayKey(key)) return { ok: false, error: "That is a Sunday." };
    if (key < londonKey(new Date())) return { ok: false, error: "That date has gone." };
    /* Kind (w2.191.0): a service with pickups, or a journey from Church. */
    const kind = act.spKind === undefined ? String((had && had.kind) || "") : (act.spKind === "journey" ? "journey" : "");
    /* KIND LOCKED ONCE ANYBODY IS BOOKED (w2.192.0, audit of PRs 292-297,
       Asim: yes): their seats would point at stops that are no longer there. */
    if (had && kind !== String(had.kind || "")) {
      let n = 0;
      try { n = (await liveBookings(env, had.key)).reduce((m, b) => m + (Number(b.seats) || 0), 0); } catch (e) {}
      if (n > 0) return { ok: false, error: "People are booked. Kind cannot change." };
    }
    if (!church) return { ok: false, error: kind ? "Type when the bus departs Church, e.g. 07:00." : "Type the time at Church, e.g. 21:55." };
    if (!close) return { ok: false, error: "Type when bookings close, e.g. 18:00." };
    const cAt = londonMoment(closeDate, close), chAt = londonMoment(key, church);
    if (!cAt || !chAt || cAt.getTime() >= chAt.getTime()) return { ok: false, error: "Bookings must close before the time at Church." };
    let openAt = 0;
    if (act.openDate || act.openTime) {
      const o = londonMoment(anyToKey(act.openDate), hhmm(act.openTime));
      if (!o) return { ok: false, error: "Choose when bookings open." };
      if (o.getTime() >= cAt.getTime()) return { ok: false, error: "Bookings must open before they close." };
      openAt = o.getTime() <= t ? 0 : o.getTime();
    }
    if (list.some((x) => x.key === key && x.id !== sid)) return { ok: false, error: "A special event is on " + shortDay(key) + " already." };
    if (had && had.key !== key && (await specialSeats(env, had.key))) {
      return { ok: false, error: "Seats are booked for " + shortDay(had.key) + ". The date cannot change." };
    }
    const names = {};
    try {
      const d = await env.DB.prepare("SELECT name FROM drivers WHERE active=1").all();
      for (const x of (d.results || [])) names[String(x.name || "").trim().toLowerCase()] = String(x.name).trim();
    } catch (e) {}
    const who = (v) => { const k = String(v || "").trim().toLowerCase(); return k ? names[k] || null : ""; };
    const north = who(act.north), south = who(act.south);
    if (north === null || south === null) return { ok: false, error: "Choose a driver from the list." };
    if (north && north === south) return { ok: false, error: "One driver cannot drive both routes." };
    const was = had ? { North: had.north || "", South: had.south || "", key: had.key } : { North: "", South: "", key: key };
    /* NOT ONCE ITS RUN HAS STARTED (w2.184.0, audit 28 Dec 2026): the run
       keeps the driver it started with, and the two would be told
       "You are driving" / "You are not driving" mid-run. */
    if (had) {
      for (const rt of ["North", "South"]) {
        const now = rt === "North" ? north : south;
        /* Nor the time at Church (w2.199.0, audit PR 1-304): every time on
           the night hangs from it, and the run is already out. */
        if (sameName(now, was[rt]) && church === had.church) continue;
        try { const tr = await tripState(env, had.key, rt); if (tr && tr.started) return { ok: false, error: "The " + rt + " run has started." }; } catch (e) {}
      }
    }
    /* A NEW TIME AFTER BOOKINGS CLOSE (w2.199.0, audit PR 1-304, Asim: "Go").
       The "New time at" sweep stops at close, and by then each booked phone
       has its time and each driver his departure. So the save tells them. */
    const retimed = !!(had && church !== had.church && bookingsClosed(had.key));
    const oldNight = retimed ? await stopsOf(had) : [];
    const oldChurch = had ? String(had.church || "") : "", oldKey = had ? had.key : "";
    /* Vehicle check needed (w2.178.0, Asim, 28 Dec 2026): unticked by
       default, as a special event is a Bus used; ticked for a journey. */
    const check = act.check === true || act.check === "1" || act.check === "true";
    /* Event ends (w2.190.0): optional; at or before the Church time = next day. */
    const ends = act.ends === undefined ? String((had && had.ends) || "") : hhmm(act.ends);
    if (act.ends && !ends) return { ok: false, error: "Type when the event ends, e.g. 01:00." };
    if (ends && hhmmMin(ends) === hhmmMin(church)) return { ok: false, error: "The event must end after the time at Church." };
    /* A hired Bus 3 for a journey (w2.191.0): its seats, 0 for none. */
    let bus3 = act.bus3 === undefined ? Number((had && had.bus3) || 0) : Number(act.bus3) || 0;
    if (!kind) bus3 = 0;
    if (bus3 < 0 || bus3 > 80 || Math.floor(bus3) !== bus3) return { ok: false, error: "Type Bus 3's seats, e.g. 16." };
    /* The record as it was, for "what changed" below (w2.218.0, audit of
       PRs 321-323): the save writes into the same object. */
    const old = had ? Object.assign({}, had) : null;
    const rec = Object.assign(had || { id: "sp" + t.toString(36), stops: [] },
      { name, key, church, closeDate, close, openAt, north, south, check, ends, kind, bus3, by: me.name, at: t });
    /* A new journey's buses (Asim, 28 Dec 2026): Bus 1 YS70 PWE, Bus 2 NH56 FWP. */
    if (kind && !had) {
      try {
        const regs = (await getBuses(env)).map((b) => String(b.reg || ""));
        const find = (p) => regs.find((r) => r.replace(/\s+/g, "").toUpperCase().indexOf(p) === 0) || "";
        if (find("YS70")) rec.northBus = find("YS70");
        if (find("NH56")) rec.southBus = find("NH56");
      } catch (e) {}
    }
    if (!had) list.push(rec);
    const when = openAt ? "Bookings open " + shortDay(londonKey(new Date(openAt))) + " " + londonHHMM(new Date(openAt)) : "Bookings open now";
    /* Saved after the close (w2.199.0, audit PR 1-304): not "open now". */
    const shut = cAt.getTime() < t;
    /* WHAT CHANGED, NAMED (w2.217.0, Asim 31 Dec 2026: two driver changes
       read as the same alert twice, "Bookings open now" each time). An
       edit says what moved; a driver change names the driver and who it was. */
    const nm = (v) => String(v || "").trim() || "no driver";
    const moved = [];
    let driverMoves = 0;
    if (old) {
      if (old.name !== name) moved.push("renamed " + name);
      if (String(old.kind || "") !== kind) moved.push(kind ? "now a journey" : "no longer a journey");
      if (old.key !== key) moved.push("date " + shortDay(key));
      if (String(old.church || "") !== church) moved.push((kind ? "depart Church " : "at Church ") + church);
      if (String(old.closeDate || "") !== closeDate || String(old.close || "") !== close) moved.push("bookings close " + shortDay(closeDate) + " " + close);
      if ((Number(old.openAt) || 0) !== openAt && (openAt || Number(old.openAt) > t)) moved.push(openAt ? when.charAt(0).toLowerCase() + when.slice(1) : "bookings open now");
      for (const rt of ["North", "South"]) {
        const now = rt === "North" ? north : south;
        if (!sameName(now, was[rt])) driverMoves++, moved.push((kind ? journeyBusName(rt) : rt) + " " + nm(now) + " (was " + nm(was[rt]) + ")");
      }
      if (String(old.ends || "") !== ends) moved.push(ends ? (kind ? "back at Church " : "event ends ") + ends : (kind ? "no time back" : "no end time"));
      if (!!old.check !== check) moved.push(check ? "vehicle check needed" : "no vehicle check");
      if ((Number(old.bus3) || 0) !== bus3) moved.push(bus3 ? "Bus 3 " + bus3 + " seats" : "no Bus 3");
    }
    const r = put(moved.length
      ? (old.name !== name ? old.name : name) + ", " + shortDay(old.key) + ": " + moved.join(", ") + "."
      : name + ", " + shortDay(key) + ", at Church " + church + ". " +
        (shut ? "Bookings closed." : when + ", close " + shortDay(closeDate) + " " + close + "."), key);
    /* Who is told as a driver below is not told it again as a coordinator,
       when the drivers are all that changed; with anything else in the same
       save they hear the Change by too (w2.218.0, audit of PRs 321-323). */
    r.notCoord = [];
    if (moved.length === driverMoves) for (const rt of ["North", "South"]) {
      const now = rt === "North" ? north : south, before = was[rt];
      if (routeCancelled({ status: rec.status || "" }, rt)) continue;
      if (now && (!sameName(now, before) || was.key !== key)) r.notCoord.push(now);
      if (before && !sameName(before, now) && !sameName(before, north) && !sameName(before, south)) r.notCoord.push(before);
    }
    /* THE DRIVERS ARE TOLD (w2.166.0, Asim, 27 Dec 2026): a driver named on a
       route gets "You are driving" with the day and the time leaving Church;
       one taken off, or whose day moved, is told too. Driver App, else email. */
    r.after = async () => {
      /* Its plan from booked stops (w2.209.0) moves with the time at Church,
         so the new times are worked out from it; another date drops it. */
      try {
        if (oldKey && oldKey !== key) await dayPlanDrop(env, oldKey);
        else if (oldKey && oldChurch !== church) await dayPlanShift(env, key, hhmmMin(church) - hhmmMin(oldChurch));
      } catch (e) {}
      try {
        const night = await stopsOf(rec);
        const tell = [];
        for (const rt of ["North", "South"]) {
          const now = rt === "North" ? north : south, before = was[rt];
          const dep = night.find((x) => x.route === rt && x.depart) || null;
          /* A called-off route has nobody driving it (w2.184.0, audit 28 Dec
             2026); its driver hears if it runs after all, from op status. */
          const off = routeCancelled({ status: rec.status || "" }, rt);
          const rtWord = kind ? journeyBusName(rt) : rt;
          if (now && !off && (!sameName(now, before) || was.key !== key)) {
            tell.push({ name: now, title: "You are driving: " + name,
                        body: shortDay(key) + ", " + rtWord + "." + (kind ? " Depart Church " + church + "." : dep && dep.time ? " Depart " + dep.time + "." : "") });
          }
          if (before && !off && !sameName(before, now) && !sameName(before, north) && !sameName(before, south)) {
            tell.push({ name: before, title: "You are not driving: " + name, body: shortDay(was.key) + ", " + rtWord + "." });
          }
        }
        if (tell.length) await tellDriversEach(env, me, tell, "sp" + String(act.id || "").replace(/[^A-Za-z0-9]/g, "").slice(-12), false, true);
      } catch (e) {}
      if (retimed) { try { await specialRetimed(env, me, rec, oldNight, await stopsOf(rec), was); } catch (e) {} }
      return 0;
    };
    return r;
  }
  if (op === "remove") {
    if (!had) return { ok: false, error: "Choose a special event." };
    const n = await specialSeats(env, had.key);
    if (n) return { ok: false, error: n + (n === 1 ? " seat is" : " seats are") + " booked. Cancel them first." };
    list.splice(list.indexOf(had), 1);
    return put(had.name + ", " + shortDay(had.key) + ", taken off.", had.key);
  }
  /* NORTH OFF / SOUTH OFF (w2.176.0, audit 27 Dec 2026, Asim: yes). The
     same four as a Sunday's: on, North, South, all. Passengers booked on a
     route called off are told by the sweep (wakeSpecialOff); its named
     driver is told here, and told again if it runs after all. */
  if (op === "status") {
    if (!had) return { ok: false, error: "Choose a special event." };
    const mode = String(act.mode || "");
    const want = { on: "", North: "North cancelled", South: "South cancelled", all: "Cancelled/declined" }[mode];
    if (want === undefined) return { ok: false, error: "unknown status" };
    const was = String(had.status || "");
    if (want === was) return { ok: false, error: "No change." };
    const offOf = (st) => ["North", "South"].filter((rt) => routeCancelled({ status: st }, rt));
    const before = offOf(was), after = offOf(want);
    let started = null, ended = null;
    for (const rt of after) {
      if (before.indexOf(rt) !== -1) continue;
      try { const t = await tripState(env, had.key, rt); if (t && t.started && !t.ended) started = rt; if (t && t.started && t.ended) ended = rt; } catch (e) {}
    }
    if (started) return { ok: false, error: "The " + started + " run has started. End it first." };
    /* Nor once it is over (w2.199.0, grid test): its passengers had ridden. */
    if (ended) return { ok: false, error: "The " + ended + " run is over." };
    had.status = want;
    had.statusAt = t;
    const words = had.name + ", " + shortDay(had.key) + ": " +
      (!want ? "both routes running." : want === "Cancelled/declined" ? "both routes called off." : after[0] + " called off." +
       (before.length ? " " + (after[0] === "North" ? "South" : "North") + " runs." : ""));
    const r = put(words, had.key);
    r.after = async () => {
      try {
        const tell = [];
        for (const rt of ["North", "South"]) {
          const name = rt === "North" ? had.north : had.south;
          if (!name) continue;
          const nowOff = after.indexOf(rt) !== -1, wasOff = before.indexOf(rt) !== -1;
          if (nowOff && !wasOff) tell.push({ name, title: "Not running: " + had.name, body: shortDay(had.key) + ", " + rt + "." });
          if (!nowOff && wasOff) tell.push({ name, title: "You are driving: " + had.name, body: shortDay(had.key) + ", " + rt + "." });
        }
        if (tell.length) await tellDriversEach(env, me, tell, "spoff", false, true);
      } catch (e) {}
      /* All off is the whole journey off (w2.202.0, Asim): nobody moves. */
      if (isJourney(had) && want !== "Cancelled/declined") {
        for (const rt of after) {
          /* From All off to one bus off (w2.203.0, audit PR 308): that bus's
             passengers move now, as if it had been called off alone. */
          if (before.indexOf(rt) !== -1 && was !== "Cancelled/declined") continue;
          try { await journeyMoveOff(env, had, rt); } catch (e) {}
        }
      }
      return 0;
    };
    return r;
  }
  /* THE BUS ON A ROUTE (w2.183.0, Asim, 28 Dec 2026: "what if it is just
     an event with one bus?"). Any active bus, or "" for the monthly bus; the
     bus already on the other route swaps over. Its named driver is told
     "Bus changed", as on a Sunday. Not once that route's run has started. */
  if (op === "bus") {
    if (!had) return { ok: false, error: "Choose a special event." };
    const rt = String(act.route || "");
    if (["North", "South"].indexOf(rt) === -1) return { ok: false, error: "Choose North or South." };
    const ot = rt === "North" ? "South" : "North";
    const buses = await getBuses(env);
    const want = String(act.reg || "").trim().toUpperCase();
    const hit = want ? buses.find((b) => b && b.active && String(b.reg).toUpperCase() === want) : null;
    if (want && !hit) return { ok: false, error: "Choose a bus from the list." };
    const field = (x) => x === "North" ? "northBus" : "southBus";
    const regOf = async (x) => { try { return (await busFor(env, had.key, x, buses, await getRotaRow(env, had.key))).reg || ""; } catch (e) { return ""; } };
    const before = { North: await regOf("North"), South: await regOf("South") };
    /* The other route only matters when its bus would swap over (w2.184.0,
       audit 28 Dec 2026): a started South no longer blocks a North change
       to a bus South is not using. */
    const swaps = !!(hit && before[ot] && before[ot].toUpperCase() === hit.reg.toUpperCase());
    for (const x of swaps ? [rt, ot] : [rt]) {
      try { const tr = await tripState(env, had.key, x); if (tr && tr.started) return { ok: false, error: "The " + x + " run has started." }; } catch (e) {}
    }
    if (hit && before[ot] && before[ot].toUpperCase() === hit.reg.toUpperCase()) had[field(ot)] = before[rt] || "";
    had[field(rt)] = hit ? hit.reg : "";
    SPECIALS = list;
    const after = { North: await regOf("North"), South: await regOf("South") };
    if (after.North === before.North && after.South === before.South) {
      SPECIALS = null; await loadSpecials(env);
      return { ok: false, error: "No change." };
    }
    const words = had.name + ", " + shortDay(had.key) + ": " +
      ["North", "South"].filter((x) => after[x] !== before[x]).map((x) => x + " " + (after[x] || "no bus")).join(", ") + ".";
    const r = put(words, had.key);
    r.after = async () => {
      try {
        const tell = [];
        for (const x of ["North", "South"]) {
          const name = x === "North" ? had.north : had.south;
          if (!name || after[x] === before[x] || routeCancelled({ status: had.status || "" }, x)) continue;
          tell.push({ name, title: BUS_TELL_TITLE, body: had.name + ", " + shortDay(had.key) + ", " + x + ": " + (after[x] || "no bus") + "." });
        }
        if (tell.length) await tellDriversEach(env, me, tell, "spbus", false, true);
      } catch (e) {}
      return 0;
    };
    return r;
  }
  if (op === "addstop") {
    if (!had) return { ok: false, error: "Choose a special event." };
    const stop = String(act.stop || "").replace(/\s+/g, " ").trim().slice(0, 40);
    const route = String(act.route || "");
    if (!stop) return { ok: false, error: "Type the stop's name." };
    if (["North", "South"].indexOf(route) === -1) return { ok: false, error: "Choose North or South." };
    const time = act.time ? hhmm(act.time) : "";
    if (act.time && !time) return { ok: false, error: "Type the time as 20:40." };
    const base = await stopsOf(had);
    const after = String(act.after || "");
    if (after && !base.some((x) => x.id === after && x.route === route && !x.arrival && !x.depart)) return { ok: false, error: "Choose a stop on " + route + "." };
    let n = 1;
    while ((had.stops || []).some((x) => x.id === "X" + n)) n++;
    had.stops = (had.stops || []).concat([{ id: "X" + n, route, after, stop, where: String(act.where || "").trim().slice(0, 60), time }]);
    const got = specialStopsIn(base.filter((x) => !x.temp), Object.assign({}, had, { stops: had.stops.slice(-1) })).find((x) => x.id === "X" + n);
    return put(had.name + ": " + stop + " added to " + route + (got && got.time ? ", " + got.time : "") + ".", had.key);
  }
  if (op === "dropstop") {
    if (!had) return { ok: false, error: "Choose a special event." };
    const x = (had.stops || []).find((y) => y.id === String(act.stopId || "")) || null;
    if (!x) return { ok: false, error: "That stop is not on the live server." };
    const rows = await liveBookings(env, had.key);
    if (rows.some((b) => b.stopId === x.id)) return { ok: false, error: "Seats are booked at " + x.stop + ". Cancel them first." };
    had.stops = had.stops.filter((y) => y !== x);
    return put(had.name + ": " + x.stop + " taken off.", had.key);
  }
  return { ok: false, error: "unknown special event change" };
}

/* A READ-ONLY KEY (w2.149.0, Asim, 20 Dec 2026): Claude reads the Alerts
   list (what went out, Shown, Opened) and each run's location count, to
   answer "did he get it?" without a coordinator PIN. It reads; it never
   sends, books or changes anything. Made at random on first ask, shown to a
   signed-in coordinator under Alerts. */
const READ_KEY = "read_key";
async function readKeyGet(env, make) {
  let k = await cacheGet(env, READ_KEY);
  if (!k && make) {
    const b = new Uint8Array(18);
    crypto.getRandomValues(b);
    k = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    await cachePut(env, READ_KEY, k).run();
  }
  return typeof k === "string" ? k : "";
}
async function handleReadOnly(env, body) {
  const want = await readKeyGet(env, false);
  const got = String((body && body.key) || "");
  if (!want || got.length !== want.length) return { ok: false, error: "bad key" };
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  if (diff) return { ok: false, error: "bad key" };
  const out = { ok: true, server: SCRIPT_VERSION, alerts: (await coordAlertsFor(env, "")).list };
  if (Array.isArray(body.trips) && body.trips.length) {
    try { out.runs = (await runLocFor(env, body.trips)).trips; } catch (e) {}
  }
  return out;
}

async function handleCoord(env, body) {
  const auth = await coordAuth(env, body || {});
  if (auth.error) return { body: auth.error };
  try { await ensureCoord(env); }
  catch (e) { return { body: { ok: false, error: "The live server could not open its coordinator table." } }; }
  const me = auth.me;
  const op = String((body && body.op) || "load");
  if (op === "load") {
    const out = await coordLoad(env, me);
    /* Alerts ride on every load, which the app asks for every thirty
       seconds while it is open: that is how its bell keeps listening. */
    if (out && out.ok) { try { out.alerts = await coordAlertsFor(env, me.name); } catch (e) {} }
    return { body: out };
  }
  /* Alerts opened: everything up to now is read. From w2.40.0. */
  if (op === "alerts") {
    if (body.read) await cachePut(env, coordReadKey(me.name), Date.now()).run();
    return { body: { ok: true, alerts: await coordAlertsFor(env, me.name) } };
  }
  /* The read-only key, made on first ask (w2.149.0). */
  /* Sent messages (w2.213.0). */
  if (op === "sent") return { body: await coordSent(env, body.before, body.by) };
  if (op === "readkey") return { body: { ok: true, key: await readKeyGet(env, true) } };
  if (op === "bookings") return { body: await coordBookings(env, me, body.sunday) };
  if (op === "movetime") return { body: await coordMoveTime(env, body) };
  if (op === "runs") return { body: await coordRuns(env, me, body.sunday) };
  if (op === "report") return { body: await coordReport(env, me, String(body.name || "")) };
  if (op === "pdf") return { body: await coordPdf(env, me, body) };
  if (op === "pdfsave") return { body: await coordPdfSave(env, me, body) };
  /* Photos on a defect, from w2.50.0. */
  if (op === "photos") return { body: await coordPhotos(env, body) };
  if (op === "act") {
    const out = await coordAct(env, me, body.act || {});
    return { body: out, knock: !!(out && out.ok && !out.duplicate) };
  }
  return { body: { ok: false, error: "unknown op" } };
}

/* ---- SERVER PUSH (w2.122.0, Asim 6 Dec 2026) ------------------------------
   Every open app holds one line to this server (a WebSocket, held by the one
   Durable Object below). After anything changes, every line is sent a bare
   "changed", and each app asks again at once for what it already asks for
   every five seconds. Nothing personal goes down the line: no booking, no
   name, no number. The five-second asking stays as the backstop, so a phone
   whose line has dropped is never more than five seconds behind.

   Hibernating sockets: an idle line costs nothing, and the apps' "ping" is
   answered without waking the object. */
const HUB_LINES_PER_CALLER = 200;
export class Hub {
  constructor(state, env) {
    this.state = state;
    try { state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong")); } catch (e) {}
  }
  async fetch(request) {
    if (String(request.headers.get("upgrade") || "").toLowerCase() === "websocket") {
      /* At most HUB_LINES_PER_CALLER lines from one address (w2.125.0, audit
         6 Dec 2026). Generous, because a whole congregation on the Church
         wifi shares one address. */
      const who = "ip:" + String(request.headers.get("cf-connecting-ip") || "unknown").slice(0, 60);
      let held = 0;
      try { held = this.state.getWebSockets(who).length; } catch (e) {}
      if (held >= HUB_LINES_PER_CALLER) return new Response("too many lines", { status: 429 });
      const pair = new WebSocketPair();
      const client = pair[0], server = pair[1];
      this.state.acceptWebSocket(server, [who]);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (request.method === "POST") {
      let what = "";
      try { what = String((await request.json()).what || "").slice(0, 24); } catch (e) {}
      const msg = JSON.stringify({ t: "changed", what: what, at: Date.now() });
      let n = 0;
      for (const ws of this.state.getWebSockets()) { try { ws.send(msg); n++; } catch (e) {} }
      return new Response(JSON.stringify({ ok: true, sent: n }), { headers: { "content-type": "application/json" } });
    }
    return new Response("hub", { status: 400 });
  }
  async webSocketMessage(ws, msg) { if (msg === "ping") { try { ws.send("pong"); } catch (e) {} } }
  async webSocketClose(ws, code) { try { ws.close(code === 1005 ? 1000 : code, "bye"); } catch (e) {} }
  async webSocketError(ws) { try { ws.close(1011, "error"); } catch (e) {} }
}

function clockPokeDue(now) {
  const p = londonParts(now);
  return p.dow === 0 && p.hh >= 7 && p.hh < 14;
}

function hubStub(env) {
  if (!env || !env.HUB) return null;
  return env.HUB.get(env.HUB.idFromName("hub"));
}
/* Tell every open app that something changed. Never throws, never waited on
   by the person who made the change. */
async function hubPoke(env, what) {
  const stub = hubStub(env);
  if (!stub) return;
  try {
    await stub.fetch("https://hub/poke", { method: "POST", body: JSON.stringify({ what: String(what || "") }) });
  } catch (e) {}
}
/* Only a write the server took (w2.125.0, audit 6 Dec 2026): a refused or
   repeated one changed nothing, so no open app is sent to ask again. */
async function hubPokeIfTaken(env, res, what) {
  let b = null;
  try { b = await res.clone().json(); } catch (e) { return; }
  if (!b || b.ok !== true || b.duplicate || b.valid === false) return;
  await hubPoke(env, what);
}

export default {
  async fetch(request, env, ctx) {
    if (env && env.DB) await loadSpecials(env);
    const url = new URL(request.url);
    const p = url.searchParams;
    const later = (job) => {
      try { if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(job); } catch (e) {}
    };

    /* A phone has just written something the sheet should have. The knock
       goes after the answer, so nobody at a kerb waits on Apps Script. Every
       open app is told too (w2.122.0). */
    const knock = (res, why) => {
      later(pokeSheet(env, why));
      if (env.HUB) later(hubPokeIfTaken(env, res, why));
      return res;
    };
    /* A change from the spreadsheet: every open app is told, nothing else. */
    const told = (res, why) => { if (env.HUB) later(hubPoke(env, why)); return res; };

    /* The line every open app holds (w2.122.0). */
    if (p.get("ws") && String(request.headers.get("upgrade") || "").toLowerCase() === "websocket") {
      const stub = hubStub(env);
      if (!stub) return new Response("no hub", { status: 503 });
      return stub.fetch(request);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET,POST,OPTIONS",
        "access-control-allow-headers": "content-type"
      } });
    }

    /* The driver app's way to the sheet, from w2.67.0. See sheetRelay. */
    if (url.pathname.replace(/\/+$/, "") === "/sheet") {
      try { return await sheetRelay(request, env, url); }
      catch (e) { return json({ ok: false, error: "the sheet did not answer" }); }
    }

    /* Who is asking, for counting wrong PINs per phone (w2.64.0). A copy of
       env per request, so two requests at once never share it. */
    try {
      const caller = await callerOf(request, env);
      if (caller) env = Object.assign(Object.create(env), { CALLER: caller });
    } catch (e) {}

    /* Before anything can answer, because json() reads it synchronously.
       Cached in the isolate, so this is a database read once every five
       minutes and a no-op the rest of the time. */
    await sheetVersionLoad(env);

    try {
      if (request.method === "GET") {
        /* Both answer ok:false with a reason rather than throwing when the
           shelf is empty or old. The driver app reads that as "ask Apps
           Script instead" and the morning carries on, slowly. */
        /* The public half of the signing key, so a page can subscribe. Public
           by design — it is what a push service checks the signature against —
           and fetched rather than pasted into config.js, so there is nothing
           to keep in step. */
        if (p.get("vapid")) return json({ ok: true, key: (await vapidKeys(env)).pub });
        if (p.get("rota")) {
          const ro = await cachedRota(env, p.get("from"), p.get("weeks"));
          /* Special events and who drives them (w2.169.0), for the Driver App. */
          try { if (ro && ro.ok) ro.specials = await specialsForDriversBuses(env, specialsForDrivers()); } catch (e) {}
          return json(ro);
        }
        if (p.get("last")) return json(await cachedLast(env));
        if (p.get("bus")) {
          /* A date the page chose (w2.165.0): a special event, or the Sunday. */
          const d = String(p.get("date") || "");
          return json(await busPayload(env, d && busDateAllowed(d) ? d : "", p.get("ref"), p.get("pid")));
        }
        if (p.get("board")) return json(await boardPayload(env, p.get("route"), p.get("phone"), p.get("driver"),
          p.get("lat") ? { lat: p.get("lat"), lng: p.get("lng"), acc: p.get("acc"), age: p.get("fixAge") } : null, ctx,
          p.get("key") || "", p.get("date") || ""));
        if (p.get("trip")) {
          return p.get("route")
            ? json(await tripDriverPayload(env, p.get("route")))
            : json(await withDoneTimes(env, await tripPayload(env, p.get("ref"), p.get("r"), p.get("s"), p.get("pid"), p.get("rt"))));
        }
        return json({ ok: true, service: "minibus api" });
      }

      if (request.method === "POST") {
        /* text/plain on purpose, exactly as the pages already send it: a JSON
           content type would trigger a CORS preflight and double every write. */
        const body = JSON.parse(await request.text() || "{}");
        const action = String(body.action || "");

        /* Bookings and identify carry no token and never have: there is
           nothing on a booking row that names anybody, and the passenger page
           must never need to hold the driver token. */
        if (action === "booking") return knock(await handleBooking(env, body.booking), "booking");
        if (action === "identify") return await handleIdentify(env, body);
        if (action === "skipme") return json(await handleSkipMe(env, body));

        /* No token on these three, for the same reason bookings carry none:
           the passenger page must never hold the driver token. Subscribing
           gives nothing away — the endpoint is the phone's own — and pushwhat
           answers only about the endpoint it was asked with, which the caller
           had to know already. */
        /* THE TWO THE EMAIL PAGE CALLS, and neither carries the shared
           token. That page is opened from a message on whatever device is to
           hand and holds no secret of its own, and the shared token is in
           config.js, which every phone downloads, so requiring it here would
           protect nothing anyway.

           What protects these is what should: the link token is the
           credential for LOOKING, and it reveals only what the email already
           said; the coordinator's PIN is the credential for ACTING. */
        if (action === "linkwhat") return await handleLinkWhat(env, body);
        if (action === "linkdo")   return knock(await handleLinkDo(env, body), "linkdo");

        if (action === "subscribe")   return await handleSubscribe(env, body);
        if (action === "pushapp")     return await handlePushApp(env, body);
        if (action === "unsubscribe") return await handleUnsubscribe(env, body);
        if (action === "pushwhat") {
          const said = await pushWhat(env, body.endpoint, body);
          {
            const sw = sentWordsFor(env, body.endpoint, said).catch(() => {});
            if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(sw); else await sw;
          }
          /* When this phone last showed an alert (w2.155.0), for the health
             check's silent passenger phones. */
          if (said && said.ok && String(said.tag || "") !== "test") {
            const st = shownStamp(env, body.endpoint).catch(() => {});
            if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(st); else await st;
          }
          /* Shown, and the receipt the phone keeps for Opened (w2.149.0). */
          let x = null;
          try { x = await rcptShown(env, body.endpoint, said); } catch (e) {}
          if (x) {
            const go = rcptShownMark(env, x);
            if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(go); else await go;
            if (said && typeof said === "object") said.rid = x.rid;
          } else if (said && said.ok && String(said.tag || "").indexOf("c|") === 0) {
            /* A coordinator alert shown (w2.156.0). */
            try { if (await coordShownMark(env, body.endpoint, String(said.tag).slice(2), "shown")) said.rid = "c:" + String(said.tag).slice(2); } catch (e) {}
          }
          return json(said);
        }
        if (action === "pushopen")    return json(await handlePushOpen(env, body));
        if (action === "readonly")    return json(await handleReadOnly(env, body));
        /* Same reasoning, plus: it only ever pushes to an endpoint that is
           already subscribed, and the caller had to know that endpoint to ask.
           There is nothing here a token would protect. */
        if (action === "testpush")    return await handleTestPush(env, body);
        if (action === "testseen")    return await handleTestSeen(env, body);

        if (String(body.token || "") !== tokenOf(env)) return json({ ok: false, error: "bad token" });
        if (SHEET_ONLY_ACTIONS.indexOf(action) !== -1 && !sheetTokenOk(env, body)) {
          return json({ ok: false, error: "bad sheet token" });
        }

        /* Answers which copy this Worker is, which json() has already
           attached, and WHO HAS NOT GOT ALERTS ON. Used by the spreadsheet's
           Is everything working report. */
        if (action === "ping") return json(await alertRoll(env));

        /* Token checked, like every other write-adjacent action. The PIN
           itself is never stored here and never returned; only yes or no. */
        if (action === "pin") return await handlePin(env, body.pin || body);
        /* The numbers behind Call passenger, from w2.46.0. The driver of the
           run on that route only, with his PIN. */
        if (action === "stoppeople") return await handleStopPeople(env, body.who || body);
        if (action === "specialpeople") return await handleSpecialPeople(env, body.who || body);
        /* A driver's own PIN, from w2.39.0. Each checks the PIN he has now. */
        if (action === "pinchange") return knock(await handlePinChange(env, body.pin || {}), "pin");
        if (action === "pinkeep") return knock(await handlePinKeep(env, body.pin || {}), "pin");

        /* From w2.64.0 a run's taps need the driver's key: his name on a
           run means his PIN was keyed. Refused, not lost: the phone keeps
           them and sends them again once it has the key. */
        if (action === "trip") {
          const t = body.trip || {};
          if (!(await driverSureOf(env, t.driver, body.key, keylessOf(body)))) {
            await keyRefused(env, t.driver, "stop taps", keylessOf(body));
            return json({ ok: false, error: "pin" });
          }
          return knock(await handleTrip(env, t), "trip");
        }
        /* A driver asking for a swap or cover. Same body as Apps Script's
           rotaRequest, so the app sends one thing to either server. */
        if (action === "rotaRequest") {
          const r = body.request || {};
          const sure = await driverSureOf(env, r.driver, body.key, keylessOf(body));
          if (!sure) {
            await keyRefused(env, r.driver, "rota request", keylessOf(body));
            return json({ ok: false, error: "pin" });
          }
          /* From an older phone with no key: the coordinator is told. */
          if (sure === "old") r.reason = "Not confirmed by PIN. " + String(r.reason || "");
          return knock(await handleRotaRequest(env, r), "request");
        }
        /* The walkaround. Token checked like every other write. */
        /* A walkaround is never refused: written down beats blocked. Without
           the key it is filed as not confirmed, and it cannot lift a stop. */
        if (action === "check") {
          const c = body.check || {};
          const sure = (await driverSureOf(env, c.driver, body.key, false)) === "key";
          if (!sure) c.pinState = "unconfirmed";
          return knock(await handleCheck(env, c, sure), "check");
        }
        /* A parked reading, from w2.65.0. A run's rule: his name on it means
           his PIN was keyed. */
        if (action === "handask") return told(json(await handleHandAsk(env, body)), "handask");
        if (action === "parked") {
          const pk = body.parked || {};
          /* No old phone sends this, so a post without the key is not let
             through as one: his key, or a driver with no PIN. */
          const sure = await driverSureOf(env, pk.driver, body.key, false);
          if (!sure) return json({ ok: false, error: "pin" });
          const out = await handleParked(env, pk, sure);
          if (!out.ok || out.again) return json(out);
          try { if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(tellParked(env, out.parked)); }
          catch (e) {}
          return knock(json(out), "parked");
        }
        /* BUS USED, from w2.110.0: a weekday trip keyed in the Driver App,
           under the signed-in driver's own name, with his key. Filed as a
           Vehicle Log entry like the Coordinator App's, quietly. */
        if (action === "busused") {
          const u = body.used || {};
          const who = String(u.driver || "").trim().slice(0, 60);
          const sure = await driverSureOf(env, who, body.key, false);
          if (!sure) return json({ ok: false, error: "pin" });
          await ensureCoord(env);
          const out = await coordAct(env, { name: who }, { id: u.id, kind: "vlog", what: "Bus used", status: "Done",
            reg: u.reg, done: u.day, miles: u.miles, taken: u.taken, fuel: u.fuel, fuelNotNoted: !!u.fuelNotNoted,
            drove: who, source: "Driver App" });
          return out && out.ok && !out.duplicate ? knock(json(out), "vlog") : json(out || { ok: false });
        }
        /* From w2.60.0: a check's first stage opened, and the hub's duty card. */
        if (action === "checkgo") return await handleCheckGo(env, body);
        if (action === "duty") return await handleDuty(env, body);
        /* A photo on a reported item, from w2.50.0. Nothing for the sheet
           to collect, so no knock. */
        if (action === "photo") return await handlePhoto(env, body.photo);
        /* Letting a bus out with a fault on it. Checks its own PIN. */
        if (action === "authorise") return knock(await handleAuthorise(env, body), "authorise");
        if (action === "endrun") return knock(await handleEndRun(env, body), "endrun");
        /* An MOT run starting or ending, from w2.36.0. */
        if (action === "motrun") {
          const m = (body && body.motrun) || {};
          if (!(await driverSureOf(env, m.who, body.key, keylessOf(body)))) {
            await keyRefused(env, m.who, "MOT run", keylessOf(body));
            return json({ ok: false, error: "pin" });
          }
          return await handleMotrun(env, body);
        }
        /* The Outcome column, edited on the spreadsheet. Token checked. */
        /* Minting one. Token checked: only the spreadsheet asks for these. */
        if (action === "mint") return await handleMintLink(env, body);
        if (action === "outcome") return await handleOutcome(env, body);
        if (action === "cleartrips") return told(await handleClearTrips(env, body), "cleartrips");
        if (action === "sync") return told(await handleSync(env, body), "sync");
        /* An alert Apps Script has just emailed, for the coordinators' phones. */
        if (action === "coordAlert") return await handleCoordAlert(env, body);
        /* An email the spreadsheet has just sent, for the Alerts list. */
        if (action === "sentMail") return await handleSentMail(env, body);
        /* A batch the spreadsheet sent, for the coordinators' trail. */
        if (action === "trail") return await handleTrail(env, body);
        if (action === "drain") return await handleDrain(env, body);
        /* Who has alerts on no phone, for the sheet's weekly email. */
        if (action === "unalerted") return json({ ok: true, names: await driversUnalerted(env) });
        /* One driver's alert from the sheet (w2.114.0): the Driver App first;
           the sheet emails a name no phone took. */
        if (action === "drivertell") return await handleDriverTell(env, body);
        /* Live location per run, for the Sunday run report (w2.105.0). */
        if (action === "livelog") return json(await runLocFor(env, body.trips));
        /* That Sunday's moved stops and second trips, for the run report
           (w2.109.0, sheet v1.152.0). */
        if (action === "dayplan") return json(await dayPlanFor(env, body.sunday));
        if (action === "drained") return await handleDrained(env, body);
        /* A booking edited by hand on the Bus Bookings tab. Token checked. */
        if (action === "sheetbookings") return told(await handleSheetBookings(env, body), "sheetbookings");
        /* A time typed on the Trip Events tab, from w2.64.0. */
        if (action === "sheettrips") return told(await handleSheetTrips(env, body), "sheettrips");
        /* A parked reading corrected on the Checks tab, from w2.66.0. */
        if (action === "sheetparked") return told(await handleSheetParked(env, body), "sheetparked");
        /* Whether a write a phone sent straight to the sheet carried its
           driver's key, from w2.64.0. Only this server holds the keys. */
        if (action === "keyok") {
          const sure = await driverSureOf(env, body.driver, body.key, body.keyless === true);
          return json({ ok: true, confirmed: sure === "key", allowed: !!sure, sure: sure });
        }
        /* The coordinator's app. Token checked, and then his PIN on every
           call. A change knocks, like a booking, once he has his answer. */
        if (action === "coord") {
          const out = await handleCoord(env, body);
          const res = json(out.body);
          return out.knock ? knock(res, "coord") : res;
        }
        return json({ ok: false, error: "unknown action" });
      }

      return json({ ok: false, error: "method" }, 405);
    } catch (err) {
      /* The real text goes back, as Apps Script's did — it is the only way a
         fault gets diagnosed on Monday. Both pages already refuse to put
         developer's English on a screen; machineSpeak catches it there. */
      /* From w2.80.0 (audit, 4 Nov) the real text goes to the Worker's own
         log, which Observability shows, and the caller is told only that it
         failed: the text could show a stranger how this server works. */
      try { console.error("minibus api fault:", (err && err.stack) || String(err)); } catch (e) {}
      return json({ ok: false, error: "server fault" });
    }
  },

  /* The Cron Trigger. See THE CLOCK. */
  async scheduled(event, env, ctx) {
    if (env && env.DB) await loadSpecials(env);
    await sheetVersionLoad(env);
    await clockTick(env);
    /* What the clock itself changes on a Sunday morning (bookings closing at
       06:00, a run the server ends): every open app told once a minute,
       07:00 to 14:00 London, from w2.122.0. */
    if (clockPokeDue(new Date()) && env.HUB) {
      try { ctx.waitUntil(hubPoke(env, "clock")); } catch (e) {}
    }
  }
};
