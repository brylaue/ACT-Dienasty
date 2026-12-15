/*
  The season leg ledger: every team's leg, every week, hit or miss - "what's
  each person's betting record?", "was I the best bettor?", "what hit in
  Week 12?" and the weekly recap's leaderboard.

  Source of truth: the bot's "📊 Week N results" posts in each lock notice's
  thread, plus static/data/parlay-ledger.json - hand grades for legs the bot
  couldn't settle (❓) and for weeks before the bot graded anything. An
  override wins over the post for that team that week.
*/

const ICONS = [
  ["hit", /^(?:✅|:white_check_mark:)$/], ["miss", /^(?:❌|:x:)$/], ["broke", /^(?:💥|:boom:)$/],
  ["push", /^(?:➖|:heavy_minus_sign:)$/], ["void", /^(?:🚫|:no_entry_sign:)$/],
  ["pending", /^(?:⏳|:hourglass_flowing_sand:)$/], ["manual", /^(?:❓|:question:)$/],
];
const unescape = (s) => String(s || "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

// "📊 *Week 10 results* · ...\n✅ *The Maniacs* — Bengals ML _(PIT 18-38 CIN, final)_\n💥 *Immigrants* — ... — *broke the parlay*"
export const parseResultsPost = (text) => {
  const t = unescape(text);
  const wk = t.match(/^(?:📊|:bar_chart:) \*Week (\d+) results\*/);
  if (!wk) return null;
  const legs = [];
  for (const line of t.split("\n").slice(1)) {
    const m = line.match(/^(\S+) \*(.+?)\* — (.+?) _\((.*)\)_( — \*broke the parlay\*)?\s*$/);
    if (!m) continue;
    const kind = ICONS.find(([, re]) => re.test(m[1]))?.[0];
    if (!kind) continue;
    legs.push({ team: m[2], leg: m[3], status: kind === "broke" ? "miss" : kind, note: m[4], broke: kind === "broke" || !!m[5] });
  }
  return { week: Number(wk[1]), legs };
};

/*
  posts:     results post texts (any order; the latest per week wins)
  overrides: { "<week>": { "<team>": { status, note, leg?, broke? } } } for one season
  → { weeks: { week: [legs] }, teams: { team: { hit, miss, push, void, open, broke, legs: [{week, ...}] } } }
*/
export const buildLedger = (posts = [], overrides = {}) => {
  const weeks = {};
  for (const p of posts.map(parseResultsPost).filter(Boolean)) weeks[p.week] = p.legs.map((l) => ({ ...l }));
  for (const [w, teams] of Object.entries(overrides || {})) {
    if (!/^\d+$/.test(w)) continue;
    const legs = (weeks[w] ||= []);
    for (const [team, o] of Object.entries(teams)) {
      const i = legs.findIndex((l) => l.team === team);
      const merged = { ...(i >= 0 ? legs[i] : { team, leg: o.leg || "", broke: false }), ...o, team, hand: true };
      if (i >= 0) legs[i] = merged; else legs.push(merged);
    }
  }
  const teams = {};
  for (const [w, legs] of Object.entries(weeks)) {
    for (const l of legs) {
      const r = (teams[l.team] ||= { hit: 0, miss: 0, push: 0, void: 0, open: 0, broke: 0, legs: [] });
      if (["hit", "miss", "push", "void"].includes(l.status)) r[l.status]++; else r.open++;
      if (l.broke) r.broke++;
      r.legs.push({ week: Number(w), ...l });
    }
  }
  for (const r of Object.values(teams)) r.legs.sort((a, b) => a.week - b.week);
  return { weeks, teams };
};

const pct = (r) => (r.hit + r.miss ? r.hit / (r.hit + r.miss) : 0);
export const rankTeams = (ledger) => Object.entries(ledger.teams)
  .map(([team, r]) => ({ team, ...r, pct: pct(r) }))
  .sort((a, b) => (b.hit + b.miss >= 3) - (a.hit + a.miss >= 3) || b.pct - a.pct || b.hit - a.hit);

const extras = (r) => [r.push && `${r.push} push`, r.void && `${r.void} void`, r.open && `${r.open} ungraded`].filter(Boolean).join(", ");
const recLine = (r) => `${r.hit}-${r.miss}${r.hit + r.miss ? ` (${Math.round(r.pct * 100)}%)` : ""}${extras(r) ? ` · ${extras(r)}` : ""}`;
const ICON_OUT = { hit: "✅", miss: "❌", push: "➖", void: "🚫", pending: "⏳", manual: "❓" };

// the whole league: "each person's record, as if they'd only bet their own leg"
export const renderLedger = (ledger, { allTeams = [], season = "" } = {}) => {
  const ranked = rankTeams(ledger);
  if (!ranked.length) return "No graded legs yet this season.";
  const rows = ranked.map((r, i) => `${i + 1}. *${r.team}* — ${recLine(r)}${r.broke ? ` · broke it ${r.broke}×` : ""}`);
  const none = allTeams.filter((t) => !ledger.teams[t]);
  const most = [...ranked].sort((a, b) => b.hit - a.hit)[0];
  const breaker = [...ranked].sort((a, b) => b.broke - a.broke)[0];
  const tail = [
    none.length && `Never posted a leg: ${none.join(", ")}.`,
    most && `Most hits: ${most.team} (${most.hit}).`,
    breaker?.broke && `Broke the parlay most: ${breaker.team} (${breaker.broke}×).`,
    "_Each team's own leg only - placer picks were never posted, voids = player didn't play, ungraded = no number on the line or nobody called it. Ask about a team for its week-by-week._",
  ].filter(Boolean);
  return `📒 *${season ? `${season} ` : ""}leg records* - if everyone had only bet their own leg:\n${rows.join("\n")}\n${tail.join("\n")}`;
};

export const renderTeamLedger = (ledger, team) => {
  const r = ledger.teams[team];
  if (!r) return `*${team}* didn't post a leg this season.`;
  const rank = rankTeams(ledger).findIndex((x) => x.team === team) + 1;
  const rows = r.legs.map((l) => `${ICON_OUT[l.status] || "❓"} Wk ${l.week} — ${l.leg}${l.note ? ` _(${l.note})_` : ""}${l.broke ? " 💥" : ""}`);
  return `📒 *${team}* — ${recLine({ ...r, pct: pct(r) })} · ${rank ? `#${rank} in the league` : ""}${r.broke ? ` · broke the parlay ${r.broke}×` : ""}\n${rows.join("\n")}`;
};

export const renderWeekLedger = (ledger, week) => {
  const legs = ledger.weeks[week];
  if (!legs?.length) return `Nothing graded for Week ${week}.`;
  const by = (s) => legs.filter((l) => l.status === s);
  const line = (l) => `• *${l.team}* — ${l.leg}${l.note ? ` _(${l.note})_` : ""}${l.broke ? " 💥 broke it" : ""}`;
  return [
    `📊 *Week ${week}* — ${by("hit").length} hit, ${by("miss").length} missed`,
    by("hit").length && `✅ *Hit*\n${by("hit").map(line).join("\n")}`,
    by("miss").length && `❌ *Missed*\n${by("miss").map(line).join("\n")}`,
    [...by("push"), ...by("void")].length && `➖ *Push / void*\n${[...by("push"), ...by("void")].map(line).join("\n")}`,
    [...by("manual"), ...by("pending")].length && `❓ *Not settled*\n${[...by("manual"), ...by("pending")].map(line).join("\n")}`,
  ].filter(Boolean).join("\n");
};

// compact form for the AI's brief
export const ledgerBrief = (ledger) => rankTeams(ledger).map((r, i) => `#${i + 1} ${r.team}: ${recLine(r)}; legs: ${r.legs.map((l) => `Wk${l.week} "${l.leg}" ${l.status}${l.note ? ` (${l.note})` : ""}${l.broke ? " broke it" : ""}`).join("; ")}`).join("\n");

/*
  What a question about leg records is asking:
   { kind: "league" } | { kind: "team", team } | { kind: "week", week } | null
  "what's our record" stays with the season parlay record (null here).
*/
export const ledgerIntent = (text, { allTeams = [], askerTeam = null, currentWeek = null } = {}) => {
  const q = String(text || "");
  const wk = q.match(/\bweek\s*(\d{1,2})\b/i);
  if (/\b(what|which|who'?s?)\b[^?]*\b(hit|missed|cashed|busted)\b|\bresults?\b/i.test(q) && (wk || /\b(this|last) week\b/i.test(q)) && !/\b(record|season)\b/i.test(q)) {
    const w = wk ? Number(wk[1]) : currentWeek != null ? currentWeek - (/\blast week\b/i.test(q) ? 1 : 0) : null;
    if (w) return { kind: "week", week: w };
  }
  const recordish = /\b(record|records|stats|bettor|better|hit rate|hits|results|leaderboard|leaders|rankings?|picker|picks?)\b/i.test(q);
  if (!recordish) return null;
  const team = allTeams.find((t) => new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(q));
  if (team) return { kind: "team", team };
  // "was I the best bettor?" compares - that's the league table, not just my own legs
  if (askerTeam && /\b(my|mine|me|i)\b/i.test(q) && !/\b(each|every|everyone|everybody|all|individual|people|persons?|league|who|best|worst|top|leaders?|rank|ranking)\b/i.test(q)) return { kind: "team", team: askerTeam };
  if (/\b(each|every|everyone|everybody|all|individual|people|persons?|person'?s|best|worst|who|leaderboard|leaders|rank|league)\b/i.test(q)) return { kind: "league" };
  return null;
};
