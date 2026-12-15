// End-to-end test of the Slack Events webhook (src/routes/api/parlay/events)
// against the BUILT site: starts `vite preview` with the outside world mocked
// (mock-slack.mjs: Slack, ESPN scoreboard, ESPN player search), posts signed
// Slack events, and checks what the bot would have done - board edits, ✅/⚠️/🔒
// reactions, thread replies, the moving lock, odds. Needs `npm run build`
// first (CI does); skipped locally without one.
// Run: node scripts/test/webhook.e2e.mjs
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)), root = join(here, "..", "..");
if (!existsSync(join(root, ".svelte-kit", "output", "server"))) {
  console.log(process.env.CI ? "webhook e2e: no build output - run `npm run build` first" : "webhook e2e: SKIPPED (no build - run `npm run build` first)");
  process.exit(process.env.CI ? 1 : 0);
}

const PORT = await new Promise((res) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); }); // a free port, so back-to-back runs never collide
const SECRET = "e2e-signing-secret", CH = "C09EEV8M32S", SELF = "U0C3B7QEC9M";
const LEE = "US0P6RDSR", BRYAN = "UTB8NMCLQ", TIM = "USJRGKTDJ", CYRES = "U02SQMEQ4R1"; // The Maniacs, Immigrants, Crab Boilers, Risky Business
const PLACER_MENTION = "<@U0650HX32KV>"; // Dirty Birds, the fixture's placer
const dir = mkdtempSync(join(tmpdir(), "parlay-e2e-"));
const STATE = join(dir, "state.json"), LOG = join(dir, "slack.jsonl");
writeFileSync(STATE, "{}"); writeFileSync(LOG, "");

const fixture = (name) => JSON.parse(readFileSync(join(here, "fixtures", `${name}.json`), "utf8"));
const PLAYERS = { "garrett wilson": "NYJ", "davante adams": "LAR", "derrick henry": "BAL", "jalen coker": "CAR" };
// kickoffIn: when the slate's FIRST game (Thursday night) starts, relative to now
const setState = (messages, { kickoffIn = 26 * 3600e3, replies = [], aiText = null } = {}) => { writeFileSync(STATE, JSON.stringify({ messages, replies, firstKickoffInMs: kickoffIn, players: PLAYERS, aiText })); writeFileSync(LOG, ""); };
const calls = () => readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.method !== "espn.scoreboard");

// The Tuesday channel (5 legs, a live pinned board). The Maniacs' leg is Buffalo/Chargers - both on a bye in the slate - so it
// is split out: BASE is the clean 4-leg week, BYE_MSG is the bad one.
const tuesday = fixture("week3-tuesday").messages;
const BYE_MSG = tuesday.find((m) => !m.bot_id && /Buffalo to cover/.test(m.text || "")); // the manager's post - not the board that echoes it
const BASE = tuesday.filter((m) => m !== BYE_MSG);
const LOCKED = fixture("week3-locked").messages.filter((m) => m.bot_id || !/Buffalo to cover/.test(m.text || ""));
const nowTs = () => `${Date.now() / 1000}`;
const BOARD = (msgs) => msgs.find((m) => m.bot_id && /WEEK 3 BOARD/.test(m.text || ""));

const post = async (body, { sign = true, retry = false } = {}) => {
  writeFileSync(LOG, ""); // each post is judged on its own calls
  const raw = JSON.stringify(body), ts = String(Math.floor(Date.now() / 1000));
  const sig = "v0=" + createHmac("sha256", sign ? SECRET : "wrong").update(`v0:${ts}:${raw}`).digest("hex");
  const before = done();
  const r = await fetch(`http://127.0.0.1:${PORT}/api/parlay/events`, { method: "POST", headers: { "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": sig, ...(retry ? { "x-slack-retry-num": "1" } : {}) }, body: raw });
  const out = { status: r.status, text: await r.text() };
  // The endpoint answers Slack immediately and finishes the work in the background (waitUntil), so wait for
  // the server's "parlay events:" log line. Requests that do no work (bad signature, retries, bot echoes) never log one.
  for (let i = 0; i < 60 && done() === before; i++) await new Promise((res) => setTimeout(res, 20));
  return out;
};
const msg = (user, text, extra = {}) => ({ type: "event_callback", authorizations: [{ user_id: SELF }], event: { type: "message", channel: CH, user, text, ts: nowTs(), ...extra } });
const replies = () => calls().filter((x) => x.method === "chat.postMessage");
const reacts = (name) => calls().filter((x) => x.method === "reactions.add" && x.body.name === name);

let serverLog = "";
const done = () => (serverLog.match(/parlay events:/g) || []).length;
let pass = 0, fail = 0;
const t = async (name, fn) => { try { if (await fn()) pass++; else { fail++; console.log(`  FAIL ${name}`); } } catch (e) { fail++; console.log(`  FAIL ${name} → ${e.message}`); } };

const server = spawn(process.execPath, [join(root, "node_modules", "vite", "bin", "vite.js"), "preview", "--host", "127.0.0.1", "--port", String(PORT), "--strictPort"], { // vite directly (not npx) so kill() reaches it; explicit host - bare "localhost" is ::1 on GitHub runners
  cwd: root, stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, NODE_OPTIONS: `--import=${join(here, "mock-slack.mjs")}`, PARLAY_MOCK_STATE: STATE, PARLAY_MOCK_LOG: LOG, PARLAY_MOCK_SLATE: join(here, "fixtures", "espn-week7-scoreboard.json"), PARLAY_TEST_SLATE_TTL: "1", SLACK_SIGNING_SECRET: SECRET, SLACK_BOT_TOKEN: "xoxb-e2e", ANTHROPIC_API_KEY: "e2e-key" },
});
server.stdout.on("data", (d) => { serverLog += d; }); server.stderr.on("data", (d) => { serverLog += d; });
const exited = new Promise((r) => server.on("exit", r));
const stop = async () => { try { server.kill("SIGTERM"); } catch { /* already gone */ } await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]); };

try {
  for (let i = 0; i < 120; i++) { // wait for the preview server (CI runners can be slow to boot it)
    try { if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) break; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
    if (i === 119) throw new Error(`preview server never answered\n${serverLog}`);
  }

  await t("handshake: url_verification echoes the challenge", async () => (await post({ type: "url_verification", challenge: "abc123" })).text.includes("abc123"));
  await t("security: bad signature → 401", async () => (await post(msg(LEE, "Bills ML"), { sign: false })).status === 401);
  setState(BASE);
  await t("security: Slack re-delivery is ignored (no second board edit)", async () => (await post(msg(LEE, "Vikings ML"), { retry: true })).status === 200 && calls().length === 0);

  // ── open week ──
  const TIMS = { ts: "1790200000.000100", user: TIM, text: "Jalen Coker over yards" };
  setState([TIMS, ...BASE]);
  await t("open week: a new leg → board edited (5/12), ✅ on it, prop shows n/a, nothing else posted", async () => {
    await post(msg(TIM, TIMS.text, { ts: TIMS.ts }));
    const c = calls(), upd = c.find((x) => x.method === "chat.update");
    return upd && /WEEK 3 BOARD — 5\/12 legs/.test(upd.body.text) && /\*Crab Boilers\* — Jalen Coker over yards \(n\/a\)/.test(upd.body.text) && /\*Risky Business\* — Vikings ML \(-285\)/.test(upd.body.text) && /Est\. parlay at DraftKings: \*-285\* \(1 of 5 legs priced/.test(upd.body.text) && reacts("white_check_mark").some((x) => x.body.timestamp === TIMS.ts) && replies().length === 0;
  });
  await t("open week: no Thursday leg → the board's lock is the earliest game with a leg (Sunday 12:45pm ET-ish), not Thursday night", async () => {
    const upd = calls().find((x) => x.method === "chat.update");
    const m = upd.body.text.match(/locks \*<!date\^(\d+)\^/);
    const lock = Number(m[1]) * 1000, thursdayKickoff = Date.now() + 26 * 3600e3;
    return lock > thursdayKickoff + 24 * 3600e3; // days later, not Thursday's 15-minutes-before
  });
  setState(BASE);
  await t("open week: chatter → nothing posted, nothing reacted", async () => { await post(msg(LEE, "Bryan I don't even have time to do my real work lol")); return !calls().some((x) => x.method === "chat.postMessage" || x.method === "reactions.add"); });
  await t("loop guard: the bot's own board edit (message_changed) → zero Slack calls", async () => {
    await post({ type: "event_callback", authorizations: [{ user_id: SELF }], event: { type: "message", subtype: "message_changed", channel: CH, message: { user: SELF, bot_id: "B1", text: "📋 *WEEK 3 BOARD*" }, previous_message: { text: "old" } } });
    return calls().length === 0;
  });
  await t("open week: '@bot who's missing?' → thread reply, board untouched", async () => {
    await post(msg(LEE, `<@${SELF}> who's missing?`, { ts: "1790200000.000200" }));
    const c = calls(), rep = c.find((x) => x.method === "chat.postMessage");
    return rep && rep.body.thread_ts === "1790200000.000200" && /Still missing/.test(rep.body.text);
  });

  // ── conversation: the bot follows a thread it's part of ──
  {
    const Q = { ts: "1790201000.000100", user: TIM, text: "Hey Parlay Builder, what's the current bet?" };
    const A = { ts: "1790201000.000200", user: SELF, bot_id: "B1", thread_ts: Q.ts, text: "*4/12 legs in* · locks Sunday" };
    const ai = (c) => c.find((x) => x.method === "anthropic.messages");
    setState(BASE, { replies: [A], aiText: "Yours isn't in yet, Crab Boilers - post a leg before Sunday." });
    await t("follow-up: 'what about mine?' right under the bot's answer → answered in the thread, without naming the bot", async () => {
      await post(msg(TIM, "what about mine?", { ts: "1790201000.000300", thread_ts: Q.ts }));
      const rep = replies()[0];
      return rep && rep.body.thread_ts === Q.ts && /Yours isn't in yet/.test(rep.body.text);
    });
    await t("follow-up: the AI was given the thread, the board, the asker and the time", async () => {
      const req = ai(calls()), u = req?.body?.messages?.[0]?.content || "";
      return /This thread so far/.test(u) && /Parlay Builder \(you\): \*4\/12 legs in\*/.test(u) && /Legs on the board:/.test(u) && /Risky Business: "Vikings ML"/.test(u) && /Asker: the Crab Boilers manager/.test(u) && /Now: /.test(u) && /Latest message, to answer: what about mine\?/.test(u);
    });
    setState(BASE, { replies: [A], aiText: "should not be used" });
    await t("banter in the thread ('I asked the bot not you') → the bot stays out", async () => { await post(msg(CYRES, "I wasn't talking to you", { ts: "1790201000.000400", thread_ts: Q.ts })); return replies().length === 0 && !ai(calls()); });
    const OTHER = { ts: "1790201000.000350", user: CYRES, thread_ts: Q.ts, text: "Aaron's leg is tonight" };
    setState(BASE, { replies: [A, OTHER], aiText: "should not be used" });
    await t("a question to someone else after a human spoke → the bot stays out", async () => { await post(msg(TIM, "what about mine?", { ts: "1790201000.000500", thread_ts: Q.ts })); return replies().length === 0; });
    setState(BASE, { aiText: "Vikings ML is the only priced leg so far, at -285." });
    await t("context question ('is that one priced?') → the AI answers with the rules engine's facts in hand", async () => {
      await post(msg(LEE, `<@${SELF}> which leg is priced? and is mine in?`, { ts: "1790201000.000600" }));
      const rep = replies()[0], u = ai(calls())?.body?.messages?.[0]?.content || "";
      return rep && /only priced leg/.test(rep.body.text) && /The rules engine's answer to this/.test(u);
    });
    setState(BASE);
    await t("AI unavailable → the rules engine's answer still goes out", async () => {
      await post(msg(LEE, `<@${SELF}> which leg is priced? and is mine in?`, { ts: "1790201000.000700" }));
      const rep = replies()[0];
      return rep && rep.body.text.length > 0 && !/should not be used/.test(rep.body.text);
    });
    setState(BASE, { aiText: "should not be used" });
    await t("plain status question → rules engine only, no AI call", async () => { await post(msg(LEE, `<@${SELF}> who's missing?`, { ts: "1790201000.000800" })); return /Still missing/.test(replies()[0]?.body.text || "") && !ai(calls()); });
  }

  // ── Week 10: legs said to the bot ──
  setState(BASE);
  await t("'Add Bengals ML for me @bot' (top level) → on the board as Bengals ML", async () => {
    const M = { ts: "1790202000.000100", user: LEE, text: `Add Bengals ML for me <@${SELF}>` };
    setState([M, ...BASE]);
    await post(msg(LEE, M.text, { ts: M.ts }));
    const upd = calls().find((x) => x.method === "chat.update");
    return upd && /\*The Maniacs\* — Bengals ML/.test(upd.body.text) && reacts("white_check_mark").some((x) => x.body.timestamp === M.ts);
  });
  {
    const Q = { ts: "1790202100.000100", user: LEE, text: `<@${SELF}> what is the current parlay?`, reply_count: 2 };
    const A = { ts: "1790202100.000200", user: SELF, bot_id: "B1", thread_ts: Q.ts, text: "Week 3: *4/12 legs in*" };
    const R = { ts: "1790202100.000300", user: LEE, thread_ts: Q.ts, text: "Add Bengals ML for me" };
    setState([Q, ...BASE], { replies: [A, R] });
    await t("…and the same leg replied under the bot's answer (not the opener) → on the board, ✅'d", async () => {
      await post(msg(LEE, R.text, { ts: R.ts, thread_ts: Q.ts }));
      const upd = calls().find((x) => x.method === "chat.update");
      return upd && /\*The Maniacs\* — Bengals ML/.test(upd.body.text) && reacts("white_check_mark").some((x) => x.body.timestamp === R.ts);
    });
  }

  // ── off-season: no board, only the sign-off - a question to the bot still gets an answer (Dec 15, Tim got silence) ──
  {
    const SIGN = { ts: "1790300000.000100", user: SELF, bot_id: "B1", text: "🏁 That's a wrap on the 2026 Parlay Builder - 14 weeks of legs." };
    setState([SIGN], { aiText: "No per-bettor stats this season, chief." });
    await t("off-season: '@Parlay Builder was I the best bettor?' is answered", async () => {
      await post(msg(TIM, `<@${SELF}> was I the best bettor?`, { ts: "1790300000.000200" }));
      return replies().length === 1 && replies()[0].body.text.length > 0;
    });
  }

  // ── leg records (Dec 15: Tim asked for everyone's record and got "I do parlays, not stats") ──
  {
    const LOCK = { ts: "1790310000.000100", user: SELF, bot_id: "B1", reply_count: 1, text: ":lock: *Week 10 legs are locked* — 2/12 in.\n• *The Maniacs* — Bengals ML (-192)\n• *Crab Boilers* — Dylan Sampson over 3.5 receptions (+119)" };
    const RES = { ts: "1790310000.000200", user: SELF, bot_id: "B1", thread_ts: LOCK.ts, text: ":bar_chart: *Week 10 results* · 2 :white_check_mark: · parlay *HIT*\n:white_check_mark: *The Maniacs* — Bengals ML _(PIT 18-38 CIN, final)_\n:white_check_mark: *Crab Boilers* — Dylan Sampson over 3.5 receptions _(4 catches)_" };
    setState([LOCK, ...BASE], { replies: [RES], aiText: "should not be used" });
    await t("'@bot I want to know each persons individual betting record' → the league leg table, no AI", async () => {
      await post(msg(TIM, `<@${SELF}> I want to know each persons individual betting record`, { ts: "1790310000.000300" }));
      const r = replies()[0]?.body.text || "";
      return /^📒 \*\d{4} leg records\*/.test(r) && /\*Crab Boilers\* — \d+-\d+/.test(r) && !calls().some((c) => c.method === "anthropic.messages");
    });
    setState([LOCK, ...BASE], { replies: [RES] });
    await t("'@bot what's my record?' → the asker's team, week by week", async () => {
      await post(msg(TIM, `<@${SELF}> what's my record?`, { ts: "1790310000.000400" }));
      return /^📒 \*Crab Boilers\* — /.test(replies()[0]?.body.text || "") && /Wk 10 — Dylan Sampson/.test(replies()[0]?.body.text || "");
    });
  }

  // ── this season's real questions ──
  {
    const ASK = { ts: "1790320000.000100", user: TIM, text: "Was I the best bettor?" };
    setState([ASK, ...BASE], { aiText: "should not be used" });
    await t("bare '@Parlay Builder' right after a question answers that question (Tim, Dec 15)", async () => {
      await post(msg(TIM, `<@${SELF}>`, { ts: "1790320000.000200" }));
      return /^📒 \*\d{4} leg records\*/.test(replies()[0]?.body.text || "");
    });
    setState(BASE, { aiText: "should not be used" });
    await t("bare '@Parlay Builder' out of the blue → the help card", async () => { await post(msg(TIM, `<@${SELF}>`, { ts: "1790320000.000300" })); return /^Here's what I do:/.test(replies()[0]?.body.text || ""); });
    setState(BASE, { aiText: "should not be used" });
    await t("'on a scale of 1 to 10, how dumb is @Tim?' → his team's scorecard", async () => { await post(msg(LEE, `<@${SELF}> on a scale of 1 to 10, how dumb is <@${TIM}>?`, { ts: "1790320000.000400" })); return /^🧠 \*Crab Boilers: \d+\/10 on the dumb scale\*/.test(replies()[0]?.body.text || ""); });
    setState(BASE, { aiText: "Hockenson's run about 85% of snaps since Week 10 - yes, he's the TE1." });
    await t("football question ('is Hockenson TE1 down the stretch?') → answered, with web search offered to the model", async () => {
      await post(msg(TIM, `<@${SELF}> - is hockenson TE1 down the stretch?`, { ts: "1790320000.000500" }));
      const req = calls().find((c) => c.method === "anthropic.messages");
      return /TE1/.test(replies()[0]?.body.text || "") && req?.body?.tools?.[0]?.type === "web_search_20250305";
    });
    const LEG = { ts: "1790320000.000600", user: TIM, text: "Kyren Williams anytime TD" };
    const RM = { ts: "1790320000.000700", user: TIM, text: `<@${SELF}> remove my leg` };
    setState([RM, LEG, ...BASE]);
    await t("'@bot remove my leg' → leg off the board, confirmed", async () => {
      await post(msg(TIM, RM.text, { ts: RM.ts }));
      const upd = calls().find((c) => c.method === "chat.update");
      return /Done - \*Crab Boilers\* is off the board/.test(replies()[0]?.body.text || "") && (!upd || !/Crab Boilers\* — Kyren/.test(upd.body.text));
    });
  }

  // ── a leg that can't be played: Bills on a bye ──
  const BYE_NOW = { ...BYE_MSG, ts: "1790199000.000100" }; // the Maniacs, "Buffalo to cover against the Chargers"
  setState([BYE_NOW, ...BASE]);
  await t("bye week: the leg is ⚠️'d, explained in its thread (@ the poster), and kept off the board", async () => {
    await post(msg(BYE_NOW.user, BYE_NOW.text, { ts: BYE_NOW.ts }));
    const c = calls(), rep = replies().find((x) => /can't be played/.test(x.body.text)), upd = c.find((x) => x.method === "chat.update");
    return reacts("warning").some((x) => x.body.timestamp === BYE_NOW.ts) && rep && rep.body.thread_ts === BYE_NOW.ts && /The Bills and Chargers are on a bye in Week \d+/.test(rep.body.text) && rep.body.text.includes(`<@${BYE_NOW.user}>`) && (!upd || !/Buffalo/.test(upd.body.text)) && !reacts("white_check_mark").some((x) => x.body.timestamp === BYE_NOW.ts);
  });
  setState([{ ...BYE_NOW, reactions: [{ name: "warning", users: [SELF] }] }, ...BASE]);
  await t("bye week: already ⚠️'d → no second warning", async () => { await post(msg(LEE, "lol", {})); return !replies().some((x) => /can't be played/.test(x.body.text)) && !reacts("warning").length; });
  setState([{ ...BYE_NOW, text: "Vikings ML", edited: { ts: nowTs() }, reactions: [{ name: "warning", users: [SELF] }] }, ...BASE]);
  await t("bye week: the poster edits it into a real leg → ⚠️ removed, ✅ added, no new warning", async () => {
    await post({ type: "event_callback", authorizations: [{ user_id: SELF }], event: { type: "message", subtype: "message_changed", channel: CH, message: { ...BYE_NOW, text: "Vikings ML", user: BYE_NOW.user }, previous_message: { text: BYE_NOW.text } } });
    const c = calls();
    return c.some((x) => x.method === "reactions.remove" && x.body.name === "warning" && x.body.timestamp === BYE_NOW.ts) && reacts("white_check_mark").some((x) => x.body.timestamp === BYE_NOW.ts) && !replies().some((x) => /can't be played/.test(x.body.text));
  });
  setState(BASE);
  await t("bye week: '@bot Bills ML' → not logged, explained", async () => {
    await post(msg(LEE, `<@${SELF}> Bills ML`, { ts: "1790200000.000250" }));
    const rep = replies().find((x) => x.body.thread_ts === "1790200000.000250");
    return rep && /can't be played/.test(rep.body.text) && !/Got it/.test(rep.body.text);
  });

  // ── the lock: 15 min before the first game that has a leg ──
  const CYRES_BEARS = { ts: "1790290000.000300", user: CYRES, text: "Bears -3" }; // Thursday night's game; replaces Vikings ML
  const OVERDUE_START = 10 * 60e3; // Thursday's game starts in 10 min → the lock (kickoff - 15m) was 5 min ago
  const TRIGGER = { ts: nowTs(), user: TIM, text: "Jalen Coker over yards" };
  setState([TRIGGER, CYRES_BEARS, ...BASE], { kickoffIn: OVERDUE_START });
  await t("late cron: lock time passed → this event locks the board (SLIP) + lock notice with DraftKings odds and the combined price", async () => {
    await post(msg(TIM, TRIGGER.text, { ts: TRIGGER.ts }));
    const c = calls(), upd = c.find((x) => x.method === "chat.update"), notice = replies().find((x) => /Week 3 legs are locked/.test(x.body.text));
    return upd && /WEEK 3 SLIP — 4\/12 legs/.test(upd.body.text) && /locked \*<!date\^/.test(upd.body.text) && notice && /\*Risky Business\* — Bears -3 \(-108\)/.test(notice.body.text) && /Est\. parlay at DraftKings: \*-108\* \(1 of 4 legs priced/.test(notice.body.text) && notice.body.text.includes(PLACER_MENTION);
  });
  await t("late cron: the trigger post itself arrived after the lock → 🔒 + the placer is asked whether the parlay is set (and it is not on the slip)", async () => {
    const rep = replies().find((x) => x.body.thread_ts === TRIGGER.ts);
    return reacts("lock").some((x) => x.body.timestamp === TRIGGER.ts) && rep && rep.body.text.includes(PLACER_MENTION) && /have you already set the parlay/.test(rep.body.text) && /\*not\* on the slip/.test(rep.body.text) && !/Crab Boilers\* — Jalen/.test(calls().find((x) => x.method === "chat.update")?.body.text || "");
  });


  // ── a week the old fixed-6PM rule locked early (Week 7): the legs say the real cutoff is days away ──
  const EARLY_LATE = { ts: "1792105856.061539", user: LEE, text: "Gimme Bijan TD", reply_count: 1, reactions: [{ name: "lock", users: [SELF] }] };
  const TOO_LATE = { ts: "1792105857.000100", thread_ts: EARLY_LATE.ts, bot_id: "B0C3MK8FJSZ", text: ":lock: Too late - Week 3 is locked and the slip is final." };
  const NOTICE = LOCKED.find((m) => m.bot_id && /legs are locked/.test(m.text));
  setState([EARLY_LATE, ...LOCKED], { replies: [TOO_LATE] }); // default: the first game is 26h away
  await t("early lock: the board goes back to a live BOARD, the notice is withdrawn, the late post is ✅'d and its 🔒 + 'too late' reply removed, and it is announced", async () => {
    await post(msg(BRYAN, "lol", {}));
    const c = calls(), upd = c.filter((x) => x.method === "chat.update");
    const board = upd.find((x) => /WEEK 3 BOARD/.test(x.body.text)), note = upd.find((x) => x.body.ts === NOTICE.ts), ann = replies().find((x) => /open again/.test(x.body.text));
    return board && /locks \*<!date\^/.test(board.body.text) && /Bijan TD/.test(board.body.text) && note && !/legs are locked/i.test(note.body.text)
      && c.some((x) => x.method === "reactions.remove" && x.body.name === "lock" && x.body.timestamp === EARLY_LATE.ts)
      && c.some((x) => x.method === "chat.delete" && x.body.ts === TOO_LATE.ts)
      && ann && ann.body.text.includes(`<@${LEE}>`) && !replies().some((x) => /legs are locked|Too late|have you already set/.test(x.body.text))
      && reacts("white_check_mark").some((x) => x.body.timestamp === EARLY_LATE.ts);
  });
  setState([EARLY_LATE, ...LOCKED], { replies: [TOO_LATE] });
  await t("early lock: a late post is no longer answered with 'too late' - it is simply logged on the reopened board", async () => {
    await post(msg(LEE, EARLY_LATE.text, { ts: EARLY_LATE.ts }));
    return !replies().some((x) => x.body.thread_ts === EARLY_LATE.ts && /Too late|have you already set|can't make the slip/.test(x.body.text));
  });

  // ── after the lock ──
  const LATE = { ts: "1792105856.061539", user: LEE, text: "Gimme Bijan TD" };
  setState([LATE, ...LOCKED], { kickoffIn: 5 * 60e3 }); // lock was 10 min ago: the cutoff has really passed
  await t("locked, before the first game: a late leg → 🔒 + 'placer, have you already set the parlay?' (placer @'d), board untouched", async () => {
    await post(msg(LEE, LATE.text, { ts: LATE.ts }));
    const c = calls(), rep = replies().find((x) => x.body.thread_ts === LATE.ts);
    return reacts("lock").some((x) => x.body.timestamp === LATE.ts) && rep && rep.body.text.includes(PLACER_MENTION) && rep.body.text.includes(`<@${LEE}>`) && /have you already set the parlay\?/.test(rep.body.text) && /Bijan TD/.test(rep.body.text) && !c.some((x) => x.method === "chat.update" || (x.method === "reactions.add" && x.body.name === "white_check_mark"));
  });
  setState([LATE, ...LOCKED], { kickoffIn: -5 * 864e5 });
  await t("locked, games already underway: no ping - just 'can't make the slip'", async () => {
    await post(msg(LEE, LATE.text, { ts: LATE.ts }));
    const rep = replies().find((x) => x.body.thread_ts === LATE.ts);
    return rep && /can't make the slip/.test(rep.body.text) && !/have you already set/.test(rep.body.text) && !rep.body.text.includes(PLACER_MENTION);
  });
  setState(LOCKED, { kickoffIn: -5 * 864e5 }); // every game has started: the lock stands
  await t("locked: a top-level result ('Josh Allen TD hit') → silence", async () => { await post(msg(BRYAN, "Josh Allen TD hit")); return calls().every((x) => !/^chat\.|^reactions\./.test(x.method)); });
  await t("locked: a thread reply under the lock notice → silence", async () => { await post(msg(BRYAN, "Bijan TD", { thread_ts: LOCKED[0].ts })); return calls().every((x) => !/^chat\.|^reactions\./.test(x.method)); });
  await t("locked: '@bot status' → 🔒 locked, placer picks", async () => {
    await post(msg(LEE, `<@${SELF}> status`, { ts: "1792106000.000400" }));
    const rep = replies()[0];
    return rep && /🔒 locked/.test(rep.body.text) && /Placer picks for:/.test(rep.body.text);
  });
  await t("locked: '@bot Bijan TD' → not logged", async () => {
    await post(msg(LEE, `<@${SELF}> Bijan TD`, { ts: "1792106000.000500" }));
    const rep = replies()[0];
    return rep && /locked/.test(rep.body.text) && !/Got it/.test(rep.body.text);
  });
  await t("locked: already locked → no second lock notice", async () => { await post(msg(BRYAN, "lol")); return !replies().some((x) => /legs are locked/.test(x.body.text)) && !calls().some((x) => x.method === "chat.update"); });
} finally {
  await stop();
}
if (fail) console.log(serverLog.split("\n").filter((l) => /parlay events/.test(l)).slice(-14).join("\n"));
console.log(`webhook e2e: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
