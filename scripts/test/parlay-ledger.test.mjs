// Unit tests for src/lib/server/parlayLedger.js - every team's leg record from the results posts + hand grades.
// Run: node scripts/test/parlay-ledger.test.mjs
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as L from "../../src/lib/server/parlayLedger.js";

const here = dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
const t = (name, fn) => { try { if (fn()) pass++; else { fail++; console.log(`  FAIL ${name}`); } } catch (e) { fail++; console.log(`  FAIL ${name} → ${e.message}`); } };

// as Slack stores them (shortcodes, &amp;)
const W10 = ":bar_chart: *Week 10 results* · 5 :white_check_mark: · 3 :x: (:boom: Immigrants &amp; Dirty Birds) · parlay *MISS*\n:white_check_mark: *The Maniacs* — Bengals ML _(PIT 18-38 CIN, final)_\n:white_check_mark: *Title Chase* — Chargers ML _(LAC 23-20 BAL, final)_\n:boom: *Immigrants* — Christian watson anytime TD _(0 TDs)_ — *broke the parlay*\n:white_check_mark: *Crab Boilers* — Dylan Sampson over 3.5 receptions _(4 catches)_\n:x: *The 5th Rounders* — Tee Higgins anytime td _(0 TDs)_\n:white_check_mark: *Risky Business* — Vikings ML _(MIN 30-10 GB, final)_\n:boom: *Dirty Birds* — Justin Jefferson anytime td _(0 TDs)_ — *broke the parlay*\n:white_check_mark: *C-Men* — Chiefs ML _(KC 35-13 ATL, final)_";
const W14 = ":bar_chart: *Week 14 results* · 0 :white_check_mark: · 1 :x: (:boom: Crab Boilers) · 2 :question: · parlay *MISS*\n:question: *Title Chase* — In all seriousness, Justin Jefferson 1+ reception on the 1st drive _(couldn't match it to a game)_\n:question: *Immigrants* — James cook anytime TD _(no stats for James cook (inactive?))_\n:boom: *Crab Boilers* — Xavier restrepo anytime td _(0 TDs)_ — *broke the parlay*\n_:question: = the bot can't grade it - reply *hit* or *miss* if it decides the parlay._";

const p = L.parseResultsPost(W10);
t("parse: week, 8 legs, breakers, &amp; and shortcodes", () => p.week === 10 && p.legs.length === 8 && p.legs.filter((l) => l.broke).length === 2 && p.legs.find((l) => l.team === "Immigrants").status === "miss");
t("parse: emoji spelling too", () => L.parseResultsPost("📊 *Week 3 results* · x\n✅ *A* — Bills ML _(win)_\n🚫 *B* — X TD _(didn't play)_").legs.map((l) => l.status).join() === "hit,void");
t("parse: not a results post → null", () => L.parseResultsPost("hello") === null);

const hand = JSON.parse(readFileSync(join(here, "../../static/data/parlay-ledger.json"), "utf8"))["2026"];
const led = L.buildLedger([W10, W14], hand);
t("hand grades settle the ❓ legs (Week 14: Jefferson 1st-drive catch, Cook 2 TDs)", () => led.weeks[14].find((l) => l.team === "Title Chase").status === "hit" && led.weeks[14].find((l) => l.team === "Immigrants").status === "hit");
t("hand grades add weeks with no results post (Week 2/3, before grading)", () => led.weeks[2].length === 6 && led.weeks[3].length === 7 && led.weeks[3].find((l) => l.team === "swillke").broke);
t("a hand-graded 'no number' leg stays ungraded", () => led.teams["Crab Boilers"].open >= 1);
t("team tallies", () => { const r = led.teams["Risky Business"]; return r.hit >= 3 && r.void === 1; });

const allTeams = ["The Maniacs", "Title Chase", "Immigrants", "Crab Boilers", "swillke", "Silver Bullets", "We Have The Meats", "The 5th Rounders", "TDs in Your Face", "Risky Business", "Dirty Birds", "C-Men"];
const out = L.renderLedger(led, { allTeams, season: "2026" });
t("league table: ranked, never-posted teams listed, no @mentions", () => /^📒 \*2026 leg records\*/.test(out) && /^1\. \*/m.test(out) && /Never posted a leg: .*Silver Bullets/.test(out) && !/<@/.test(out));
t("team view: week by week with icons", () => { const s = L.renderTeamLedger(led, "Crab Boilers"); return /^📒 \*Crab Boilers\* — \d+-\d+/.test(s) && /Wk 14 — Xavier restrepo anytime td _\(0 TDs\)_ 💥/.test(s); });
t("week view: hit / missed / not settled", () => { const s = L.renderWeekLedger(led, 10); return /✅ \*Hit\*/.test(s) && /❌ \*Missed\*/.test(s) && /Christian watson anytime TD _\(0 TDs\)_ 💥 broke it/.test(s); });
t("brief: one line per team with every leg", () => /Crab Boilers: \d+-\d+.*Wk14 "Xavier restrepo anytime td" miss \(0 TDs\) broke it/.test(L.ledgerBrief(led)));

// intents - Tim's actual questions
const I = (q, o = {}) => L.ledgerIntent(q, { allTeams, askerTeam: "Crab Boilers", currentWeek: 15, ...o });
t("intent: 'I want to know each persons individual betting record' → league", () => I("I want to know each persons individual betting record")?.kind === "league");
t("intent: 'Was I the best bettor?' → league", () => I("Was I the best bettor?")?.kind === "league");
t("intent: 'assume they were only betting their leg and summarize each persons results' → league", () => I("Go through each individual persons weekly bets and assume they were only betting their leg and summarize for me each persons results in this hypothetical situation")?.kind === "league");
t("intent: 'what's my record' → the asker's team; 'Title Chase record' → that team", () => I("what's my record?")?.team === "Crab Boilers" && I("what's Title Chase's record")?.team === "Title Chase");
t("intent: 'what hit in week 12' / 'what hit last week' → week", () => I("what hit in week 12?")?.week === 12 && I("what hit last week?")?.week === 14);
t("intent: 'what's our record' stays the parlay record; leg posts aren't ledger questions", () => I("what's our record") === null && I("Bills ML") === null && I("who's missing?") === null);

console.log(`parlay-ledger: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
