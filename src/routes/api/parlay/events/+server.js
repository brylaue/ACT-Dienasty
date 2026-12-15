/*
  Slack Events API receiver for the Parlay Builder.

  Slack POSTs here the instant anything is posted in #weeklyparlaybuilder.
  We verify Slack's signature, answer 200 right away, then in the background:
  re-read this week's legs, ✅ each registered one, and edit the pinned
  board in place. The cron script still handles the scheduled parts
  (opener, nag, lock); this makes the board live between them.

  Env (Vercel): SLACK_BOT_TOKEN (same token as the GitHub secret),
  SLACK_SIGNING_SECRET (Slack app → Basic Information → Signing Secret).
  Optional PARLAY_CHANNEL_ID (defaults to the league's channel).
*/
import { waitUntil } from "@vercel/functions";
import { createHmac, timingSafeEqual } from "node:crypto";

import {
  PARLAY_CHANNEL_ID,
  SLACK_SIGNING_SECRET,
  SLACK_BOT_TOKEN,
  PARLAY_TEST_SLATE_TTL,
  ANTHROPIC_API_KEY,
  ANTHROPIC_MODEL,
  ODDS_API_KEY,
} from "$app/env/private";

import { leagueID } from "#lib/utils/leagueInfo.js";
import managers from "../../../../../static/data/parlay-managers.json";
import { parseSlipNotice } from "#lib/server/parlayGrade.js";
import { PARLAY_RULES, addressedToBot, answerParlayQuestion, boardUnchanged, cleanLeg, isLateLeg, isLeagueQuestion, isStaleLock, lockNoticeOf, nflWeekStartMs, countdown, oracleForSlack, renderInvalidLeg, renderLateLeg, renderLockNotice, isBoard, isLockedBoard, isOpener, parseBoardHeader, reactionPlan, renderBoard, seasonRecord, shouldRefreshForEvent, stripAddress, legThreadKind } from "#lib/server/parlayCore.js";
import { reopenWeek } from "#lib/server/parlayReopen.js";
import { personRoastIntent, renderRoast, renderTeamRoast, roastIntent } from "#lib/server/parlayRoast.js";
import { CHAT_SYSTEM, buildBrief, isFollowUp, needsContext } from "#lib/server/parlayChat.js";
import { buildLedger, ledgerBrief, ledgerIntent, renderLedger, renderTeamLedger, renderWeekLedger } from "#lib/server/parlayLedger.js";
import { pricePropLegs, pricesFromBoard } from "#lib/server/parlayProps.js";
import { LOCK_LEAD_MS, analyzeLeg, evaluateWeek, fetchSlate, priceLegs } from "#lib/server/parlaySlate.js";

export const config = { maxDuration: 60 }; // an Oracle hand-off can take 10-20s

const CHANNEL = () => PARLAY_CHANNEL_ID || "C09EEV8M32S";

const verify = (raw, headers) => {
  const secret = SLACK_SIGNING_SECRET;
  if (!secret) return false;
  const ts = headers.get("x-slack-request-timestamp");
  const sig = headers.get("x-slack-signature") || "";
  if (!ts || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false; // replay window
  const mac = "v0=" + createHmac("sha256", secret).update(`v0:${ts}:${raw}`).digest("hex");
  return mac.length === sig.length && timingSafeEqual(Buffer.from(mac), Buffer.from(sig));
};

const slack = async (method, payload) => {
  const r = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      authorization: `Bearer ${SLACK_BOT_TOKEN}`
    },
    body: JSON.stringify(payload)
  });
  const d = await r.json();
  if (!d.ok) throw new Error(`${method}: ${d.error}`);
  return d;
};
const slackGet = async (method, params) => {
  const r = await fetch(`https://slack.com/api/${method}?${new URLSearchParams(params)}`, { headers: { authorization: `Bearer ${SLACK_BOT_TOKEN}` } });
  const d = await r.json();
  if (!d.ok) throw new Error(`${method}: ${d.error}`);
  return d;
};

// the NFL week's window (Monday 00:00 ET, but a Monday still counts as last week - MNF), as a Slack "oldest" ts
const mondayTs = (firstKickoffMs = null) => String(Math.floor(nflWeekStartMs(Date.now(), firstKickoffMs) / 1000));

// ESPN slate (kickoffs, byes, DraftKings lines) cached per server instance for 5 min; player->team lookups for the instance's life
const SLATE_TTL = Number(PARLAY_TEST_SLATE_TTL) || 5 * 60e3; // (the env var is a test hook only)
let slateCache = { at: 0, week: null, slate: null };
const playerCache = new Map();
const getSlate = async (week) => {
  if (Date.now() - slateCache.at < SLATE_TTL && slateCache.week === (week ?? null)) return slateCache.slate;
  const slate = await fetchSlate(week);
  if (slate) slateCache = { at: Date.now(), week: week ?? null, slate };
  return slate || (slateCache.week === (week ?? null) ? slateCache.slate : null);
};
const etLabel = (ms) => new Date(ms).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "long", hour: "numeric", minute: "2-digit" }).replace(":00", "") + " ET";

// Sleeper's rosters + users barely change mid-week: reuse them for 10 minutes instead of two calls per Slack message
let leagueCache = { at: 0, data: null };
const getLeague = async () => {
  if (leagueCache.data && Date.now() - leagueCache.at < 10 * 60e3) return leagueCache.data;
  const data = await Promise.all([
    fetch(`https://api.sleeper.app/v1/league/${leagueID}/rosters`).then((r) => r.json()),
    fetch(`https://api.sleeper.app/v1/league/${leagueID}/users`).then((r) => r.json()),
  ]);
  if (Array.isArray(data[0]) && Array.isArray(data[1])) leagueCache = { at: Date.now(), data };
  return data;
};

// everything the webhook knows about the week, loaded once per event
const loadWeek = async (selfUserId = null) => {
  const channel = CHANNEL();
  const [rosters, users] = await getLeague();
  const teamName = (rid) => {
    const r = rosters.find((x) => x.roster_id === rid);
    const u = users.find((x) => x.user_id === r?.owner_id);
    return (u?.metadata?.team_name || u?.display_name || `Roster ${rid}`).trim();
  };
  const allTeams = rosters.map((r) => teamName(r.roster_id));
  const teamOfUser = (uid) => managers.users?.[uid] != null ? teamName(Number(managers.users[uid])) : null;
  const usersByTeam = {};
  for (const [uid, rid] of Object.entries(managers.users || {})) (usersByTeam[teamName(Number(rid))] ||= []).push(uid);

  // this week's channel history (+ opener/board thread replies) and the board
  const oldest = mondayTs();
  const messages = []; let board = null; const threads = []; let lockNotice = false;
  for (let cursor = ""; ;) {
    const d = await slackGet("conversations.history", { channel, oldest, limit: 200, cursor });
    for (const m of d.messages || []) {
      messages.push(m);
      if (m.bot_id && isBoard(m.text) && !board) board = m; // newest first
      if (m.bot_id && (/legs are locked/i).test(m.text || "")) lockNotice = true;
      const kind = legThreadKind(m, selfUserId); if (kind) threads.push([m.ts, kind]); // opener / board / bot-conversation threads can hold legs
    }
    cursor = d.response_metadata?.next_cursor;
    if (!cursor || !d.has_more) break;
  }
  const replies = [];
  for (const [ts, kind] of threads) {
    const d = await slackGet("conversations.replies", { channel, ts, limit: 200 });
    for (const m of d.messages || []) if (m.ts !== ts) replies.push({ ...m, legThreadKind: kind });
  }
  const header = board ? parseBoardHeader(board.text) : null;
  const slate = await getSlate(header?.week ?? null);
  const ev = await evaluateWeek({ messages, replies, allTeams, teamOfUser, slate, cache: playerCache });
  // already-locked weeks keep the cutoff they were locked at; open weeks use the live one (it moves as legs are added)
  const lockMs = ev.lockMs ?? header?.deadlineEpochMs ?? null;
  // a lock the old fixed-6PM rule fired before the legs' real cutoff is withdrawn (see isStaleLock)
  const notice = lockNoticeOf(messages);
  const stale = isStaleLock({ notice, header, lockMs: ev.lockMs, nowMs: Date.now() });
  const locked = !stale && (lockNotice || (board ? isLockedBoard(board.text) : false)); // the week's slip is final
  // prop prices (The Odds API): only legs not already priced on the board cost a call; a locked slip never re-prices
  const legs = locked ? priceLegs(ev.legs, slate, ev.playerTeams) : await pricePropLegs(priceLegs(ev.legs, slate, ev.playerTeams), {
    slate, playerTeams: ev.playerTeams, prior: pricesFromBoard(board?.text), apiKey: ODDS_API_KEY, log: (m) => console.log(`parlay events: ${m}`),
  });
  if (locked) for (const [t, p] of Object.entries(pricesFromBoard(board?.text))) if (legs[t] && legs[t].odds == null && legs[t].leg === p.leg && p.tag !== "n/a") legs[t].odds = p.tag === "no line" ? "noline" : Number(p.tag.replace("−", "-")); // keep the slip's frozen prices

  const checkLeg = (leg) => slate
    ? analyzeLeg(leg, slate, { playerTeams: ev.playerTeams, atMs: Date.now() }).reason
    : null;

  return {
    channel,
    allTeams,
    teamOfUser,
    usersByTeam,
    messages,
    replies,
    board,
    header,
    legs,
    rejected: ev.rejected,
    unplaced: ev.unplaced || [],
    slate,
    lockMs,
    checkLeg,
    // which game a leg is in: { label: "CAR @ GB", kickoffMs }
    gameOf: (leg) => { const g = slate ? analyzeLeg(leg, slate, { playerTeams: ev.playerTeams }).game : null; return g ? { label: `${g.away.abbr} @ ${g.home.abbr}`, kickoffMs: g.kickoffMs } : null; },
    lockNotice,
    locked,
    notice,
    stale
  };
};

// a bet posted after the lock: 🔒 it and say so in its thread, so silence
// is never mistaken for "logged"
const lateLegReply = async (ev, ctx) => {
  const leg = cleanLeg(ev.text), team = ctx.teamOfUser(ev.user), placerName = ctx.header?.placerName;
  const beforeKickoff = ctx.lockMs ? Date.now() < ctx.lockMs + LOCK_LEAD_MS : true; // the placer can still act until the first leg's game starts
  // once the games are on, a team that already has a leg on the slip is cheering, not betting ("Golden td!!!!")
  const onSlip = (parseSlipNotice(ctx.notice?.text)?.legs || []).some((l) => l.team === team);
  if (!beforeKickoff && onSlip) return `late post (${team}): already on the slip - left alone`;
  await slack("reactions.add", { channel: ctx.channel, timestamp: ev.ts, name: "lock" }).catch(() => {});
  await slack("chat.postMessage", { channel: ctx.channel, thread_ts: ev.ts, text: renderLateLeg({ week: ctx.header?.week, team, placerName, placerMentions: placerName ? ctx.usersByTeam[placerName] || [] : [], poster: ev.user, leg, beforeKickoff }) });
  return `late leg (${team}): placer ${beforeKickoff ? "pinged" : "told it's too late"}`;
};

// the cron locks at the deadline, but GitHub sometimes runs it late. The
// board carries the deadline; if it has passed and the week isn't locked,
// lock it from here - whatever message just arrived was the trigger.
const lockIfDue = async (ctx) => {
  const { board, header, legs, allTeams, channel } = ctx;
  const lockMs = ctx.lockMs;
  if (!board || !header || !lockMs || isLockedBoard(board.text) || ctx.lockNotice) return null;
  if (Date.now() < lockMs) return null;
  if (Date.now() - lockMs > 2 * 864e5) { console.log(`parlay events: refusing to lock at an implausible deadline ${new Date(lockMs).toISOString()}`); return null; } // days-old deadline = bad data; the cron owns real locks
  const week = header.week, placerName = header.placerName, label = etLabel(lockMs);
  await slack("chat.update", { channel, ts: board.ts, text: renderBoard({ legs, allTeams, week, placerName, deadlineLabel: label, deadlineEpochMs: lockMs, locked: true }) });
  await slack("chat.postMessage", { channel, text: renderLockNotice({ legs, allTeams, week, placerName, placerMentions: placerName ? ctx.usersByTeam[placerName] || [] : [], kickoffLabel: etLabel(lockMs + LOCK_LEAD_MS) }) });
  try {
    const link = (await slackGet("chat.getPermalink", { channel, message_ts: board.ts })).permalink;
    const mine = ((await slackGet("bookmarks.list", { channel_id: channel })).bookmarks || []).find((b) => (/^(?:📋|🔒|:clipboard:|:lock:)/).test(b.title || ""));

    if (mine) await slack("bookmarks.edit", {
      channel_id: channel,
      bookmark_id: mine.id,
      title: `🔒 Week ${week} slip`,
      link
    });
  } catch {
    /* bookmark scopes optional */
  }

  return `locked via event (${Object.keys(legs).length}/${allTeams.length})`;
};

// a week the old rule locked too early: withdraw the notice, restore the live board, announce it
const reopen = async (ctx) => {
  const { channel, header, board, legs, allTeams, lockMs } = ctx;
  const lockLabel = etLabel(lockMs);
  const boardText = renderBoard({ legs, allTeams, ...header, deadlineEpochMs: lockMs, deadlineLabel: lockLabel, locked: false, unplaced: ctx.unplaced });
  const note = await reopenWeek({ slack, slackGet, channel, week: header.week, notice: ctx.notice, messages: ctx.messages, legs, lockLabel, boardText, boardTs: board.ts, usersByTeam: ctx.usersByTeam });
  ctx.board = { ...board, text: boardText }; ctx.locked = false; ctx.lockNotice = false; ctx.stale = false;
  return note;
};

// season parlay record (only fetched when someone asks for it)
// the NFL season a date belongs to (Jan/Feb playoffs are last year's season)
const seasonOf = (d = new Date()) => (d.getUTCMonth() < 6 ? d.getUTCFullYear() - 1 : d.getUTCFullYear());
const loadRecord = async (ctx) => {
  const oldest = String(Math.floor(Date.UTC(seasonOf(), 8, 1) / 1000)); // Sep 1
  const messages = [];
  for (let cursor = ""; ;) {
    const d = await slackGet("conversations.history", { channel: ctx.channel, oldest, limit: 200, cursor });
    messages.push(...d.messages || []);
    cursor = d.response_metadata?.next_cursor;
    if (!cursor || !d.has_more) break;
  }
  const repliesByTs = {};
  for (const m of messages) {
    if (m.bot_id && (/Week \d+ legs are locked/i).test(m.text || "") && m.reply_count) {
      const d = await slackGet("conversations.replies", { channel: ctx.channel, ts: m.ts, limit: 200 }).catch(() => ({ messages: [] }));
      repliesByTs[m.ts] = (d.messages || []).filter((r) => r.ts !== m.ts);
    }
  }
  const resultsPosts = Object.values(repliesByTs).flat().filter((r) => r.bot_id && /^(?:📊|:bar_chart:) \*Week \d+ results\*/.test(r.text || "")).sort((a, b) => Number(a.ts) - Number(b.ts));
  const results = resultsPosts[resultsPosts.length - 1]?.text || null;
  return { ...seasonRecord({ messages, teamOfUser: ctx.teamOfUser, repliesByTs, seed: managers.seedResults?.[String(seasonOf())] || {} }), results, resultsPosts: resultsPosts.map((r) => r.text), messages };
};
// who a question is about: an @-mention, a team name, or a manager's name ("how dumb is Ben?") from
// the names Slack attaches to their posts this season
const teamNamed = (text, ctx, seasonMessages = []) => {
  const t = String(text || "");
  for (const [, uid] of t.matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g)) { const team = ctx.teamOfUser(uid); if (team) return team; }
  const plain = stripAddress(t).toLowerCase();
  const byTeam = ctx.allTeams.find((x) => new RegExp(`\\b${x.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(plain));
  if (byTeam) return byTeam;
  const names = new Map();
  for (const m of [...(ctx.messages || []), ...seasonMessages]) {
    const team = !m.bot_id && ctx.teamOfUser(m.user);
    const p = m.user_profile;
    if (!team || !p) continue;
    for (const n of [p.real_name, p.display_name, p.first_name, String(p.real_name || "").split(" ")[0]]) if (n && n.length > 2) names.set(n.toLowerCase(), team);
  }
  if (/\bben\b/.test(plain) && !names.has("ben")) for (const [n, team] of names) if (/^benjamin\b/.test(n)) names.set("ben", team);
  const hit = [...names.keys()].sort((a, b) => b.length - a.length).find((n) => new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(plain));
  return hit ? names.get(hit) : null;
};
// every team's leg, every week, graded: results posts + hand grades (static/data/parlay-ledger.json)
const loadLedger = async (ctx, origin, rec = null) => {
  rec ||= await loadRecord(ctx);
  const hand = await fetch(`${origin}/data/parlay-ledger.json`).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  return buildLedger(rec.resultsPosts || [], hand[String(seasonOf())] || {});
};

const refreshBoard = async (selfUserId, ctx) => {
  const { channel, allTeams, messages, replies, board, header, legs } = ctx;
  if (!board || isLockedBoard(board.text)) return "no live board"; // before the opener, or already locked
  // ✅ = "this is the leg that counts": add where missing, drop from replaced legs
  const plan = reactionPlan({ messages, replies, legs, selfUserId, rejected: ctx.rejected });
  for (const ts of plan.add) await slack("reactions.add", { channel, timestamp: ts, name: "white_check_mark" }).catch(() => {});
  for (const ts of plan.remove) await slack("reactions.remove", { channel, timestamp: ts, name: "white_check_mark" }).catch(() => {});
  for (const ts of plan.unwarn) await slack("reactions.remove", { channel, timestamp: ts, name: "warning" }).catch(() => {});
  for (const r of plan.warn) { // a leg that can't be played: ⚠️ + say why, once per message
    await slack("reactions.add", { channel, timestamp: r.ts, name: "warning" }).catch(() => {});
    await slack("chat.postMessage", { channel, thread_ts: r.msg?.thread_ts || r.ts, text: renderInvalidLeg({ user: r.msg?.user, leg: r.leg, reason: r.reason }) }).catch(() => {});
  }

  const live = ctx.lockMs && ctx.lockMs !== header?.deadlineEpochMs
    ? {
      deadlineEpochMs: ctx.lockMs,
      deadlineLabel: etLabel(ctx.lockMs)
    }
    : {}; // the lock moves as legs are added

  const next = renderBoard({
    legs,
    allTeams,
    ...header || { week: 0, placerName: null, deadlineLabel: "" },
    ...live,
    locked: false,
    unplaced: ctx.unplaced
  });

  if (boardUnchanged(board.text, next)) return `board already current (${Object.keys(legs).length}/${allTeams.length})`;
  await slack("chat.update", { channel, ts: board.ts, text: next });
  return `board refreshed: ${Object.keys(legs).length}/${allTeams.length}`;
};

// the conversational path: Claude, given the whole brief (board, thread, season) - see parlayChat.js.
// draft = what the rules engine would have said, offered as facts it can reuse.
const MODELS = () => [...new Set([ANTHROPIC_MODEL, "claude-sonnet-4-5", "claude-haiku-4-5-20251001"].filter(Boolean))];
const aiAnswer = async (question, brief, draft = null) => {
  if (!ANTHROPIC_API_KEY) return null;
  const content = `${brief}\n\n${draft ? `The rules engine's answer to this (accurate, reuse what helps): ${draft}\n\n` : ""}Latest message, to answer: ${question}`;
  for (const model of MODELS()) { // a model id this key can't use → try the next
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      // web search for football questions ("is Hockenson TE1 down the stretch?"); the model decides when to use it
      body: JSON.stringify({ model, max_tokens: 600, system: CHAT_SYSTEM(PARLAY_RULES), messages: [{ role: "user", content }], tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 2 }] }),
    });
    if (r.status === 404 || r.status === 400) { console.log(`parlay events: model ${model} unavailable (${r.status})`); continue; }
    if (!r.ok) return null;
    const d = await r.json();
    // with web search the answer comes in several text blocks (some carry citations) - join them
    return (d.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").replace(/\n{3,}/g, "\n\n").trim() || null;
  }
  return null;
};

// league history / bylaws questions → The Oracle on the site
const askOracle = async (origin, question) => {
  const r = await fetch(`${origin}/api/ask`, { method: "POST", headers: { "content-type": "application/json", ...(SLACK_SIGNING_SECRET ? { "x-oracle-internal": SLACK_SIGNING_SECRET } : {}) }, body: JSON.stringify({ question: question.slice(0, 300) }) }); // internal: works even if ASK_PASSCODE is ever set
  const d = await r.json().catch(() => ({}));
  return r.ok && d.answer ? d.answer : null;
};

// someone spoke to the bot - answer in a thread under their message.
// thread = the thread's messages before this one (oldest first), [] for a top-level post
const respond = async (ev, selfUserId, ctx, origin, thread = [], followUp = false) => {
  // just "@Parlay Builder" right after asking something ("Was I the best bettor?" ... "@Parlay Builder") → that's the question
  if (!stripAddress(ev.text)) {
    const prior = [...thread, ...(ctx.messages || [])].filter((m) => m.user === ev.user && !m.bot_id && Number(m.ts) < Number(ev.ts) && Number(ev.ts) - Number(m.ts) < 600 && stripAddress(m.text))
      .sort((a, b) => Number(b.ts) - Number(a.ts))[0];
    if (prior) ev = { ...ev, text: `<@${selfUserId}> ${prior.text}` };
  }
  const question = stripAddress(ev.text) || ev.text;
  const boardPrices = pricesFromBoard(ctx.board?.text);
  const pricedLegs = Object.fromEntries(Object.entries(ctx.legs).map(([t, v]) => { const p = boardPrices[t]; const odds = p && p.leg === v.leg ? (p.tag === "no line" ? "noline" : /^[+\-−]?\d+$/.test(p.tag) ? Number(p.tag.replace("−", "-")) : null) : undefined; return [t, odds === undefined ? v : { ...v, odds }]; }));
  const a = answerParlayQuestion(ev.text, {
    legs: pricedLegs, allTeams: ctx.allTeams, week: ctx.header?.week ?? null, placerName: ctx.header?.placerName ?? null,
    deadlineLabel: ctx.lockMs ? etLabel(ctx.lockMs) : ctx.header?.deadlineLabel ?? "", locked: ctx.locked, checkLeg: ctx.checkLeg, gameOf: ctx.gameOf, lockMs: ctx.lockMs, nowMs: Date.now(),
    record: (/\b(record|season|tally|hit rate|standings|status|how (?:have|are) we)\b/i).test(ev.text || "") ? await loadRecord(ctx).catch(() => null) : null,
    usersByTeam: ctx.usersByTeam, askerTeam: ctx.teamOfUser(ev.user),
  });
  const unsure = (/^Not sure what you're after/).test(a.text);
  let text = a.text, how = a.leg ? "answered (leg logged)" : "answered";
  if (a.leg) { // a leg is a leg - but only say "Got it" if it actually made the board (the Week 10 "Add Bengals ML" ack that never landed)
    const landed = Object.values(ctx.legs).some((v) => v.ts === ev.ts);
    const why = ctx.rejected.find((r) => r.ts === ev.ts)?.reason;
    if (!landed) { text = why ? `Can't log that one: ${why}` : `That didn't make the board - try posting just the bet on its own, e.g. "${cleanLeg(stripAddress(ev.text)) || "Bengals ML"}".`; how = "answered (leg NOT logged)"; }
    await slack("chat.postMessage", { channel: ctx.channel, thread_ts: ev.thread_ts || ev.ts, text });
    return how;
  }

  // leg records: "each person's betting record", "was I the best bettor?", "what hit in Week 12?"
  const li = ledgerIntent(question, { allTeams: ctx.allTeams, askerTeam: ctx.teamOfUser(ev.user), currentWeek: ctx.header?.week ?? null });
  if (li && !followUp) {
    const ledger = await loadLedger(ctx, origin).catch((e) => { console.log(`parlay events: ledger failed: ${e.message}`); return null; });
    if (ledger) {
      const out = li.kind === "team" ? renderTeamLedger(ledger, li.team) : li.kind === "week" ? renderWeekLedger(ledger, li.week) : renderLedger(ledger, { allTeams: ctx.allTeams, season: String(seasonOf()) });
      await slack("chat.postMessage", { channel: ctx.channel, thread_ts: ev.thread_ts || ev.ts, text: out });
      return `answered (ledger: ${li.kind})`;
    }
  }
  // "who's the dumbest owner in the league?" - a roast with receipts from the site's baked data
  const personMode = !followUp ? personRoastIntent(question) : null;
  if (personMode) {
    const rec = await loadRecord(ctx).catch(() => null);
    const target = teamNamed(ev.text, ctx, rec?.messages || []);
    if (target) {
      const get = (f) => fetch(`${origin}/data/${f}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      const [knowledge, commentary] = await Promise.all([get("knowledge.json"), get("commentary.json")]);
      const out = knowledge ? renderTeamRoast(knowledge, commentary || {}, target, personMode) : null;
      if (out) { await slack("chat.postMessage", { channel: ctx.channel, thread_ts: ev.thread_ts || ev.ts, text: out }); return `answered (roast: ${target})`; }
    }
  }
  const roast = unsure && !followUp ? roastIntent(question) : null;
  if (roast) {
    const get = (f) => fetch(`${origin}/data/${f}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const [knowledge, commentary] = await Promise.all([get("knowledge.json"), get("commentary.json")]);
    const r = knowledge ? renderRoast(knowledge, commentary || {}, roast) : null;
    if (r) { await slack("chat.postMessage", { channel: ctx.channel, thread_ts: ev.thread_ts || ev.ts, text: r }); return `answered (roast: ${roast})`; }
  }
  // league history / bylaws → The Oracle
  if (unsure && !followUp && isLeagueQuestion(ev.text)) {
    const oracle = await askOracle(origin, question).catch(() => null);
    if (oracle) { await slack("chat.postMessage", { channel: ctx.channel, thread_ts: ev.thread_ts || ev.ts, text: oracleForSlack(oracle) }); return "answered (oracle)"; }
  }
  // anything that leans on context - a follow-up, "is that one priced?", two questions at once - or that the
  // rules engine didn't recognise: Claude with the whole brief (board, thread, season, recent chat)
  if (unsure || needsContext(question, { followUp })) {
    const rec = await loadRecord(ctx).catch(() => null);
    const ledger = rec ? await loadLedger(ctx, origin, rec).catch(() => null) : null;
    const brief = buildBrief({ ctx, asker: ctx.teamOfUser(ev.user) ? `the ${ctx.teamOfUser(ev.user)} manager` : null, thread, recent: ctx.messages || [], record: rec, results: rec?.results || null, ledger: ledger ? ledgerBrief(ledger) : null, selfUserId });
    const ai = await aiAnswer(question, brief, unsure ? null : a.text).catch((e) => { console.log(`parlay events: ai failed: ${e.message}`); return null; });
    if (ai) { text = ai; how = followUp ? "answered (ai, follow-up)" : "answered (ai)"; }
  }
  await slack("chat.postMessage", { channel: ctx.channel, thread_ts: ev.thread_ts || ev.ts, text });
  return how;
};

export async function POST(event) {
  const raw = await event.request.text();
  if (!verify(raw, event.request.headers)) return new Response("bad signature", { status: 401 });
  if (event.request.headers.get("x-slack-retry-num")) return new Response("ok"); // Slack re-delivery: we already handled it
  let body;
  try { body = JSON.parse(raw); } catch { return new Response("bad json", { status: 400 }); }

  // Slack's one-time URL verification handshake
  if (body.type === "url_verification") return Response.json({ challenge: body.challenge });

  // only human posts/edits/deletes - never the bot's own board edits, which
  // Slack echoes back as message_changed events (that would loop forever)
  const selfUserId = body.authorizations?.[0]?.user_id;
  const ev = body.event || {};
  const relevant = body.type === "event_callback" && shouldRefreshForEvent(ev, CHANNEL(), selfUserId);
  if (relevant && SLACK_BOT_TOKEN) {
    const addressed = !ev.subtype && addressedToBot(ev.text, selfUserId); // "@Parlay Builder …" or "hey parlay builder …"
    const work = (async () => {
      // a reply in a thread: read the thread, so the bot can follow the conversation (and hear "what about mine?" without being named again)
      const thread = !ev.subtype && ev.thread_ts
        ? (((await slackGet("conversations.replies", { channel: ev.channel, ts: ev.thread_ts, limit: 50 }).catch(() => ({}))).messages || []).filter((m) => Number(m.ts) < Number(ev.ts)))
        : [];
      const followUp = !addressed && !ev.subtype && isFollowUp(ev.text, thread, selfUserId);
      const talking = addressed || followUp;
      const ctx = await loadWeek(selfUserId);
      const results = [];
      if (ctx.stale && ctx.board && ctx.header) results.push(await reopen(ctx));
      const lockedNow = await lockIfDue(ctx);                         // deadline passed and cron hasn't locked? lock now (this post made the slip)
      if (lockedNow) ctx.locked = true;
      results.push(lockedNow || await refreshBoard(selfUserId, ctx)); // otherwise a leg (addressed or not) lands on the board
      if (talking) results.push(await respond(ev, selfUserId, ctx, new URL(event.request.url).origin, thread, followUp));
      else if (isLateLeg(ev, ctx)) results.push(await lateLegReply(ev, ctx)); // a bet after the lock: ask the placer, don't go quiet
      results.push(`[${ctx.locked ? "locked" : "open"} · ${Object.keys(ctx.legs).length} legs · ${ctx.rejected.length} rejected · lock ${ctx.lockMs ? new Date(ctx.lockMs).toISOString() : "n/a"}${ctx.slate ? "" : " · no slate"}]`);
      return results.join(" · ");
    })().then((r) => console.log(`parlay events: ${r}`)).catch((e) => console.error(`parlay events: ${e.message}`));
    waitUntil(work); // answer Slack's 3-second deadline now; Vercel keeps the function alive until the work settles (adapter-vercel has no event.platform)
  }
  return new Response("ok"); // Slack wants a fast 200 regardless
}
