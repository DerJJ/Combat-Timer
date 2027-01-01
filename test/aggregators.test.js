// The session-stats aggregators (perCombatantStats() excluded - it still
// resolves names/colors from game.users, so it stays inside init()). Each
// of these used to read allSegments() (whichever session the panel has
// selected) directly; they now take a `segs` array parameter instead, so
// the exact same aggregator can be pointed at two different sessions'
// data - see the last test below for that in action.
// Run with: node --test

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  lastLiveOwnerByCombatant, effectiveOwner, npcAggregate, categoryTotals,
  disambiguatorsByCombatant, disambiguatedName,
  buildTurnSlots, ownTurnSlotsByOwner, betweenTurnStats, turnWindowStats,
  absoluteWaitStats, sessionTotalMs, countsForGM, gmTotalStats, gmRoundStats,
  roundPacingStats, funFactsStats, gmOverheadStats, bucketTimeByOwner, sessionCompareStats,
  pauseSummaryStats, campaignLogEntry,
} = require("../foundry-combat-timer.user.js");

// Minimal segment builder - only the fields a given test actually cares
// about need overriding; the rest default to "a normal player turn".
function seg(overrides) {
  return {
    id: "s", start: 0, end: 1000, trigger: "turn", combatId: "c1", round: 1,
    turnIndex: 0, combatantId: "pc1", combatantName: "Hero", actorId: "a1",
    actorType: "character", ownerId: "p1", overrideOwnerId: null,
    defeated: false, category: "player",
    ...overrides,
  };
}

test("buildTurnSlots partitions on turn/resume and absorbs everything after", () => {
  const segs = [
    seg({ id: "a", start: 0, end: 100, trigger: "turn", ownerId: "p1" }),
    seg({ id: "b", start: 100, end: 150, trigger: "pause", ownerId: "p1" }),
    seg({ id: "c", start: 150, end: 250, trigger: "turn", ownerId: null, category: "gm" }),
  ];
  const slots = buildTurnSlots(segs);
  assert.equal(slots.length, 2);
  assert.equal(slots[0].designatedOwner, "p1");
  assert.equal(slots[0].end, 150); // extended by the trailing pause
  assert.deepEqual(slots[0].segments.map((s) => s.id), ["a", "b"]);
  assert.equal(slots[1].designatedOwner, null);
  assert.deepEqual(slots[1].segments.map((s) => s.id), ["c"]);
});

test("buildTurnSlots: an 'ignore' segment breaks the current slot without joining any slot", () => {
  const segs = [
    seg({ id: "a", start: 0, end: 100, trigger: "turn" }),
    seg({ id: "b", start: 100, end: 200, trigger: "pause", category: "ignore" }),
    seg({ id: "c", start: 200, end: 300, trigger: "unpause" }), // not itself a turn-start trigger
  ];
  const slots = buildTurnSlots(segs);
  assert.equal(slots.length, 2); // the ignored gap forces a fresh slot even though "unpause" doesn't normally open one
  assert.deepEqual(slots[0].segments.map((s) => s.id), ["a"]);
  assert.deepEqual(slots[1].segments.map((s) => s.id), ["c"]);
});

test("buildTurnSlots: 'delay-resume' reattaches to the same combatant's own earlier slot, not whatever's currently open", () => {
  const segs = [
    seg({ id: "a-announce", combatantId: "pc1", ownerId: "p1", trigger: "turn", start: 0, end: 100, round: 1 }),
    seg({ id: "b-turn", combatantId: "pc2", ownerId: "p2", trigger: "turn", start: 100, end: 5000, round: 1 }),
    seg({ id: "a-resume", combatantId: "pc1", ownerId: "p1", trigger: "delay-resume", start: 5000, end: 5500, round: 1 }),
  ];
  const slots = buildTurnSlots(segs);
  assert.equal(slots.length, 2); // NOT 3 - the resume reattaches instead of opening its own slot
  assert.equal(slots[0].designatedOwner, "p1");
  assert.deepEqual(slots[0].segments.map((s) => s.id), ["a-announce", "a-resume"]); // joined p1's own slot, not p2's
  assert.equal(slots[0].end, 5500); // extended to the resume's own end
  assert.equal(slots[1].designatedOwner, "p2");
  assert.equal(slots[1].end, 5000); // p2's slot untouched by p1's resume
});

// Regression test: "backtrack" (a GM revisiting an already-finished turn,
// slower than isQuickTurnCorrection()'s window) used to reattach to the
// revisited combatant's own earlier slot. It no longer does - it opens its
// own independent slot instead (isTurnStart() includes it), since it's
// presumptively GM reorganization time (defaultCategory() defaults it to
// "gm" regardless of ownership), not a continuation of that combatant's
// turn. Reattaching used to let a slow backtrack stretch a combatant's own
// earlier slot arbitrarily far into the future - sometimes past a LATER
// turn's own start, producing a structurally nonsensical negative gap in
// betweenTurnStats().
test("buildTurnSlots: 'backtrack' opens its own independent slot, not reattached to the revisited combatant's earlier one", () => {
  const segs = [
    seg({ id: "alice-turn", combatantId: "pc-alice", ownerId: "alice", trigger: "turn", start: 0, end: 1000, round: 2 }),
    seg({ id: "bob-turn", combatantId: "pc-bob", ownerId: "bob", trigger: "turn", start: 1000, end: 4000, round: 2 }),
    // GM navigates back to Alice to fix a mistake - her own initiative never
    // changed (that classification happens in switchTurn(), not tested
    // here - buildTurnSlots() only cares about the trigger already assigned).
    seg({ id: "alice-backtrack", combatantId: "pc-alice", ownerId: "alice", category: "gm", trigger: "backtrack", start: 4000, end: 4200, round: 2 }),
  ];
  const slots = buildTurnSlots(segs);
  assert.equal(slots.length, 3); // three independent slots, not two
  assert.deepEqual(slots[0].segments.map((s) => s.id), ["alice-turn"]);
  assert.equal(slots[0].end, 1000); // alice's own earlier slot is untouched by the backtrack
  assert.deepEqual(slots[1].segments.map((s) => s.id), ["bob-turn"]);
  assert.equal(slots[1].end, 4000); // bob's slot is also untouched
  assert.equal(slots[2].designatedOwner, "alice");
  assert.deepEqual(slots[2].segments.map((s) => s.id), ["alice-backtrack"]);
});

test("buildTurnSlots: an 'ignore' gap clears pending delay reattachment, same as it breaks an ordinary slot", () => {
  const segs = [
    seg({ id: "a-announce", combatantId: "pc1", ownerId: "p1", trigger: "turn", start: 0, end: 100, round: 1 }),
    seg({ id: "gap", combatantId: "pc1", ownerId: "p1", category: "ignore", trigger: "pause", start: 100, end: 200, round: 1 }),
    seg({ id: "a-resume", combatantId: "pc1", ownerId: "p1", trigger: "delay-resume", start: 200, end: 300, round: 1 }),
  ];
  const slots = buildTurnSlots(segs);
  assert.equal(slots.length, 2); // the resume opens its OWN slot instead of reattaching across the ignored gap
  assert.deepEqual(slots[0].segments.map((s) => s.id), ["a-announce"]);
  assert.deepEqual(slots[1].segments.map((s) => s.id), ["a-resume"]);
});

// Regression test: reattachment used to be tracked in a single map cleared
// whenever "the previous segment's round differs from this one" - but a
// delay-resume segment can itself carry an EARLIER round than its
// chronological neighbors (the GM can navigate back a full round, not just
// within one - here, via an interleaved "backtrack" for a different
// combatant, which now opens its own ordinary slot rather than reattaching
// itself, but still exercises the same "a differently-rounded segment sits
// in between" scenario), which wiped out an unrelated, still-relevant
// round's entry.
test("buildTurnSlots: reattachment is keyed by round, so an interleaved segment from a different round doesn't disrupt a later round's own delay tracking", () => {
  const segs = [
    // Round 2: p1 delays.
    seg({ id: "r2-announce", combatantId: "pc1", ownerId: "p1", trigger: "turn", start: 0, end: 100, round: 2 }),
    seg({ id: "r2-other", combatantId: "pc2", ownerId: "p2", trigger: "turn", start: 100, end: 200, round: 2 }),
    // GM briefly backtracks a FULL ROUND to round 1 to fix something unrelated.
    seg({ id: "r1-backtrack", combatantId: "pc3", ownerId: "p3", category: "gm", trigger: "backtrack", start: 200, end: 250, round: 1 }),
    // p1's delayed turn resolves, still round 2.
    seg({ id: "r2-resume", combatantId: "pc1", ownerId: "p1", trigger: "delay-resume", start: 250, end: 350, round: 2 }),
  ];
  const slots = buildTurnSlots(segs);
  const p1Slot = slots.find((s) => s.designatedOwner === "p1");
  assert.deepEqual(p1Slot.segments.map((s) => s.id), ["r2-announce", "r2-resume"]);
  assert.equal(p1Slot.end, 350);
});

test("sessionTotalMs subtracts ignored time without shrinking the span otherwise", () => {
  const segs = [
    seg({ start: 0, end: 1000, category: "player" }),
    seg({ start: 1000, end: 2000, category: "ignore" }),
    seg({ start: 2000, end: 3000, category: "player" }),
  ];
  assert.equal(sessionTotalMs(segs), 2000); // 3000 span minus the 1000ms gap
  assert.equal(sessionTotalMs([]), 0);
});

test("categoryTotals sums team/setup independent of combat context", () => {
  const segs = [
    seg({ category: "team", start: 0, end: 500, combatantId: null }),
    seg({ category: "setup", start: 500, end: 800, combatantId: null }),
    seg({ category: "player", start: 800, end: 900 }),
  ];
  assert.deepEqual(categoryTotals(segs), { teamMs: 500, setupMs: 300 });
});

test("effectiveOwner: a defeated NPC's instant-skip inherits its last real owner", () => {
  const realTurn = seg({ id: "gob-turn", combatantId: "gob1", ownerId: null, overrideOwnerId: "p1", defeated: false, category: "player" });
  const instantSkip = seg({ id: "gob-skip", combatantId: "gob1", ownerId: null, overrideOwnerId: null, defeated: true, actorType: "npc", category: "gm" });
  const lastLiveOwner = lastLiveOwnerByCombatant([realTurn, instantSkip]);
  assert.equal(lastLiveOwner.get("gob1"), "p1");
  assert.equal(effectiveOwner(instantSkip, lastLiveOwner), "p1");
});

test("effectiveOwner: a manual 'gm' recategorization wins over the technical ownerId", () => {
  const s = seg({ ownerId: "p1", category: "gm", overrideOwnerId: null, defeated: false });
  assert.equal(effectiveOwner(s, new Map()), null); // category === "gm" short-circuits the ownerId branch
});

test("npcAggregate: an unclaimed monster's turn counts fully, its defeated instant-skip counts toward time but not turns", () => {
  const realTurn = seg({ id: "t1", combatantId: "gob1", ownerId: null, category: "gm", start: 0, end: 1000, defeated: false });
  const instantSkip = seg({ id: "t2", combatantId: "gob1", ownerId: null, category: "gm", start: 1000, end: 1010, defeated: true, actorType: "npc" });
  const result = npcAggregate([realTurn, instantSkip]);
  assert.equal(result.turns, 1);
  assert.equal(result.totalS, 1); // 1010ms rounds to 1s
});

test("npcAggregate excludes a manually-recategorized 'gm' segment that still has a real ownerId", () => {
  const claimed = seg({ combatantId: "pc1", ownerId: "p1", category: "gm" }); // human override, not "a monster's turn"
  assert.equal(npcAggregate([claimed]).totalS, 0);
});

test("countsForGM / gmTotalStats / gmRoundStats", () => {
  const segs = [
    seg({ combatantId: "gob1", ownerId: null, category: "gm", start: 0, end: 1000, round: 1, defeated: false }),
    seg({ combatantId: "gob1", ownerId: null, category: "gm", start: 1000, end: 1010, round: 1, defeated: true, actorType: "npc" }),
  ];
  const lastLiveOwner = lastLiveOwnerByCombatant(segs);
  assert.equal(countsForGM(segs[0], lastLiveOwner), true);
  assert.equal(countsForGM(segs[1], lastLiveOwner), true);

  const totals = gmTotalStats(segs);
  assert.equal(totals.totalMs, 1010);
  assert.equal(totals.byEntity.length, 1);
  assert.equal(totals.byEntity[0].ms, 1010);

  const rounds = gmRoundStats(segs);
  assert.equal(rounds.roundCount, 1);
  assert.equal(rounds.avgMs, 1010);
});

test("gmOverheadStats splits a genuinely unclaimed monster turn from a manual 'gm' recategorization of an owned segment", () => {
  const segs = [
    seg({ id: "mon", combatantId: "gob1", combatantName: "Goblin", ownerId: null, category: "gm", start: 0, end: 1000 }),
    seg({ id: "manual", combatantId: "pc1", combatantName: "Hero", ownerId: "p1", category: "gm", start: 1000, end: 1300 }),
  ];
  const overhead = gmOverheadStats(segs);
  assert.equal(overhead.manualMs, 300);
  assert.equal(overhead.byMonster.length, 1);
  assert.deepEqual(overhead.byMonster[0], { combatantId: "gob1", name: "Goblin", ms: 1000 });
});

test("disambiguatorsByCombatant: only a name shared by 2+ combatants gets a letter, ordered by first appearance", () => {
  const segs = [
    seg({ id: "a", combatantId: "gob2", combatantName: "Goblin", start: 500, end: 600 }), // "Goblin" seen 2nd overall (start 500) but combatantId gob2's own first sighting
    seg({ id: "b", combatantId: "gob1", combatantName: "Goblin", start: 0, end: 100 }),   // gob1's first sighting - earliest, so "A"
    seg({ id: "c", combatantId: "gob1", combatantName: "Goblin", start: 700, end: 800 }), // gob1 again - shouldn't move its letter or duplicate an entry
    seg({ id: "d", combatantId: "uniq1", combatantName: "Lone Wolf", start: 50, end: 60 }), // no collision - no letter at all
  ];
  const letters = disambiguatorsByCombatant(segs);
  assert.equal(letters.get("gob1"), "A"); // earliest start (0) among the two "Goblin" combatants
  assert.equal(letters.get("gob2"), "B");
  assert.equal(letters.has("uniq1"), false);
  assert.equal(disambiguatedName("Goblin", "gob1", letters), "Goblin A");
  assert.equal(disambiguatedName("Lone Wolf", "uniq1", letters), "Lone Wolf");
});

test("gmTotalStats and gmOverheadStats apply the SAME letters to the same combatantId, so the two reports never disagree", () => {
  const segs = [
    seg({ id: "a", combatantId: "gob1", combatantName: "Goblin", ownerId: null, category: "gm", start: 0, end: 1000 }),
    seg({ id: "b", combatantId: "gob2", combatantName: "Goblin", ownerId: null, category: "gm", start: 1000, end: 1500 }),
  ];
  const byId = (rows) => Object.fromEntries(rows.map((r) => [r.combatantId, r.name]));
  assert.deepEqual(byId(gmTotalStats(segs).byEntity), { gob1: "Goblin A", gob2: "Goblin B" });
  assert.deepEqual(byId(gmOverheadStats(segs).byMonster), { gob1: "Goblin A", gob2: "Goblin B" });
});

test("gmOverheadStats: a claimed segment (real ownerId, not manually recategorized) contributes to neither bucket", () => {
  const segs = [seg({ combatantId: "pc1", ownerId: "p1", category: "player", start: 0, end: 1000 })];
  const overhead = gmOverheadStats(segs);
  assert.equal(overhead.manualMs, 0);
  assert.equal(overhead.byMonster.length, 0);
});

test("gmRoundStats counts a quiet round (no GM time) in the denominator", () => {
  const segs = [
    seg({ combatantId: "gob1", ownerId: null, category: "gm", start: 0, end: 1000, round: 1 }),
    seg({ combatantId: "pc1", ownerId: "p1", category: "player", start: 1000, end: 2000, round: 2 }), // round 2 has no GM time at all
  ];
  const rounds = gmRoundStats(segs);
  assert.equal(rounds.roundCount, 2);
  assert.equal(rounds.avgMs, 500); // 1000ms of GM time averaged over 2 rounds
});

// A small multi-round scenario shared by the next few tests: p1 takes two
// turns (round 1 and round 2) with a monster's turn in between.
function twoRoundScenario() {
  return [
    seg({ id: "t1", combatantId: "pc1", ownerId: "p1", category: "player", trigger: "turn", start: 0, end: 1000, round: 1 }),
    seg({ id: "t2", combatantId: "gob1", ownerId: null, category: "gm", trigger: "turn", start: 1000, end: 2000, round: 1 }),
    seg({ id: "t3", combatantId: "pc1", ownerId: "p1", category: "player", trigger: "turn", start: 2000, end: 3500, round: 2 }),
  ];
}

test("betweenTurnStats: the gap between a player's own consecutive turns excludes anyone else's turn in between", () => {
  const gaps = betweenTurnStats(twoRoundScenario());
  const p1 = gaps.get("p1");
  assert.equal(p1.count, 1);
  assert.equal(p1.avgMs, 1000); // t3 starts at 2000, t1 ended at 1000
});

test("turnWindowStats: windows partition the player's whole credited timeline with no gaps or overlaps", () => {
  const segs = twoRoundScenario();
  const windows = turnWindowStats(segs).get("p1");
  assert.equal(windows.windows.length, 2);
  const sumMs = windows.windows.reduce((sum, w) => sum + w.ms, 0);
  // Documented invariant: this sum always equals perCombatantStats()'s
  // totalMs for the same player - verified directly here without needing
  // perCombatantStats() itself (which requires game.users to resolve names).
  const p1CreditedMs = segs
    .filter((s) => effectiveOwner(s, lastLiveOwnerByCombatant(segs)) === "p1")
    .reduce((sum, s) => sum + (s.end - s.start), 0);
  assert.equal(sumMs, p1CreditedMs);
  assert.equal(sumMs, 2500);
  assert.equal(windows.avgMs, 1250);
});

test("absoluteWaitStats: wait is session span minus a player's own active time", () => {
  const segs = twoRoundScenario();
  const wait = absoluteWaitStats(segs);
  // Span 0-3500 (3500ms); p1 active for t1 (1000) + t3 (1500) = 2500ms.
  assert.equal(wait.get("p1"), 1000);
  assert.equal(wait.has(null), false); // the unclaimed monster's turn never gets a wait entry
});

test("ownTurnSlotsByOwner only counts a player's own real turn-opening slots", () => {
  const { byOwner, spanStart, spanEnd } = ownTurnSlotsByOwner(twoRoundScenario());
  assert.equal(byOwner.get("p1").length, 2);
  assert.equal(byOwner.has(null), false); // the GM/monster slot has no designatedOwner
  assert.equal(spanStart, 0);
  assert.equal(spanEnd, 3500);
});

// Real-world case: the round's opening "turn" segment (a few idle seconds
// before anyone reacts) gets manually recategorized to "team"/"setup"
// along with the pause that follows it, e.g. for a whole-table huddle at
// the top of a round - the player's actual turn only really starts at the
// "unpause". The slot's first segment is no longer "player", but the
// player's own decision-time still shows up later in the same slot.
test("ownTurnSlotsByOwner still counts a slot whose OPENER was recategorized away, as long as a later segment in it is still the owner's own 'player' time", () => {
  const segs = [
    seg({ id: "t1", trigger: "turn", combatantId: "pc1", ownerId: "p1", category: "team", start: 0, end: 2000 }),
    seg({ id: "pause1", trigger: "pause", combatantId: "pc1", ownerId: "p1", category: "team", start: 2000, end: 30_000 }),
    seg({ id: "unpause1", trigger: "unpause", combatantId: "pc1", ownerId: "p1", category: "player", start: 30_000, end: 45_000 }),
  ];
  const { byOwner } = ownTurnSlotsByOwner(segs);
  assert.equal(byOwner.get("p1").length, 1); // still counted, not dropped
  assert.equal(byOwner.get("p1")[0].segments[0].id, "t1"); // the slot itself is unchanged - still opens at the "team"-tagged segment
});

test("ownTurnSlotsByOwner still excludes a 'backtrack' slot that was never manually recategorized to 'player'", () => {
  const segs = [
    seg({ id: "t1", trigger: "turn", combatantId: "pc1", ownerId: "p1", category: "player", start: 0, end: 1000 }),
    seg({ id: "bt1", trigger: "backtrack", combatantId: "pc1", ownerId: "p1", category: "gm", start: 1000, end: 2000 }),
  ];
  const { byOwner } = ownTurnSlotsByOwner(segs);
  assert.equal(byOwner.get("p1").length, 1); // only the genuine "t1" turn counts, not the untouched "backtrack"
});

test("roundPacingStats buckets by round then owner, using the sentinel keys for GM/Team/Setup", () => {
  const segs = [
    ...twoRoundScenario(), // p1 turn (round 1), gob1 unclaimed turn (round 1), p1 turn (round 2)
    seg({ id: "team1", combatantId: null, ownerId: null, category: "team", start: 3500, end: 4000, round: 2 }),
    seg({ id: "setup1", combatantId: null, ownerId: null, category: "setup", start: 4000, end: 4200, round: 2 }),
  ];
  const rounds = roundPacingStats(segs);
  assert.deepEqual(rounds.map((r) => r.round), [1, 2]); // ascending, no duplicates

  const round1 = rounds[0].byKey;
  assert.equal(round1.get("p1"), 1000); // t1
  assert.equal(round1.get("gm"), 1000); // t2, unclaimed monster turn

  const round2 = rounds[1].byKey;
  assert.equal(round2.get("p1"), 1500); // t3
  assert.equal(round2.get("team"), 500);
  assert.equal(round2.get("setup"), 200);
});

test("roundPacingStats skips segments with no round recorded, and a manual 'gm' recategorization still lands in the 'gm' bucket", () => {
  const segs = [
    seg({ id: "noRound", combatantId: "pc1", ownerId: "p1", category: "player", round: null, start: 0, end: 999999 }),
    seg({ id: "override", combatantId: "pc1", ownerId: "p1", category: "gm", overrideOwnerId: null, round: 1, start: 0, end: 500 }),
  ];
  const rounds = roundPacingStats(segs);
  assert.equal(rounds.length, 1); // the no-round segment contributes nothing
  assert.equal(rounds[0].byKey.get("gm"), 500); // effectiveOwner() is null for a manual "gm" override -> countsForGM() bucket, not p1
  assert.equal(rounds[0].byKey.has("p1"), false);
});

test("bucketTimeByOwner buckets by owner and the gm/team/setup sentinel keys", () => {
  const segs = [
    seg({ id: "p", combatantId: "pc1", ownerId: "p1", category: "player", start: 0, end: 1000 }),
    seg({ id: "g", combatantId: "gob1", ownerId: null, category: "gm", start: 1000, end: 1500 }),
    seg({ id: "t", combatantId: null, ownerId: null, category: "team", start: 1500, end: 1800 }),
    seg({ id: "s", combatantId: null, ownerId: null, category: "setup", start: 1800, end: 1900 }),
  ];
  const bucket = bucketTimeByOwner(segs, lastLiveOwnerByCombatant(segs));
  assert.equal(bucket.get("p1"), 1000);
  assert.equal(bucket.get("gm"), 500);
  assert.equal(bucket.get("team"), 300);
  assert.equal(bucket.get("setup"), 100);
});

test("sessionCompareStats: totalMs and byKey are computed independently per session", () => {
  const sessionA = twoRoundScenario(); // p1: 2500ms across two turns; gob1: 1000ms unclaimed
  const sessionB = [
    seg({ id: "u1", combatantId: "pc2", ownerId: "p2", category: "player", trigger: "turn", start: 0, end: 5000, round: 1 }),
  ];
  const stats = sessionCompareStats([{ id: "a", segs: sessionA }, { id: "b", segs: sessionB }]);
  assert.equal(stats[0].id, "a");
  assert.equal(stats[0].totalMs, sessionTotalMs(sessionA));
  assert.equal(stats[0].byKey.get("p1"), 2500);
  assert.equal(stats[0].byKey.get("gm"), 1000);
  assert.equal(stats[1].id, "b");
  assert.equal(stats[1].totalMs, 5000);
  assert.equal(stats[1].byKey.get("p2"), 5000);
});

test("funFactsStats: longest/shortest turn, slowest average, and longest wait come from the players' own turn slots", () => {
  const facts = funFactsStats(twoRoundScenario());
  assert.deepEqual(facts.longestTurn, { ownerId: "p1", ms: 1500 }); // t3
  assert.deepEqual(facts.shortestTurn, { ownerId: "p1", ms: 1000 }); // t1
  assert.equal(facts.slowestAvg.ownerId, "p1");
  assert.equal(facts.slowestAvg.avgMs, 1250); // same figure turnWindowStats()'s own test documents for this scenario
  assert.equal(facts.longestWait.ownerId, "p1");
  assert.equal(facts.longestWait.ms, 1000); // matches absoluteWaitStats()'s own test for this scenario
  assert.equal(facts.avgWaitMs, 1000); // only one player this session
  assert.equal(facts.quickestReaction, null); // gob1's turn (t2) is unclaimed - no out-of-turn credit anywhere here
  assert.equal(facts.mostReactions, null);
});

// Regression test: longest/shortest turn used to sum every category-eligible
// segment in a slot regardless of who it's actually credited to - so a
// segment reassigned to a DIFFERENT player mid-turn (still category
// "player", still chronologically inside the original owner's slot) would
// inflate the original owner's turn length with time that isn't really
// theirs (it's the reassigned player's own out-of-turn credit instead).
test("funFactsStats: a segment reassigned to a different player within a slot doesn't count toward the slot owner's longest/shortest turn", () => {
  const segs = [
    seg({ id: "p1-turn", combatantId: "pc1", ownerId: "p1", trigger: "turn", start: 0, end: 1000, round: 1 }),
    // Split off mid-turn and reassigned to p2 (e.g. an Attack of
    // Opportunity) - still nested inside p1's own turn slot chronologically.
    seg({ id: "aoo-to-p2", combatantId: "pc1", ownerId: "p1", overrideOwnerId: "p2", trigger: "split", start: 1000, end: 6000, round: 1 }),
  ];
  const facts = funFactsStats(segs);
  // p1's real turn is only the first 1000ms - the 5000ms reassigned to p2
  // must not count toward p1's longest/shortest turn just because it
  // happened inside p1's own slot.
  assert.deepEqual(facts.longestTurn, { ownerId: "p1", ms: 1000 });
  assert.deepEqual(facts.shortestTurn, { ownerId: "p1", ms: 1000 });
});

// A monster's turn with three sub-segments reassigned to two different
// players (genuine out-of-turn "reactions"), plus a defeated NPC's
// instant-skip redirected from its own earlier (non-defeated) turn - which
// must NOT count as a reaction despite technically being out-of-turn credit.
function reactionScenario() {
  return [
    seg({ id: "p1-turn", combatantId: "pc1", ownerId: "p1", category: "player", trigger: "turn", start: 0, end: 1000, round: 1 }),
    seg({ id: "mon-open", combatantId: "gob1", ownerId: null, category: "gm", trigger: "turn", start: 1000, end: 1100, round: 1 }),
    seg({ id: "reaction-p2-a", combatantId: "pc2", ownerId: null, overrideOwnerId: "p2", category: "player", trigger: "pause", start: 1100, end: 1150, round: 1 }), // 50ms
    seg({ id: "reaction-p2-b", combatantId: "pc2", ownerId: null, overrideOwnerId: "p2", category: "player", trigger: "unpause", start: 1150, end: 1170, round: 1 }), // 20ms - quickest
    seg({ id: "reaction-p3", combatantId: "pc3", ownerId: null, overrideOwnerId: "p3", category: "player", trigger: "pause", start: 1170, end: 1250, round: 1 }), // 80ms
    // gob2's own (non-defeated) turn, manually handed to p1 in full - also a genuine reaction.
    seg({ id: "gob2-real", combatantId: "gob2", ownerId: null, overrideOwnerId: "p1", category: "player", trigger: "turn", start: 1250, end: 1300, round: 1, defeated: false, actorType: "npc" }), // 50ms
    // gob2 dies; its instant-skip redirects to p1 (its last real owner) via effectiveOwner(), but isRealTurn() excludes it from ever counting as a reaction.
    seg({ id: "gob2-skip", combatantId: "gob2", ownerId: null, overrideOwnerId: null, category: "gm", trigger: "turn", start: 1300, end: 1301, round: 1, defeated: true, actorType: "npc" }),
  ];
}

test("funFactsStats: quickest/most reactions count genuine out-of-turn credit, excluding a defeated NPC's instant-skip", () => {
  const facts = funFactsStats(reactionScenario());
  assert.equal(facts.quickestReaction.ownerId, "p2");
  assert.equal(facts.quickestReaction.ms, 20);
  assert.equal(facts.mostReactions.ownerId, "p2");
  assert.equal(facts.mostReactions.count, 2); // p1 and p3 each have exactly 1 - the instant-skip does not bump p1 to 2
});

test("pauseSummaryStats totals paused time/count regardless of category, and finds the longest", () => {
  const segs = [
    seg({ id: "p1", trigger: "pause", category: "player", combatantName: "Aria", round: 1, start: 0, end: 3000 }),
    seg({ id: "p2", trigger: "pause", category: "setup", combatantName: "Boro", round: 2, start: 3000, end: 8000 }),
    seg({ id: "turn", trigger: "turn", category: "player", start: 8000, end: 9000 }), // not a pause - excluded
  ];
  const stats = pauseSummaryStats(segs);
  assert.equal(stats.count, 2);
  assert.equal(stats.totalMs, 8000);
  assert.equal(stats.avgMs, 4000);
  assert.deepEqual(stats.longest, { ms: 5000, combatantName: "Boro", round: 2 });
});

test("pauseSummaryStats excludes 'ignore'-category pauses (a wall-clock gap, not a real pause)", () => {
  const segs = [
    seg({ id: "real", trigger: "pause", category: "player", combatantName: "Aria", round: 1, start: 0, end: 3000 }),
    seg({ id: "gap", trigger: "pause", category: "ignore", combatantName: "Aria", round: 1, start: 3000, end: 999999999 }),
  ];
  const stats = pauseSummaryStats(segs);
  assert.equal(stats.count, 1);
  assert.equal(stats.totalMs, 3000);
  assert.equal(stats.longest.ms, 3000);
});

test("pauseSummaryStats: no pauses at all", () => {
  const stats = pauseSummaryStats([seg({ trigger: "turn" })]);
  assert.equal(stats.count, 0);
  assert.equal(stats.totalMs, 0);
  assert.equal(stats.longest, null);
});

test("campaignLogEntry reduces perCombatantStats() output into the campaign log's tiny shape", () => {
  const perCombatantEntries = [
    { id: "p1", totalMs: 3000, turnCount: 3 },
    { id: "p2", totalMs: 1000, turnCount: 1 },
  ];
  const entry = campaignLogEntry(12345, 5000, 2, perCombatantEntries);
  assert.equal(entry.endedAt, 12345);
  assert.equal(entry.totalMs, 5000);
  assert.equal(entry.roundCount, 2);
  assert.deepEqual(entry.perOwnerMs, { p1: 3000, p2: 1000 });
  assert.equal(entry.avgTurnMs, 1000); // (3000+1000) / (3+1) = 1000, weighted across everyone
  assert.equal(entry.avgRoundMs, 2500); // 5000 / 2
});

test("campaignLogEntry: no turns or no rounds never divides by zero", () => {
  const entry = campaignLogEntry(0, 0, 0, []);
  assert.equal(entry.avgTurnMs, 0);
  assert.equal(entry.avgRoundMs, 0);
  assert.deepEqual(entry.perOwnerMs, {});
});

test("session comparison: the same aggregator applied to two independent sessions never mixes their data", () => {
  const sessionA = twoRoundScenario();
  const sessionB = [
    seg({ id: "u1", combatantId: "pc2", ownerId: "p2", category: "player", trigger: "turn", start: 0, end: 5000, round: 1 }),
  ];
  const totalA = sessionTotalMs(sessionA);
  const totalB = sessionTotalMs(sessionB);
  assert.equal(totalA, 3500);
  assert.equal(totalB, 5000);
  // Calling it on A again afterward gives the same result back - no shared
  // mutable state leaking between calls (there isn't any; both aggregators
  // are pure functions of the array they're handed).
  assert.equal(sessionTotalMs(sessionA), totalA);
});
