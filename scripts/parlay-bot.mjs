/*
  Parlay Builder bot for #weeklyparlaybuilder.

  Each team submits one leg per week, either:
    - by REPLYING in the opener's thread with just the leg ("Vikings ML") -
      the team is inferred from the Slack user (static/data/parlay-managers.json)
    - by posting a 🎯-prefixed message in the channel (same inference)
    - or the explicit form:   🎯 LEG | <Team Name> | <leg text>
      (works from anyone, e.g. the commish entering a leg on someone's behalf)
  Latest submission per team wins.

  Modes (first CLI arg):
    tick     every 15 min from cron, all week. Works out what's due and posts it:
             the Tuesday opener (10am ET+), the nag (24h before the
             deadline), the slip (at the deadline). Each posts at most once
             per week - it checks the channel first - so a delayed or
             doubled cron is harmless.
    open | nag | compile   force one step by hand (used with --force).

  THE DEADLINE FOLLOWS THE REAL SCHEDULE: 15 minutes before the kickoff of
  the earliest game that has a leg in it (ESPN's scoreboard, which also
  supplies the DraftKings lines and the bye list). Thursday night's game if
  anyone has a leg in it; otherwise the next game up. It moves as legs are
  added. Without a slate it falls back to Sleeper's earliest kickoff, then
  Thursday 8:15pm ET. Everything is computed in Eastern time, so DST never
  shifts it. Legs for a team on a bye, or a game inside its last 15
  minutes, get a ⚠️ and don't count.

  SEASON: runs only in the NFL regular season and stops at the league's
  playoff_week_start (posting one sign-off), so playoff weeks are quiet.

  Needs: SLACK_BOT_TOKEN (xoxb-, scopes: chat:write, channels:history,
  channels:read) with the bot invited to the channel.
*/

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { boardUnchanged, cleanLeg, isPlainPick, looksLikeLeg, parlayResultFromText, legThreadKind, isBoard, isOpener, isStaleLock, nflWeekStartMs, straysAfterLock, lockNoticeOf, parseBoardHeader, reactionPlan, renderBoard as renderBoardCore, renderInvalidLeg, renderLockNotice, seasonRecord as seasonRecordCore, weekFlags } from "../src/lib/server/parlayCore.js";
import { reopenWeek } from "../src/lib/server/parlayReopen.js";
import { LOCK_LEAD_MS, analyzeLeg, evaluateWeek, fetchSlate, lockTime, parseSlate, playerNameOf, priceLegs, resolvePlayerTeam } from "../src/lib/server/parlaySlate.js";
import { pricePropLegs, pricesFromBoard } from "../src/lib/server/parlayProps.js";
import { renderRoast } from "../src/lib/server/parlayRoast.js";
import { buildLedger, rankTeams, renderWeekLedger } from "../src/lib/server/parlayLedger.js";
import { fetchBox, findPlayer, isDstTdLeg, gradeSlip, isResultsPost, isVerdictPost, breakersFromResults, parseBox, parseSlipNotice, renderResults, renderVerdict, sameText } from "../src/lib/server/parlayGrade.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const MODE = process.argv[2];
const TOKEN = process.env.SLACK_BOT_TOKEN;
const CHANNEL_NAME = process.env.PARLAY_CHANNEL || "weeklyparlaybuilder";

if (!["tick", "open", "nag", "compile"].includes(MODE)) {
  console.error("usage: node scripts/parlay-bot.mjs tick|open|nag|compile [--force] [--dry]");
  process.exit(1);
}
const DRY = process.argv.includes("--dry"); // print messages instead of posting
if (DRY) console.log(`DRY RUN - Slack is stubbed; legs come from ${process.env.PARLAY_TEST_FIXTURE ? "the test fixture" : "built-in sample data"}, NOT your channel.`);
if (!TOKEN && !DRY) {
  console.log("SLACK_BOT_TOKEN not set - add it as a repo Actions secret to enable the Parlay Builder bot.");
  process.exit(0);
}

// ── time helpers (everything in Eastern) ──────────────────────────────
const NOW = Number(process.env.PARLAY_TEST_NOW) || Date.now(); // test-only clock override
const etNow = new Date(new Date(NOW).toLocaleString("en-US", { timeZone: "America/New_York" }));
const etOffsetMs = NOW - Date.UTC(etNow.getFullYear(), etNow.getMonth(), etNow.getDate(), etNow.getHours(), etNow.getMinutes(), etNow.getSeconds());
const epochFromET = (y, m, d, h, min = 0) => Date.UTC(y, m, d, h, min) + etOffsetMs; // ET wall time → epoch ms
const etLabel = (ms) => new Date(ms).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "long", hour: "numeric", minute: "2-digit" }).replace(":00", "") + " ET";

// ── league context ────────────────────────────────────────────────────────
const leagueInfo = readFileSync(join(root, "src/lib/utils/leagueInfo.js"), "utf8");
let userTeam = {}, seedResults = {};
try { const cfg = JSON.parse(readFileSync(join(root, "static/data/parlay-managers.json"), "utf8")); userTeam = cfg.users || {}; seedResults = cfg.seedResults || {}; } catch { /* map optional */ }
const LEAGUE_ID_FROM_CONFIG = leagueInfo.match(/leagueID\s*=\s*["']([0-9]+)["']/)[1];
const get = async (url) => { const r = await fetch(url); if (!r.ok) throw new Error(`${r.status} ${url}`); return r.json(); };

const state = await get("https://api.sleeper.app/v1/state/nfl");
const nflWeek = Number(process.env.PARLAY_TEST_WEEK) || Number(state.week) || 1; // week being bet on (env override = test only)
const lastWeek = state.season_type === "regular" ? nflWeek - 1 : 0;

// ── follow the league chain into the new season if leagueInfo.js is stale ──
let leagueID = LEAGUE_ID_FROM_CONFIG;
let leagueMeta = await get(`https://api.sleeper.app/v1/league/${leagueID}`);
if (String(leagueMeta.season) !== String(state.season) && state.season_type === "regular") {
  const anyOwner = (await get(`https://api.sleeper.app/v1/league/${leagueID}/rosters`))[0]?.owner_id;
  const candidates = anyOwner ? await get(`https://api.sleeper.app/v1/user/${anyOwner}/leagues/nfl/${state.season}`).catch(() => []) : [];
  const next = candidates.find((l) => String(l.previous_league_id) === String(leagueID));
  if (next) {
    console.log(`leagueInfo.js still points at the ${leagueMeta.season} league - following the chain to ${next.league_id} (${state.season}). Update src/lib/utils/leagueInfo.js when you can.`);
    leagueID = next.league_id; leagueMeta = next;
  } else {
    console.log(`leagueInfo.js points at the ${leagueMeta.season} league and no ${state.season} successor was found - update leagueID in src/lib/utils/leagueInfo.js.`);
    process.exit(0);
  }
}
const rosters = await get(`https://api.sleeper.app/v1/league/${leagueID}/rosters`);
const users = await get(`https://api.sleeper.app/v1/league/${leagueID}/users`);
const teamName = (rid) => {
  const r = rosters.find((x) => x.roster_id === rid);
  const u = users.find((x) => x.user_id === r?.owner_id);
  return (u?.metadata?.team_name || u?.display_name || `Roster ${rid}`).trim();
};
const allTeams = rosters.map((r) => teamName(r.roster_id));

// ── season gating: regular season only, stop at the playoffs ──────────
const playoffStart = Number(leagueMeta.settings?.playoff_week_start) || 15;
if (state.season_type !== "regular") { console.log(`NFL ${state.season_type} - the Parlay Builder only runs in the regular season.`); process.exit(0); }
const seasonOver = nflWeek >= playoffStart;

// ── the week's real deadline: 15 min before the first game that has a leg ──
// ESPN's scoreboard: kickoffs, byes and DraftKings game lines. Optional - if
// it can't be had, the bot still runs (no validation, no odds, simpler deadline).
const slate = process.env.PARLAY_TEST_SLATE ? parseSlate(JSON.parse(readFileSync(process.env.PARLAY_TEST_SLATE, "utf8"))) : DRY ? null : await fetchSlate(nflWeek); // dry runs stay offline unless a test slate is supplied
// the NFL week's window starts Monday 00:00 ET - but Monday itself is still last
// week (MNF), so it's anchored on the week's first kickoff, not the calendar
const mondayEpochMs = nflWeekStartMs(NOW, slate?.firstKickoffMs);
const monday = new Date(new Date(mondayEpochMs).toLocaleString("en-US", { timeZone: "America/New_York" })); // that Monday, ET wall time
const thursdayKick = epochFromET(monday.getFullYear(), monday.getMonth(), monday.getDate() + 3, 20, 15); // the usual TNF kickoff, last-resort fallback
// Sleeper's own GraphQL scores feed (start_time = epoch ms) is the kickoff fallback when ESPN is down
let earliestKick = slate?.firstKickoffMs || null;
if (!earliestKick) {
  try {
    const r = await fetch("https://sleeper.com/graphql", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: `query { scores(sport: "nfl", season_type: "regular", season: "${state.season}", week: ${nflWeek}) { start_time status } }` }),
    });
    const d = await r.json();
    const times = (d.data?.scores || []).map((g) => Number(g.start_time)).filter((x) => x > NOW - 6 * 3600e3);
    if (times.length) earliestKick = Math.min(...times);
  } catch { /* standard Thursday fallback applies */ }
}
if (process.env.PARLAY_TEST_KICKOFF) earliestKick = Date.parse(process.env.PARLAY_TEST_KICKOFF); // test only
let deadline = slate ? lockTime([], slate, NOW) : (earliestKick || thursdayKick) - LOCK_LEAD_MS; // refined below once legs are known
let nagAt = deadline - 24 * 3600e3;
let deadlineLabel = etLabel(deadline);
const setDeadline = (ms) => { if (ms && ms !== deadline) { deadline = ms; nagAt = ms - 24 * 3600e3; deadlineLabel = etLabel(ms); } };

// last week's lowest STARTER score = this week's placer
let placer = null;
if (lastWeek >= 1) {
  const m = await get(`https://api.sleeper.app/v1/league/${leagueID}/matchups/${lastWeek}`);
  let low = Infinity, lowRid = null;
  for (const e of m) {
    const pts = (e.starters_points || []).reduce((t, v) => t + (v || 0), 0);
    if (pts > 0 && pts < low) { low = pts; lowRid = e.roster_id; }
  }
  if (lowRid != null) placer = { name: teamName(lowRid), pts: Math.round(low * 100) / 100 };
}

// ── slack helpers ─────────────────────────────────────────────────────────
const DRY_HISTORY = [
  { ts: "3", text: "🎯 LEG | Immigrants | Bijan anytime TD" },
  { ts: "2", text: "🎯 Bills -3.5", user: "US0P6RDSR" },
  { ts: "2.5", text: "Derrick Henry anytime td", user: "US7R5B3C3" },
  { ts: "2.6", text: "Bryan I don't even have time to do my real work lol, you're good", user: "US0P6RDSR" },
  { ts: "1", text: "🎰 *Week 3 Parlay Builder is OPEN* ...", bot_id: "B1", reply_count: 2 },
];
const DRY_REPLIES = [
  { ts: "1", text: "🎰 *Week 3 Parlay Builder is OPEN* ...", bot_id: "B1" },
  { ts: "1.1", text: "Vikings ML", user: "U02SQMEQ4R1" },
  { ts: "1.2", text: "I'll take Davante Adams anytime TD", user: "UTB8NMCLQ" },
  { ts: "1.3", text: "Garrett Wilson Anytime TD - free money", user: "URQFMR589" },
];
const slack = async (method, payload) => {
  if (DRY) { console.log(`\n[dry] ${method}${payload.thread_ts ? ` (thread${payload.reply_broadcast ? " + channel" : ""})` : ""} →\n${payload.text || JSON.stringify(payload)}`); return { ts: "0" }; }
  const r = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(payload),
  });
  const d = await r.json();
  if (!d.ok) throw new Error(`${method}: ${d.error}`);
  return d;
};
const slackGet = async (method, params) => {
  if (DRY) {
    if (method === "conversations.list") return { channels: [{ id: "DRY", name: CHANNEL_NAME }] };
    if (method === "bookmarks.list") return { bookmarks: [] };
    if (method === "chat.getPermalink") return { permalink: "https://slack.example/dry" };
    const fx = process.env.PARLAY_TEST_FIXTURE ? JSON.parse(readFileSync(process.env.PARLAY_TEST_FIXTURE, "utf8")) : null; // test-only
    if (method === "conversations.history") return { messages: (fx?.messages || DRY_HISTORY).filter((m) => !params.oldest || Number(m.ts) >= Number(params.oldest)), has_more: false, response_metadata: {} }; // honours `oldest` like Slack does
    if (method === "conversations.replies") return { messages: Array.isArray(fx?.replies) ? fx.replies : (fx?.replies?.[params.ts] || (fx ? [] : DRY_REPLIES)), has_more: false, response_metadata: {} };
  }
  const qs = new URLSearchParams(params).toString();
  const r = await fetch(`https://slack.com/api/${method}?${qs}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const d = await r.json();
  if (!d.ok) throw new Error(`${method}: ${d.error}`);
  return d;
};

// plain-English failure reasons instead of stack traces
const explain = (err) => {
  const m = String(err?.message || err);
  if (/missing_scope/.test(m)) return `${m}\n→ Add the missing scope under OAuth & Permissions in the Slack app, click "Reinstall to Workspace", then paste the NEW token into the SLACK_BOT_TOKEN secret.`;
  if (/invalid_auth|not_authed|token_revoked/.test(m)) return `${m}\n→ The SLACK_BOT_TOKEN secret isn't a valid bot token (should start with xoxb-). Re-copy it from OAuth & Permissions.`;
  if (/not_in_channel|channel_not_found/.test(m)) return `${m}\n→ Run /invite @Parlay Builder inside #${CHANNEL_NAME}.`;
  return m;
};
process.on("unhandledRejection", (err) => { console.error(`Parlay bot failed: ${explain(err)}`); process.exit(1); });

// find the channel id: public channels first (needs channels:read), then
// private ones if the app has groups:read - a private channel needs the
// bot invited AND those scopes
const findChannel = async (types) => {
  for (let cursor = ""; ;) {
    const d = await slackGet("conversations.list", { types, limit: 200, exclude_archived: true, cursor });
    const hit = d.channels.find((c) => c.name === CHANNEL_NAME);
    if (hit) return hit.id;
    cursor = d.response_metadata?.next_cursor;
    if (!cursor) return null;
  }
};
let channelID = await findChannel("public_channel");
if (!channelID) {
  try { channelID = await findChannel("private_channel"); }
  catch (err) { console.error(`Couldn't list private channels (${err.message}). If #${CHANNEL_NAME} is private, add scopes groups:read + groups:history, reinstall the app, update the secret.`); }
}
if (!channelID) { console.error(`channel #${CHANNEL_NAME} not found. Check the exact channel name, and that the bot was invited (/invite @Parlay Builder).`); process.exit(1); }

// this week's channel (+ opener thread replies), read once per run and
// shared by every step below
let weekCache = null;
const loadWeek = async () => {
  if (weekCache) return weekCache;
  const oldest = String(Math.floor(mondayEpochMs / 1000));
  const messages = []; const openers = [];
  for (let cursor = ""; ;) {
    const d = await slackGet("conversations.history", { channel: channelID, oldest, limit: 200, cursor });
    for (const msg of d.messages || []) { messages.push(msg); const kind = legThreadKind(msg, selfUserId); if (kind) openers.push([msg.ts, kind]); } // legs replied under the opener, the pinned board, or a thread started by talking to the bot
    cursor = d.response_metadata?.next_cursor;
    if (!cursor || !d.has_more) break;
  }
  const replies = [];
  for (const [ts, kind] of openers) {
    for (let cursor = ""; ;) {
      const d = await slackGet("conversations.replies", { channel: channelID, ts, limit: 200, cursor });
      for (const msg of d.messages || []) if (msg.ts !== ts) replies.push({ ...msg, legThreadKind: kind });
      cursor = d.response_metadata?.next_cursor;
      if (!cursor || !d.has_more) break;
    }
  }
  return (weekCache = { messages, replies });
};

// legs this week (shared parser in src/lib/server/parlayCore.js - the
// instant events endpoint uses the same). ✅ marks the leg that counts:
// added where missing, removed from legs a newer post replaced.
const selfUserId = DRY ? null : (await slack("auth.test", {}).catch(() => null))?.user_id || null;
const playerCache = new Map();
if (process.env.PARLAY_TEST_PLAYERS) for (const [k, v] of Object.entries(JSON.parse(readFileSync(process.env.PARLAY_TEST_PLAYERS, "utf8")))) playerCache.set(k, v); // test only: name → team, no ESPN lookups
let evalCache = null;
const teamOfUserFn = (uid) => (userTeam[uid] != null ? teamName(Number(userTeam[uid])) : null);
// legs + rejected + the lock time, worked out once per run
const evalLegs = async () => {
  if (evalCache) return evalCache;
  const { messages, replies } = await loadWeek();
  evalCache = await evaluateWeek({ messages, replies, allTeams, teamOfUser: teamOfUserFn, slate, nowMs: NOW, cache: playerCache });
  // why a manager's post didn't make the board (shows in the run log - the usual question is "why isn't my leg on there?")
  for (const m of [...messages, ...replies]) {
    const team = !m.bot_id && teamOfUserFn(m.user);
    if (!team || evalCache.legs[team]?.ts === m.ts || evalCache.rejected.some((r) => r.ts === m.ts)) continue;
    const leg = cleanLeg(m.text);
    if (looksLikeLeg(leg) || isPlainPick(leg) || /\b(ML|TD|over|under)\b/i.test(m.text || "")) console.log(`not counted: ${team} ${m.ts}${m.thread_ts && m.thread_ts !== m.ts ? ` (thread ${m.thread_ts})` : ""} ${m.subtype ? `[${m.subtype}] ` : ""}"${String(m.text).slice(0, 80)}" → "${leg}" leg=${looksLikeLeg(leg)} plain=${isPlainPick(leg)}`);
  }
  return evalCache;
};
// player-prop prices (The Odds API, free tier). Priced once when a leg lands and carried in the
// board's text after that; "(no line)" props are re-asked at the lock and in one tick a day (~10am ET).
const ODDS_API_KEY = DRY ? (process.env.PARLAY_TEST_ODDS_KEY || "") : (process.env.ODDS_API_KEY || "");
const dailyRetry = etNow.getHours() === 10 && etNow.getMinutes() < 15;
let legsCache = {};
const readLegs = async ({ retryProps = dailyRetry } = {}) => {
  if (legsCache[retryProps]) return legsCache[retryProps];
  const { messages, replies } = await loadWeek();
  const ev = await evalLegs();
  // prices remembered from every board, slip and lock notice this week (oldest first, so the newest wins):
  // game lines vanish from ESPN at kickoff, and a re-render after that mustn't turn "+124" into "n/a"
  const prior = {};
  for (const m of [...messages].filter((x) => x.bot_id && (isBoard(x.text) || /legs are locked/.test(x.text || ""))).sort((a, b) => Number(a.ts) - Number(b.ts))) {
    for (const [t, p] of Object.entries(pricesFromBoard(m.text))) if (p.tag !== "n/a" || !prior[t] || prior[t].leg !== p.leg) prior[t] = p;
  }
  const legs = await pricePropLegs(priceLegs(ev.legs, slate, ev.playerTeams), { // { team: { leg, ts, msg, odds } } - odds only when we have a slate
    slate, playerTeams: ev.playerTeams, prior, apiKey: ODDS_API_KEY, retry: retryProps, nowMs: NOW,
    fetchFn: DRY && process.env.PARLAY_TEST_ODDS_DIR ? testOddsFetch : fetch, log: (m) => console.log(m),
  });
  legsCache[retryProps] = legs;
  const plan = reactionPlan({ messages, replies, legs, selfUserId, rejected: ev.rejected });
  let reactHint = false;
  const react = async (method, ts, name = "white_check_mark") => {
    try { await slack(method, { channel: channelID, timestamp: ts, name }); }
    catch (err) { if (/missing_scope|not_allowed/.test(String(err.message))) reactHint = true; }
  };
  for (const ts of plan.add) await react("reactions.add", ts);
  for (const ts of plan.remove) await react("reactions.remove", ts);
  for (const ts of plan.unwarn) await react("reactions.remove", ts, "warning");
  for (const r of plan.warn) { // can't be played (bye / game closed): ⚠️ and say why, once per message
    await react("reactions.add", r.ts, "warning");
    await slack("chat.postMessage", { channel: channelID, thread_ts: r.msg?.thread_ts || r.ts, text: renderInvalidLeg({ user: r.msg?.user, leg: r.leg, reason: r.reason }) }).catch(() => {});
  }
  if (reactHint) console.log("Can't ✅ legs: add the reactions:write scope to the Slack app and reinstall it.");
  return legs;
};
// test only: The Odds API from files (events.json, event-<id>.json)
const testOddsFetch = async (url) => {
  const dir = process.env.PARLAY_TEST_ODDS_DIR, id = url.match(/events\/([^/?]+)\/odds/)?.[1];
  console.log(`odds api GET ${url.replace(/apiKey=[^&]+/, "apiKey=***")}`);
  const body = JSON.parse(readFileSync(join(dir, id ? `event-${id}.json` : "events.json"), "utf8"));
  return { ok: true, headers: { get: (h) => (h === "x-requests-remaining" ? "480" : null) }, json: async () => body };
};

// ── season parlay record: "Week N legs are locked" notices + the hit/miss
// verdict managers reply with (thread or a short post before the next opener)
const readSeasonRecord = async () => {
  const oldest = String(Math.floor(Date.UTC(Number(state.season), 8, 1) / 1000)); // Sep 1
  const messages = [];
  for (let cursor = ""; ;) {
    const d = await slackGet("conversations.history", { channel: channelID, oldest, limit: 200, cursor });
    messages.push(...(d.messages || []));
    cursor = d.response_metadata?.next_cursor;
    if (!cursor || !d.has_more) break;
  }
  const repliesByTs = {};
  for (const m of messages) {
    if (m.bot_id && /Week \d+ legs are locked/i.test(m.text || "") && m.reply_count) {
      const d = await slackGet("conversations.replies", { channel: channelID, ts: m.ts, limit: 200 }).catch(() => ({ messages: [] }));
      repliesByTs[m.ts] = (d.messages || []).filter((r) => r.ts !== m.ts);
    }
  }
  const teamOfUser = (uid) => (userTeam[uid] != null ? teamName(Number(userTeam[uid])) : null);
  return seasonRecordCore({ messages, teamOfUser, repliesByTs, seed: seedResults[String(state.season)] || {} });
};
const recordLine = (rec) => {
  if (!rec.byWeek.length) return "";
  const last = rec.byWeek[rec.byWeek.length - 1];
  const lastNote = last.result ? ` · last week ${last.result === "hit" ? "HIT 🎉" : "missed"}` : ` · last week's result not reported yet - reply hit/miss under the lock notice`;
  return `Season parlay record: *${rec.wins}-${rec.losses}*${lastNote}.`;
};

// ── what has the bot already posted this week? (dedupe for tick) ──────
const postedThisWeek = async () => weekFlags((await loadWeek()).messages, deadline);

// ── the live board: a pinned message the bot edits as legs land ──────────
const renderBoard = (legs, locked) => renderBoardCore({
  legs, allTeams, week: nflWeek, placerName: placer?.name || null, deadlineLabel, deadlineEpochMs: deadline,
  kickoffLabel: etLabel(deadline + LOCK_LEAD_MS), locked, unplaced: evalCache?.unplaced || [],
});
let boardTs = null;
let boardText = null;
const adoptBoard = async (flags) => {
  boardTs = flags.board?.ts || null;
  boardText = flags.board?.text || null;
  // one pinned board per week: unpin leftovers (early manual runs, reposts)
  for (const ts of flags.staleBoards) await slack("pins.remove", { channel: channelID, timestamp: ts }).catch(() => {});
};
// a bookmark at the top of the channel (desktop + mobile) that always points
// at the current board / slip. Needs bookmarks:read + bookmarks:write; if
// the app lacks them we just log once and carry on.
let bookmarkHint = false;
const syncBookmark = async (title) => {
  if (!boardTs) return;
  try {
    const link = (await slackGet("chat.getPermalink", { channel: channelID, message_ts: boardTs })).permalink;
    const mine = ((await slackGet("bookmarks.list", { channel_id: channelID })).bookmarks || []).find((b) => /^(?:📋|🔒|:clipboard:|:lock:)/.test(b.title || ""));
    if (mine) await slack("bookmarks.edit", { channel_id: channelID, bookmark_id: mine.id, title, link });
    else await slack("bookmarks.add", { channel_id: channelID, type: "link", title, link, emoji: ":slot_machine:" });
  } catch (err) {
    if (/missing_scope|not_allowed/.test(String(err.message)) && !bookmarkHint) { bookmarkHint = true; console.log("Can't manage the channel bookmark: add bookmarks:read + bookmarks:write to the Slack app and reinstall it."); }
  }
};
const updateBoard = async (legs, locked = false) => {
  const text = renderBoard(legs, locked);
  if (boardTs && boardText && boardUnchanged(boardText, text)) return false; // nothing new
  if (boardTs) {
    await slack("chat.update", { channel: channelID, ts: boardTs, text });
    boardText = text;
  } else {
    const res = await slack("chat.postMessage", { channel: channelID, text });
    boardTs = res.ts;
    await slack("pins.add", { channel: channelID, timestamp: boardTs }).catch(() => {});
  }
  await syncBookmark(locked ? `🔒 Week ${nflWeek} slip` : `📋 Week ${nflWeek} board`);
  return true;
};

const postOpener = async () => {
  const hook = placer
    ? `On the hook this week: *${placer.name}* (league-low ${placer.pts} last week). They place the bet.`
    : `First week - agree on who places it, or nominate last season's Toilet Bowl champ for old times' sake.`;
  const rec = recordLine(await readSeasonRecord().catch(() => ({ wins: 0, losses: 0, byWeek: [] })));
  await slack("chat.postMessage", {
    channel: channelID,
    text: `🎰 *Week ${nflWeek} Parlay Builder is OPEN*\n${hook}${rec ? `\n${rec}` : ""}\n*Post your leg here* - just the bet, e.g. "Vikings ML" - we know whose team you are, and you'll get a ✅ when it's logged. (Entering one for someone else? Post \`🎯 LEG | Their Team | the leg\`.)\n*Legs lock ${deadlineLabel}* - 15 minutes before the first game that has a leg in it (Thursday night's game if anyone takes it, otherwise the next game up), so the lock can move. Miss it and the placer picks your leg for you - no appeals. Legs for teams on a bye get a ⚠️.`,
  });
  await updateBoard(await readLegs(), false);
  console.log(`opened week ${nflWeek}; deadline ${deadlineLabel}; board pinned`);
};
const postNag = async () => {
  const legs = await readLegs();
  const missing = allTeams.filter((t) => !legs[t]);
  if (!missing.length) {
    await slack("chat.postMessage", { channel: channelID, text: `✅ All ${allTeams.length} legs are in for week ${nflWeek}. Slip drops ${deadlineLabel}.` });
  } else {
    // @mention every manager of a missing team (co-owners too): notifies
    // them even if they've muted the channel, and the tap lands them right
    // where they post the leg
    const usersByTeam = {};
    for (const [uid, rid] of Object.entries(userTeam)) (usersByTeam[teamName(Number(rid))] ||= []).push(uid);
    const lines = missing.map((t) => `• *${t}* ${(usersByTeam[t] || []).map((u) => `<@${u}>`).join(" ")}${placer && placer.name === t ? " _(you're placing it - get yours in too)_" : ""}`.trimEnd());
    await slack("chat.postMessage", {
      channel: channelID,
      text: `⏰ *${Object.keys(legs).length}/${allTeams.length} legs in* - locks *${deadlineLabel}*. Still missing:\n${lines.join("\n")}\nJust post your bet here. After the deadline the placer chooses for you, and history says they will not be kind.`,
    });
  }
  await updateBoard(legs, false);
  console.log(`nagged; ${missing.length} team(s) missing`);
};
const postSlip = async () => {
  const legs = await readLegs({ retryProps: true }); // last chance to price props the books posted late
  const inCount = Object.keys(legs).length;
  const missing = allTeams.filter((t) => !legs[t]);
  await updateBoard(legs, true); // the pinned board becomes the final slip
  const usersByTeam = {};
  for (const [uid, rid] of Object.entries(userTeam)) (usersByTeam[teamName(Number(rid))] ||= []).push(uid);
  await slack("chat.postMessage", {
    channel: channelID,
    text: renderLockNotice({ legs, allTeams, week: nflWeek, placerName: placer?.name || null, placerMentions: placer ? usersByTeam[placer.name] || [] : [], kickoffLabel: etLabel(deadline + LOCK_LEAD_MS) }),
  });
  console.log(`locked ${inCount}/${allTeams.length} legs for week ${nflWeek}`);
};
const postSignoff = async () => {
  await slack("chat.postMessage", { channel: channelID, text: `🏁 That's a wrap on the ${state.season} Parlay Builder - ${playoffStart - 1} weeks of legs, one slip a week, and at least one bet that hit. Back next September. Good luck in the playoffs (and the Toilet Bowl).` });
  console.log("season sign-off posted");
};

// a week the old fixed-6PM rule locked before the legs' real cutoff: withdraw
// the notice, clear the 🔒 marks, announce it. The board itself is restored by
// the normal tick below (the lock is no longer in the channel by then).
const reopenIfStale = async () => {
  const { messages } = await loadWeek();
  const f = weekFlags(messages, deadline), ev = await evalLegs();
  const notice = lockNoticeOf(messages);
  if (!isStaleLock({ notice, header: f.board ? parseBoardHeader(f.board.text) : null, lockMs: ev.lockMs, nowMs: NOW })) return false;
  const legs = await readLegs();
  console.log(await reopenWeek({ slack, slackGet, channel: channelID, week: nflWeek, notice, messages, legs, lockLabel: etLabel(ev.lockMs), boardTs: f.board?.ts || null }));
  weekCache = null; evalCache = null; legsCache = {}; // re-read the channel: the notice no longer says "locked"
  return true;
};

// once a reopened week has locked for real, the withdrawn notice and the "open again" announcement
// (whose lock time went stale as legs moved it) are just clutter - the real lock notice says it all
const clearReopenLeftovers = async () => {
  const { messages } = await loadWeek();
  const notice = lockNoticeOf(messages);
  if (!notice) return false;
  const leftovers = messages.filter((m) => m.bot_id && Number(m.ts) < Number(notice.ts) && /lock notice withdrawn|is open again\.?\*/i.test(m.text || ""));
  for (const m of leftovers) await slack("chat.delete", { channel: channelID, ts: m.ts }).catch((e) => console.log(`couldn't delete ${m.ts}: ${e.message}`));
  if (leftovers.length) { console.log(`removed ${leftovers.length} reopen leftover(s) for week ${nflWeek}`); weekCache = null; evalCache = null; legsCache = {}; }
  return leftovers.length > 0;
};

// clean up opener/board/nag posts that went out for a week that was already
// locked (see straysAfterLock), and re-pin the week's slip
const clearStrays = async () => {
  const { messages } = await loadWeek();
  const strays = straysAfterLock(messages, nflWeek);
  if (!strays.length) return false;
  for (const ts of strays) await slack("chat.delete", { channel: channelID, ts }).catch((e) => console.log(`couldn't delete ${ts}: ${e.message}`));
  weekCache = null; evalCache = null; legsCache = {};
  const slip = (await loadWeek()).messages.find((m) => m.bot_id && /WEEK \d+ SLIP/.test(m.text || ""));
  if (slip) await slack("pins.add", { channel: channelID, timestamp: slip.ts }).catch(() => {}); // already_pinned is fine
  console.log(`removed ${strays.length} stray post(s) for locked week ${nflWeek}`);
  return true;
};

// ── grading: as games finish, grade each recent slip in its lock notice's thread ──
// One results reply per week, edited as legs settle; then a 🏁 HIT/MISS reply,
// also sent to the channel, which the season record counts. Works off the lock
// notice's own text, so it doesn't care which NFL week Sleeper is on now.
const espnFile = (name) => { const dir = process.env.PARLAY_TEST_ESPN_DIR; if (!dir) return null; try { return JSON.parse(readFileSync(join(dir, name), "utf8")); } catch { return null; } }; // test only
const weekSlate = async (week) => (DRY ? (espnFile(`scoreboard-w${week}.json`) ? parseSlate(espnFile(`scoreboard-w${week}.json`)) : null) : await fetchSlate(week));
const gradeSlips = async () => {
  // the whole season: slips nobody reported (Weeks 4-6, 2026) get graded too. A week stops costing
  // ESPN calls once its results post has nothing pending.
  const oldest = String(Math.floor(Date.UTC(Number(state.season), 8, 1) / 1000)); // Sep 1
  const recentMs = NOW - 10 * 864e5; // older weeks are graded quietly - no channel broadcast
  const msgs = [];
  for (let cursor = ""; ;) {
    const d = await slackGet("conversations.history", { channel: channelID, oldest, limit: 200, cursor });
    msgs.push(...(d.messages || []));
    cursor = d.response_metadata?.next_cursor;
    if (!cursor || !d.has_more) break;
  }
  const weeksSeen = []; // { week, notice, results } for the recap
  for (const notice of msgs.filter((m) => m.bot_id && /Week \d+ legs are locked/i.test(m.text || ""))) {
    const slip = parseSlipNotice(notice.text);
    if (!slip?.legs.length) continue;
    const thread = notice.reply_count || DRY ? ((await slackGet("conversations.replies", { channel: channelID, ts: notice.ts, limit: 200 }).catch(() => ({}))).messages || []).filter((r) => r.ts !== notice.ts) : [];
    const prevResults = thread.find((x) => x.bot_id && isResultsPost(x.text, slip.week));
    const seen = { week: slip.week, notice, results: prevResults?.text || null };
    weeksSeen.push(seen);
    const verdictPosted = thread.some((r) => r.bot_id && isVerdictPost(r.text, slip.week));
    // once called, the results post still fills in the legs that were pending at the call (Week 10 froze with 4 ⏳);
    // it stops when nothing is pending any more
    if (prevResults && !/(?:⏳|:hourglass_flowing_sand:)/.test(prevResults.text || "")) continue; // settled as far as the bot can take it
    const wk = await weekSlate(slip.week);
    if (!wk) { console.log(`grading week ${slip.week}: no ESPN scoreboard`); continue; }
    const playerTeams = {};
    for (const { leg } of slip.legs) {
      const n = playerNameOf(leg, wk)?.toLowerCase();
      if (!n) continue;
      if (!playerCache.has(n) && !DRY) { const abbr = await resolvePlayerTeam(n.replace(/\b\w/g, (c) => c.toUpperCase())); if (abbr) playerCache.set(n, abbr); }
      playerTeams[n] = playerCache.get(n) ?? null;
    }
    const boxes = {};
    for (const g of wk.games) {
      if (g.state === "pre") continue;
      // player props need the box score, and so do team D/ST TD legs
      if (!slip.legs.some(({ leg }) => { const n = playerNameOf(leg, wk); const teams = n ? [playerTeams[n.toLowerCase()]] : isDstTdLeg(leg) ? analyzeLeg(leg, wk).teams : []; return teams.some((a) => [g.home.abbr, g.away.abbr].includes(a)); })) continue;
      boxes[g.id] = DRY ? (espnFile(`summary-${g.id}.json`) ? parseBox(espnFile(`summary-${g.id}.json`)) : null) : await fetchBox(g.id);
    }
    const prev = prevResults;
    let r = gradeSlip(slip, wk, { boxes, playerTeams, breakers: breakersFromResults(prev?.text) }); // whoever was named as breaking it first stays named
    // "didn't play" may just mean we looked in the wrong game (James Cook was filed under LAC): search every box score before voiding
    const unseen = r.legs.filter((l) => l.unseen);
    if (unseen.length) {
      for (const g of wk.games) if (g.state !== "pre" && !(g.id in boxes)) boxes[g.id] = DRY ? (espnFile(`summary-${g.id}.json`) ? parseBox(espnFile(`summary-${g.id}.json`)) : null) : await fetchBox(g.id);
      let moved = false;
      for (const l of unseen) {
        for (const box of Object.values(boxes)) { const p = box && findPlayer(box, l.unseen); if (p) { playerTeams[l.unseen.toLowerCase()] = p.team; playerCache.set(l.unseen.toLowerCase(), p.team); moved = true; break; } }
      }
      if (moved) r = gradeSlip(slip, wk, { boxes, playerTeams, breakers: breakersFromResults(prev?.text) });
    }
    if (r.counts.pending === r.legs.length) { console.log(`grading week ${slip.week}: nothing has kicked off`); continue; }
    const text = renderResults(r);
    seen.results = text;
    if (!prev) await slack("chat.postMessage", { channel: channelID, thread_ts: notice.ts, text });
    else if (!sameText(prev.text, text)) await slack("chat.update", { channel: channelID, ts: prev.ts, text });
    const called = thread.some((x) => !x.bot_id && parlayResultFromText(x.text)); // a manager already said hit/miss
    if (r.verdict && !called && !verdictPosted) await slack("chat.postMessage", { channel: channelID, thread_ts: notice.ts, reply_broadcast: Number(notice.ts) * 1000 >= recentMs, text: renderVerdict(r) });
    console.log(`graded week ${slip.week}: ${r.counts.hit} hit, ${r.counts.miss} miss, ${r.counts.pending} pending, ${r.counts.manual} manual${r.verdict ? ` → ${r.verdict.toUpperCase()}` : ""}`);
  }
  await postRecaps(weeksSeen, msgs).catch((e) => console.log(`recap failed: ${e.message}`));
};

// once a week's games are all done (the Tuesday after the lock), one channel post: what hit, what didn't,
// and the season leg leaderboard. Hand grades in static/data/parlay-ledger.json fill in what the bot couldn't call.
const nextTuesday6am = (ms) => { const d = new Date(new Date(ms).toLocaleString("en-US", { timeZone: "America/New_York" })); const add = (2 - d.getDay() + 7) % 7 || 7; return epochFromET(d.getFullYear(), d.getMonth(), d.getDate() + add, 6); };
const postRecaps = async (weeksSeen, msgs) => {
  let hand = {};
  try { hand = JSON.parse(readFileSync(join(root, "static/data/parlay-ledger.json"), "utf8"))[String(state.season)] || {}; } catch { /* none */ }
  const ledger = buildLedger(weeksSeen.map((w) => w.results).filter(Boolean), hand);
  for (const w of weeksSeen) {
    const due = nextTuesday6am(Number(w.notice.ts) * 1000);
    if (NOW < due || NOW > due + 3 * 864e5) continue;                                     // the week isn't over, or it's old news
    if (!w.results || /(?:⏳|:hourglass_flowing_sand:)/.test(w.results)) continue;         // a game is still going
    if (msgs.some((m) => m.bot_id && new RegExp(`Week ${w.week} recap`).test(m.text || ""))) continue;
    const body = renderWeekLedger(ledger, w.week).split("\n").slice(1).join("\n");
    const legs = ledger.weeks[w.week] || [];
    const hits = legs.filter((l) => l.status === "hit").length, misses = legs.filter((l) => l.status === "miss").length;
    const top = rankTeams(ledger).filter((t) => t.hit + t.miss >= 3).slice(0, 3).map((t, i) => `${["🥇", "🥈", "🥉"][i]} ${t.team} ${t.hit}-${t.miss}`).join(" · ");
    const verdict = misses ? "parlay *MISS*" : legs.length && hits === legs.length ? "parlay *HIT* 🎉" : "parlay unsettled";
    const text = `📊 *Week ${w.week} recap* — ${hits} of ${legs.length} legs hit · ${verdict}\n${body}${top ? `\n_Season leg leaders: ${top}. Ask me "what's everyone's record?" for the full table._` : ""}`;
    await slack("chat.postMessage", { channel: channelID, text });
    console.log(`posted week ${w.week} recap`);
  }
};

// status answers from the last 6 hours that left off a leg which was already posted when the bot answered
// (the Nov 14 "Add Bengals ML" bug): rewritten in place with the legs as they stood at that moment, and flagged
const correctStatusAnswers = async () => {
  const oldest = String(Math.floor((NOW - 6 * 3600e3) / 1000));
  const top = (await slackGet("conversations.history", { channel: channelID, oldest, limit: 200 })).messages || [];
  const posts = [...top];
  for (const m of top.filter((x) => x.reply_count)) posts.push(...(((await slackGet("conversations.replies", { channel: channelID, ts: m.ts, limit: 200 }).catch(() => ({}))).messages || []).filter((r) => r.ts !== m.ts)));
  const answers = posts.filter((m) => m.bot_id && /^Week \d+: \*\d+\/\d+ legs in\*/.test(m.text || "") && !/Corrected/.test(m.text || ""));
  const acks = posts.filter((m) => m.bot_id && m.thread_ts && /^Got it - \*(.+?)\*: (.+?) (?:✅|:white_check_mark:)\s*$/.test(m.text || ""));
  if (!answers.length && !acks.length) return;
  const legs = await readLegs();
  // "Got it - *The Maniacs*: Add Bengals ML ✅" → say the leg exactly as the board has it
  for (const a of acks) {
    const [, team, said] = a.text.match(/^Got it - \*(.+?)\*: (.+?) (?:✅|:white_check_mark:)\s*$/);
    const v = legs[team];
    if (v && v.ts === a.thread_ts && v.leg !== said) { await slack("chat.update", { channel: channelID, ts: a.ts, text: `Got it - *${team}*: ${v.leg} ✅` }); console.log(`corrected ack ${a.ts}: "${said}" → "${v.leg}"`); }
  }
  for (const a of answers) {
    const then = Object.fromEntries(Object.entries(legs).filter(([, v]) => Number(v.ts) < Number(a.ts)));
    const listed = new Set([...String(a.text).matchAll(/^• \*(.+?)\* — /gm)].map((x) => x[1]));
    const missed = Object.keys(then).filter((t) => !listed.has(t));
    if (!missed.length) continue;
    const rows = allTeams.filter((t) => then[t]).map((t) => `• *${t}* — ${then[t].leg}`);
    const still = allTeams.filter((t) => !then[t]);
    const head = String(a.text).split("\n")[0].replace(/\*\d+\/(\d+) legs in\*/, `*${rows.length}/$1 legs in*`);
    const text = `${head}\n${rows.join("\n")}${still.length ? `\nStill needed: ${still.join(", ")}` : ""}\n_✏️ Corrected - the first version of this answer left off ${missed.map((t) => `${t}${/s$/i.test(t) ? "'" : "'s"}`).join(" & ")} leg (a bug, now fixed)._`;
    await slack("chat.update", { channel: channelID, ts: a.ts, text });
    console.log(`corrected status answer ${a.ts}: added ${missed.join(", ")}`);
  }
};

// a leg posted BEFORE the lock that the bot missed at the time (a parsing bug since fixed - e.g. Nov 15,
// "Chiefs ML for me. ill send pic…"): put it on the slip and in the lock notice, and say so. Only legs
// posted before the lock; the notice is what grading reads, so it has to be right.
const correctLockNotice = async () => {
  const { messages } = await loadWeek();
  const notice = lockNoticeOf(messages);
  if (!notice || !new RegExp(`Week ${nflWeek} legs are locked`).test(notice.text || "")) return false;
  const slip = parseSlipNotice(notice.text);
  if (!slip?.legs.length) return false; // an old-style notice without the leg list - nothing to correct against
  const legs = await readLegs({ retryProps: false });
  const onNotice = new Set(slip.legs.map((l) => l.team));
  const added = allTeams.filter((t) => legs[t] && !onNotice.has(t) && Number(legs[t].ts) < Number(notice.ts));
  const prevNote = String(notice.text).match(/\n_?(?:✏️|:pencil2:) _?(Updated: [^\n]+?)_?\s*$/)?.[1]; // Slack may store it as ":pencil2: _Updated…_"
  if (!added.length && !prevNote) return false;
  const usersByTeam = {};
  for (const [uid, rid] of Object.entries(userTeam)) (usersByTeam[teamName(Number(rid))] ||= []).push(uid);
  await adoptBoard(await postedThisWeek()); // update the pinned slip, don't post a second one
  const note = !added.length ? `\n_✏️ ${prevNote}_` : `\n_✏️ Updated: ${added.map((t) => `${t}'s ${legs[t].leg}`).join(" and ")} ${added.length > 1 ? "were" : "was"} posted before the lock but missed by a bug - ${added.length > 1 ? "they're" : "it's"} on the slip now._`;
  await updateBoard(legs, true);
  const text = renderLockNotice({ legs, allTeams, week: nflWeek, placerName: placer?.name || null, placerMentions: placer ? usersByTeam[placer.name] || [] : [], kickoffLabel: etLabel(deadline + LOCK_LEAD_MS) }) + note;
  if (sameText(notice.text.replace(/<@([A-Z0-9]+)\|[^>]*>/g, "<@$1>"), text)) return false; // an earlier correction already says this
  await slack("chat.update", { channel: channelID, ts: notice.ts, text });
  console.log(added.length ? `lock notice corrected: added ${added.join(", ")}` : "lock notice refreshed (prices)");
  return true;
};

// two slips for one week (Nov 15: a correction posted a fresh slip instead of updating the pinned one):
// keep the first, delete the extras the bot posted after the lock notice
const dedupeSlips = async () => {
  const { messages } = await loadWeek();
  const slips = messages.filter((m) => m.bot_id && new RegExp(`WEEK ${nflWeek} SLIP`).test(m.text || "")).sort((a, b) => Number(a.ts) - Number(b.ts));
  const notice = lockNoticeOf(messages);
  if (slips.length < 2 || !notice) return false;
  for (const dup of slips.slice(1).filter((m) => Number(m.ts) > Number(notice.ts))) { await slack("chat.delete", { channel: channelID, ts: dup.ts }).catch((e) => console.log(`couldn't delete duplicate slip ${dup.ts}: ${e.message}`)); console.log(`deleted duplicate slip ${dup.ts}`); }
  await slack("pins.add", { channel: channelID, timestamp: slips[0].ts }).catch(() => {});
  weekCache = null; evalCache = null; legsCache = {};
  return true;
};

// roast replies from the last 6 hours get re-scored if the numbers or the scoring changed since they were
// posted (e.g. the Oct 29 fix that judges owners only on their own seasons) - edited in place, no new post
const refreshRoasts = async () => {
  const oldest = String(Math.floor((NOW - 6 * 3600e3) / 1000));
  const top = (await slackGet("conversations.history", { channel: channelID, oldest, limit: 200 })).messages || [];
  const posts = [...top];
  for (const m of top.filter((x) => x.reply_count)) posts.push(...(((await slackGet("conversations.replies", { channel: channelID, ts: m.ts, limit: 200 }).catch(() => ({}))).messages || []).filter((r) => r.ts !== m.ts)));
  const roasts = posts.filter((m) => m.bot_id && /^(?:🧠|:brain:) \*(?:Dumbest|Smartest) owner in the league/.test(m.text || ""));
  if (!roasts.length) return;
  let knowledge, commentary;
  try { knowledge = JSON.parse(readFileSync(join(root, "static/data/knowledge.json"), "utf8")); commentary = JSON.parse(readFileSync(join(root, "static/data/commentary.json"), "utf8")); } catch { return; }
  for (const m of roasts) {
    const text = renderRoast(knowledge, commentary, /Smartest/.test(m.text) ? "best" : "worst");
    if (text && !sameText(m.text, text)) { await slack("chat.update", { channel: channelID, ts: m.ts, text }); console.log(`roast ${m.ts} re-scored`); }
  }
};

// ── modes ─────────────────────────────────────────────────────────────────
setDeadline((await evalLegs()).lockMs); // the lock follows the legs (earliest game with a leg), so settle it before deciding what's due
if (MODE === "tick") {
  await gradeSlips().catch((e) => console.log(`grading failed: ${e.message}`));
  await refreshRoasts().catch((e) => console.log(`roast refresh failed: ${e.message}`));
  await correctStatusAnswers().catch((e) => console.log(`status correction failed: ${e.message}`));
  if (!seasonOver) { await clearStrays(); await dedupeSlips().catch((e) => console.log(`slip dedupe failed: ${e.message}`)); if (!(await reopenIfStale())) { await clearReopenLeftovers().catch((e) => console.log(`reopen cleanup failed: ${e.message}`)); await correctLockNotice().catch((e) => console.log(`lock notice correction failed: ${e.message}`)); } }
  const flags = await postedThisWeek();
  await adoptBoard(flags);
  const now = NOW;
  const tuesday10 = epochFromET(monday.getFullYear(), monday.getMonth(), monday.getDate() + 1, 10);
  if (seasonOver) {
    if (nflWeek === playoffStart && now >= tuesday10 && !flags.signoff) await postSignoff(); else console.log("season over - nothing to do");
    // repeats of the sign-off (Dec 15: posted every 15 min) - keep the first, delete the rest
    const { messages } = await loadWeek();
    const signoffs = messages.filter((m) => m.bot_id && /wrap on the (?:\d{4} )?Parlay Builder/.test(m.text || "")).sort((a, b) => Number(a.ts) - Number(b.ts));
    for (const dup of signoffs.slice(1)) { await slack("chat.delete", { channel: channelID, ts: dup.ts }).catch((e) => console.log(`couldn't delete sign-off ${dup.ts}: ${e.message}`)); console.log(`deleted repeat sign-off ${dup.ts}`); }
  } else if (now >= deadline && !flags.slip) {
    await postSlip();
  } else if (now >= nagAt && now < deadline && !flags.nag && !flags.slip) { // never after this week's lock
    if (!flags.opener) await postOpener();
    await postNag();
  } else if (now >= tuesday10 && now < nagAt && !flags.opener && !flags.slip) {
    await postOpener();
  } else if (!flags.slip && flags.opener) {
    const legs = await readLegs();          // ✅ new legs, refresh the pinned board
    const changed = await updateBoard(legs, false);
    console.log(`board ${changed ? "refreshed" : "already current"}: ${Object.keys(legs).length}/${allTeams.length} legs (deadline ${deadlineLabel})`);
  } else {
    console.log(`nothing due (deadline ${deadlineLabel}; opener ${flags.opener}, nag ${flags.nag}, slip ${flags.slip})`);
  }
} else if (MODE === "open") {
  await adoptBoard(await postedThisWeek());
  if (seasonOver) { if (nflWeek === playoffStart) await postSignoff(); else console.log("season over"); } else await postOpener();
} else if (MODE === "nag") {
  await adoptBoard(await postedThisWeek());
  await postNag();
} else if (MODE === "compile") {
  await adoptBoard(await postedThisWeek());
  await postSlip();
}
