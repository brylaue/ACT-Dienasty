// Scenario tests for scripts/parlay-bot.mjs: run the real bot in --dry mode
// against fixture channel states at fixed points in the week and check what
// it would post. Uses live Sleeper for the league/placer/kickoff (network).
// Run: node scripts/test/parlay-bot.scenarios.mjs
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const fx = (name) => join(root, "scripts/test/fixtures", name);
const at = (iso) => String(Date.parse(iso));
let pass = 0, fail = 0;

const tmp = mkdtempSync(join(tmpdir(), "parlay-scn-"));
// Week 3's slate = the saved ESPN week-7 scoreboard moved back 28 days, so the Thursday game kicks off Thu Sep 24 8:15pm ET like the fixtures expect
const slate3 = JSON.parse(readFileSync(fx("espn-week7-scoreboard.json"), "utf8"));
for (const e of slate3.events) e.date = new Date(Date.parse(e.date) - 28 * 864e5).toISOString().replace(/:\d\d\.\d+Z$/, "Z");
slate3.week.number = 3;
const slateFile = join(tmp, "slate3.json"); writeFileSync(slateFile, JSON.stringify(slate3));
const playersFile = join(tmp, "players.json"); // the fixtures' prop players, so nothing hits ESPN search
writeFileSync(playersFile, JSON.stringify({ "garrett wilson": "NYJ", "davante adams": "LAR", "derrick henry": "BAL", "bijan robinson": "ATL" }));
const fixtureWith = (base, extra) => { // the Tuesday channel + extra top-level messages (newest first)
  const f = JSON.parse(readFileSync(fx(base), "utf8")); f.messages = [...extra, ...f.messages];
  const file = join(tmp, `${base}-${extra.length}-${Math.abs(extra[0]?.ts.length || 0)}-${Math.floor(Math.random() * 1e6)}.json`); writeFileSync(file, JSON.stringify(f)); return file;
};
const run = (mode, when, fixture, { slate = false, env = {} } = {}) => {
  const r = spawnSync("node", [join(root, "scripts/parlay-bot.mjs"), mode, "--dry"], {
    // the fixtures are Week 3 of 2026: pin the week so the suite doesn't drift as the season advances.
    // No-slate runs also pin the kickoff (Thu 8:15pm ET) so the 8:00pm lock fallback never depends on the network.
    env: { ...process.env, PARLAY_TEST_NOW: at(when), PARLAY_TEST_FIXTURE: fixture.includes("/") ? fixture : fx(fixture), PARLAY_TEST_WEEK: "3", PARLAY_TEST_KICKOFF: "2026-09-25T00:15:00Z", PARLAY_TEST_PLAYERS: playersFile, ...(slate ? { PARLAY_TEST_SLATE: slateFile } : {}), ...env }, encoding: "utf8", timeout: 90000,
  });
  return (r.stdout || "") + (r.stderr || "");
};
const check = (name, out, must = [], mustNot = []) => {
  const missing = must.filter((m) => !out.includes(m)), present = mustNot.filter((m) => out.includes(m));
  if (!missing.length && !present.length) pass++;
  else { fail++; console.log(`  FAIL ${name}`); for (const m of missing) console.log(`     expected: ${m}`); for (const m of present) console.log(`     must not: ${m}`); }
};

// Week 3 of 2026: legs lock 15 min before Thursday's 8:15pm ET kickoff = Thu 8:00pm ET. Times are UTC.
let out = run("tick", "2026-09-23T02:40:00Z", "week3-tuesday.json"); // Tue 10:40pm ET, everything already posted
check("Tue: nothing to post, stale pins removed, board current", out, ["pins.remove", "board already current: 5/12"], ["chat.postMessage", "chat.update", "Heads up"]);

out = run("tick", "2026-09-24T00:05:00Z", "week3-tuesday.json"); // Wed 8:05pm ET = 24h before the lock
check("Wed: nag with @mentions for the 7 missing teams", out, ["5/12 legs in", "<@USJRGKTDJ>", "<@US6FUMPRQ>", "<@USK9TCDC5>", "you're placing it"], ["WEEK 3 SLIP"]);

out = run("tick", "2026-09-24T06:42:00Z", "week3-nagged.json"); // Thu 2:42am ET, nag already posted last night
check("after the nag: no repeat nag (the bug that posted 4 nags)", out, ["board already current"], ["legs in*", "Still missing", "chat.postMessage"]);

out = run("tick", "2026-09-25T00:05:00Z", "week3-tuesday.json"); // Thu 8:05pm ET, live board still up
check("Thu 8pm: board → slip; lock notice carries the full slip, @mentions the placer, updates the bookmark", out, ["chat.update", "WEEK 3 SLIP — 5/12 legs", "legs are locked", "<@U0650HX32KV>", "• *Immigrants* — Davante Adams anytime TD", "bookmarks.add", "Week 3 slip"], ["WEEK 3 BOARD"]);
out = run("tick", "2026-09-23T14:00:00Z", "week3-board-reply.json"); // any tick with a live board
check("board header carries the deadline as a Slack date token", out, ["<!date^", "|Thursday 8 PM ET>"]);

out = run("tick", "2026-09-25T00:22:00Z", "week3-locked.json"); // Thu 8:22pm ET, already locked
check("Thu after lock: nothing due (no re-lock)", out, ["nothing due", "slip true"], ["legs are locked", "chat.update"]);

out = run("compile", "2026-09-25T00:05:00Z", "week3-board-reply.json");
check("a leg replied under the pinned BOARD counts", out, ["Crab Boilers* — Browns ML", "1/12"]);

out = run("open", "2026-09-23T14:00:00Z", "week3-tuesday.json");
check("manual open posts an opener naming the placer", out, ["Parlay Builder is OPEN", "On the hook this week"]);

out = run("open", "2026-09-23T14:00:00Z", "season-record.json");
check("opener carries the season parlay record from prior lock threads", out, ["Season parlay record: *1-1*", "last week HIT"]);

out = run("tick", "2026-09-25T00:05:00Z", "week3-tuesday.json");
check("lock notice asks for the hit/miss verdict", out, ["Reply here with *hit* or *miss*"]);

// ── slate-aware: bye weeks, the moving lock, DraftKings odds ──
// Buffalo (the Maniacs' leg in the Tuesday fixture) and the Chargers are on a bye in the slate. Every other fixture leg is a Sunday game.
out = run("tick", "2026-09-23T14:00:00Z", "week3-tuesday.json", { slate: true }); // Wed 10am ET
check("bye: 'Buffalo to cover against the Chargers' is ⚠️'d, not counted, and says why", out, ["can't be played", "The Bills and Chargers are on a bye in Week 3", "WEEK 3 BOARD — 4/12 legs"], ["Buffalo to cover against the Chargers  •"]);
check("no Thursday leg → the lock moves to the next game (Sun 12:45pm ET, 15 min before the 1pm slate)", out, ["Sunday 12:45 PM ET"], ["Thursday 8 PM ET"]);
check("odds: priced game line, props show n/a, one combined price", out, ["Vikings ML (-285)", "Garrett Wilson anytime TD (n/a)", "Est. parlay at DraftKings: *-285* (1 of 4 legs priced"]);

const withThursdayLeg = fixtureWith("week3-tuesday.json", [{ ts: "1790290000.000100", user: "U02SQMEQ4R1", text: "Bears -3" }]); // Risky Business swaps Vikings ML for the Thursday game
out = run("tick", "2026-09-24T23:30:00Z", withThursdayLeg, { slate: true }); // Thu 7:30pm ET
check("a Thursday leg pulls the lock to Thu 8:00pm ET", out, ["Thursday 8 PM ET", "Bears -3 (-108)"], ["Sunday 12:45 PM ET"]);
out = run("tick", "2026-09-25T00:05:00Z", withThursdayLeg, { slate: true }); // Thu 8:05pm ET
check("…and locks there: slip + lock notice with the combined DraftKings price", out, ["WEEK 3 SLIP — 4/12 legs", "legs are locked", "Bears -3 (-108)", "Est. parlay at DraftKings: *-108* (1 of 4 legs priced", "kickoff Thursday 8:15 PM ET"]);
out = run("tick", "2026-09-25T00:05:00Z", "week3-tuesday.json", { slate: true }); // same time, but nobody has the Thursday game
check("no Thursday leg: nothing locks at 8pm (Thursday's game just closes)", out, [], ["legs are locked", "WEEK 3 SLIP"]);
const lateForTnf = fixtureWith("week3-tuesday.json", [{ ts: String(Date.parse("2026-09-25T00:10:00Z") / 1000), user: "U02SQMEQ4R1", text: "Bears ML" }]); // posted 5 min before kickoff
out = run("tick", "2026-09-25T00:12:00Z", lateForTnf, { slate: true });
check("a leg for a game inside its last 15 minutes is rejected", out, ["is within 15 minutes of kickoff", "can't be played"], ["Bears ML ("]);

// ── a week the OLD fixed-6PM rule locked early (the Week 7 incident) ──
// week3-locked.json is such a lock: its slip header has no lock time. With the slate, the legs' real cutoff is Sunday 12:45pm.
out = run("tick", "2026-09-25T00:05:00Z", "week3-locked.json", { slate: true }); // Thu 8:05pm ET
check("early legacy lock + real cutoff ahead → notice withdrawn, week announced as open again", out, ["lock notice withdrawn", "Week 3 is open again", "Sunday 12:45 PM ET", "reopened week 3"], ["WEEK 3 SLIP", "legs are locked"]);
const reopened = JSON.parse(readFileSync(fx("week3-locked.json"), "utf8")); // …and what the channel looks like on the NEXT run
for (const m of reopened.messages) if (/legs are locked/.test(m.text)) m.text = "🔓 _Week 3 lock notice withdrawn - it went out early. Legs now lock Sunday 12:45 PM ET._";
const reopenedFile = join(tmp, "week3-reopened.json"); writeFileSync(reopenedFile, JSON.stringify(reopened));
out = run("tick", "2026-09-25T00:20:00Z", reopenedFile, { slate: true });
check("next tick: the pinned board is back to the live BOARD with the new lock time, no second announcement", out, ["chat.update", "WEEK 3 BOARD", "Sunday 12:45 PM ET"], ["WEEK 3 SLIP", "is open again", "legs are locked"]);
out = run("tick", "2026-09-27T16:46:00Z", reopenedFile, { slate: true }); // Sun 12:46pm ET - the real lock
check("…and it locks at the real cutoff, with a proper lock notice", out, ["WEEK 3 SLIP", "legs are locked"], ["is open again"]);
out = run("tick", "2026-09-25T00:22:00Z", "week3-locked.json"); // no slate: lock time is the Thursday fallback - already passed
check("a lock that really was due (cutoff already passed) is NOT reopened", out, ["nothing due"], ["open again", "withdrawn"]);

// ── Monday is still last week (MNF): the window must not reset at Monday midnight (the Week 7 re-open, Oct 26) ──
out = run("tick", "2026-09-28T04:59:00Z", "week3-locked.json", { slate: true }); // Mon 12:59am ET, Week 3 locked Thursday, MNF tonight
check("Monday after the lock: no second opener, no nag, no new board", out, ["nothing due"], ["Parlay Builder is OPEN", "legs in*", "WEEK 3 BOARD", "opened week"]);
out = run("tick", "2026-09-28T18:00:00Z", "week3-locked.json"); // Mon 2pm ET, no slate (ESPN down): the fallback window still covers last week
check("Monday, no slate: still sees the week's lock", out, ["nothing due"], ["Parlay Builder is OPEN", "opened week"]);
out = run("tick", "2026-09-29T14:30:00Z", "week3-locked.json", { slate: true }); // Tue 10:30am ET, Sleeper hasn't flipped to Week 4 yet
check("Tuesday before Sleeper flips the week: Week 3 isn't opened again", out, ["nothing due"], ["Parlay Builder is OPEN", "opened week"]);

// the channel as the bug left it: a second opener + empty board + nag after the lock notice
const dup = JSON.parse(readFileSync(fx("week3-locked.json"), "utf8"));
const lockTs = Number(dup.messages.find((m) => /legs are locked/.test(m.text)).ts);
dup.messages = [
  { ts: (lockTs + 3000).toFixed(6), bot_id: "B0", user: "U0C3B7QEC9M", text: ":alarm_clock: *0/12 legs in* - locks *Monday 8 PM ET*. Still missing:" },
  { ts: (lockTs + 2000).toFixed(6), bot_id: "B0", user: "U0C3B7QEC9M", text: ":clipboard: *WEEK 3 BOARD — 0/12 legs* · locks Monday 8 PM ET", pinned_to: ["DRY"] },
  { ts: (lockTs + 1000).toFixed(6), bot_id: "B0", user: "U0C3B7QEC9M", text: ":slot_machine: *Week 3 Parlay Builder is OPEN*" },
  ...dup.messages];
const dupFile = join(tmp, "week3-dup.json"); writeFileSync(dupFile, JSON.stringify(dup));
out = run("tick", "2026-09-28T12:00:00Z", dupFile, { slate: true }); // Mon 8am ET
check("Monday with the bug's leftovers: deletes the 3 strays, re-pins the slip, posts nothing", out, ["chat.delete", "removed 3 stray post(s) for locked week 3", "pins.add"], ["chat.postMessage", "Parlay Builder is OPEN*"]);

// ── grading the slip (real ESPN Week 7 data: fixtures/grade-w7) ──
const gw = fx("grade-w7");
const gradeEnv = { PARLAY_TEST_ESPN_DIR: gw, PARLAY_TEST_PLAYERS: join(gw, "players.json") };
const w7 = JSON.parse(readFileSync(join(gw, "channel.json"), "utf8"));
const w7File = (replies) => { const f = join(tmp, `w7-${Math.random().toString(36).slice(2)}.json`); writeFileSync(f, JSON.stringify({ ...w7, replies })); return f; };
out = run("tick", "2026-10-26T13:00:00Z", w7File([]), { env: { ...gradeEnv, PARLAY_TEST_WEEK: "7" } });
check("grading: results in the lock thread, then a broadcast MISS naming the leg", out, ["📊 *Week 7 results* · 3 ✅ · 3 ❌ (💥 Title Chase & Dirty Birds)", "❌ *Immigrants* — Gibbs anytime TD _(0 TDs)_", "✅ *Risky Business* — Vikings ML #SKOL _(IND 10-16 MIN, final)_", "🏁 *Week 7 parlay: MISS* — 💥 Broken by *Title Chase*", "💥 *Dirty Birds* — Justin Jefferson anytime TD _(0 TDs)_ — *broke the parlay*", "(thread + channel) →", "graded week 7: 3 hit, 3 miss"]);
check("after the lock, a Monday tick posts no opener / board / nag (the Oct 26 bug's second path)", out, [], ["Parlay Builder is OPEN", "WEEK 7 BOARD", "legs in*"]);
const verdictPost = { ts: "1792990000.000100", bot_id: "B0", user: "U0C3B7QEC9M", text: ":checkered_flag: *Week 7 parlay: MISS* — :boom: Broken by *Title Chase*" };
const doneResults = { ts: "1792989999.000100", bot_id: "B0", user: "U0C3B7QEC9M", text: ":bar_chart: *Week 7 results* · 3 :white_check_mark: · 3 :x: · parlay *MISS*\n:white_check_mark: *Risky Business* — Vikings ML #SKOL _(IND 10-16 MIN, final)_" };
out = run("tick", "2026-10-26T14:00:00Z", w7File([doneResults, verdictPost]), { env: { ...gradeEnv, PARLAY_TEST_WEEK: "7" } });
check("grading: once the bot has called it and nothing is pending, nothing more", out, [], ["Week 7 results", "parlay: MISS"]);
// Week 10, 2026: the MISS was called at 4pm with four legs still ⏳ and the results post froze there
const frozen = { ...doneResults, text: ":bar_chart: *Week 7 results* · 1 :white_check_mark: · 1 :x: · 4 :hourglass_flowing_sand: · parlay *MISS*\n:hourglass_flowing_sand: *Risky Business* — Vikings ML #SKOL _(IND @ MIN hasn't kicked off)_" };
out = run("tick", "2026-10-26T14:00:00Z", w7File([frozen, verdictPost]), { env: { ...gradeEnv, PARLAY_TEST_WEEK: "7" } });
check("grading: after the call, a results post with ⏳ legs keeps filling in - no second verdict", out, ["chat.update", "Week 7 results* · 3 ✅ · 3 ❌"], ["parlay: MISS*"]);
const humanCall = [{ ts: "1792990000.000100", user: "UTB8NMCLQ", text: "miss" }];
out = run("tick", "2026-10-26T14:00:00Z", w7File(humanCall), { env: { ...gradeEnv, PARLAY_TEST_WEEK: "7" } });
check("grading: a manager already said miss → results posted, no second verdict", out, ["Week 7 results"], ["parlay: MISS*"]);

// ── prop prices from The Odds API (fixture files; the Week 3 slate's NYJ game) ──
{
  const oddsDir = mkdtempSync(join(tmpdir(), "odds-")); const g = slate3.events.find((e) => e.competitions[0].competitors.some((c) => c.team.abbreviation === "NYJ"));
  const home = g.competitions[0].competitors.find((c) => c.homeAway === "home").team, away = g.competitions[0].competitors.find((c) => c.homeAway === "away").team;
  writeFileSync(join(oddsDir, "events.json"), JSON.stringify([{ id: "nyj1", home_team: home.displayName, away_team: away.displayName, commence_time: g.date }]));
  writeFileSync(join(oddsDir, "event-nyj1.json"), JSON.stringify({ id: "nyj1", bookmakers: [{ key: "draftkings", markets: [{ key: "player_anytime_td", outcomes: [{ name: "Yes", description: "Garrett Wilson", price: 135 }] }] }] }));
  const oddsEnv = { PARLAY_TEST_ODDS_DIR: oddsDir, PARLAY_TEST_ODDS_KEY: "test" };
  out = run("tick", "2026-09-23T14:00:00Z", "week3-tuesday.json", { slate: true, env: oddsEnv });
  check("props: Garrett Wilson anytime TD priced from DraftKings via The Odds API, counted in the parlay price", out, ["Garrett Wilson anytime TD (+135)", "odds api GET", "2 of 4 legs priced"], ["Garrett Wilson anytime TD (n/a)"]);
  out = run("tick", "2026-09-23T14:00:00Z", "week3-tuesday.json", { slate: true });
  check("props: no key → n/a as before, no API calls", out, ["Garrett Wilson anytime TD (n/a)"], ["odds api GET"]);
}

// ── the weekly recap: the Tuesday after the lock, one channel post of what hit and what didn't ──
{
  const res = { ts: "1793035092.619539", bot_id: "B0", user: "U0C3B7QEC9M", thread_ts: "1792947149.517629", text: ":bar_chart: *Week 7 results* · 3 :white_check_mark: · 3 :x: (:boom: Title Chase &amp; Dirty Birds) · parlay *MISS*\n:boom: *Title Chase* — Derrick Henry 2+ touchdowns _(0 TDs)_ — *broke the parlay*\n:x: *Immigrants* — Gibbs anytime TD _(0 TDs)_\n:white_check_mark: *Crab Boilers* — Kyren Williams anytime td _(1 TD)_\n:white_check_mark: *The 5th Rounders* — Jared Goff, two passing touchdowns _(2 passing TDs)_\n:white_check_mark: *Risky Business* — Vikings ML #SKOL _(IND 10-16 MIN, final)_\n:boom: *Dirty Birds* — Justin Jefferson anytime TD _(0 TDs)_ — *broke the parlay*" };
  const verdict = { ts: "1793035092.808349", bot_id: "B0", user: "U0C3B7QEC9M", thread_ts: "1792947149.517629", text: ":checkered_flag: *Week 7 parlay: MISS* — :boom: Broken by *Title Chase*" };
  out = run("tick", "2026-10-27T15:00:00Z", w7File([res, verdict]), { env: { ...gradeEnv, PARLAY_TEST_WEEK: "8" } }); // Tue 11am ET
  check("Tuesday after the week: a recap goes to the channel - what hit, what missed, leaders", out, ["📊 *Week 7 recap* — 3 of 6 legs hit · parlay *MISS*", "✅ *Hit*", "• *Crab Boilers* — Kyren Williams anytime td _(1 TD)_", "❌ *Missed*", "💥 broke it", "posted week 7 recap"], ["Week 7 results*"]);
  out = run("tick", "2026-10-26T18:00:00Z", w7File([res, verdict]), { env: { ...gradeEnv, PARLAY_TEST_WEEK: "7" } }); // Mon 2pm ET - MNF still to come
  check("…but not before the week is over", out, [], ["Week 7 recap"]);
  const withRecap = JSON.parse(readFileSync(join(gw, "channel.json"), "utf8"));
  withRecap.messages.unshift({ ts: "1793124000.000100", bot_id: "B0", user: "U0C3B7QEC9M", text: ":bar_chart: *Week 7 recap* — 3 of 6 legs hit" });
  const wrf = join(tmp, "w7-recapped.json"); writeFileSync(wrf, JSON.stringify({ ...withRecap, replies: [res, verdict] }));
  out = run("tick", "2026-10-27T16:00:00Z", wrf, { env: { ...gradeEnv, PARLAY_TEST_WEEK: "8" } });
  check("…and only once", out, [], ["posted week 7 recap"]);
}

// ── a player filed under the wrong team (James Cook → LAC) is found in the right box score, not voided ──
{
  const ch = JSON.parse(readFileSync(join(gw, "channel.json"), "utf8"));
  ch.messages[0].text = ":lock: *Week 7 legs are locked* — 1/12 in.\n• *Immigrants* — Jameson Williams 2+ TDs (n/a)";
  const f = join(tmp, "w7-wrongteam.json"); writeFileSync(f, JSON.stringify({ ...ch, replies: [] }));
  const pl = join(tmp, "players-wrong.json"); writeFileSync(pl, JSON.stringify({ "jameson williams": "MIN" }));
  out = run("tick", "2026-10-26T13:00:00Z", f, { env: { ...gradeEnv, PARLAY_TEST_PLAYERS: pl, PARLAY_TEST_WEEK: "7" } });
  check("wrong team on file → searched every box, graded HIT (2 TDs), not 'didn't play'", out, ["✅ *Immigrants* — Jameson Williams 2+ TDs _(2 TDs)_"], ["didn't play"]);
}

console.log(`parlay-bot scenarios: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
