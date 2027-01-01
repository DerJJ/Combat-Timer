// ==UserScript==
// @name         Foundry VTT Combat Timer
// @namespace    https://local.private/
// @version      0.3.1
// @author       DerJJ/Umek
// @description  Persistent, segmented combat time tracking with an adjustable archived-session history plus a long-term campaign log, automatic new session on combat start, dummy data button, Player/GM/Team/Setup/Ignore categorization with manual reassignment, player/GM colors, JSON export/import, and eight self-roll chat reports (bar chart, player list, round pacing, fun facts, GM overhead, recent combats, pauses, campaign trend) for dnd5e & pf2e
// @match        *://*/game
// @grant        none
// @run-at       document-idle
// @downloadURL  https://raw.githubusercontent.com/DerJJ/Combat-Timer/main/foundry-combat-timer.user.js
// @updateURL    https://raw.githubusercontent.com/DerJJ/Combat-Timer/main/foundry-combat-timer.user.js
// @supportURL   https://github.com/DerJJ/Combat-Timer/issues
// @icon         https://raw.githubusercontent.com/DerJJ/Combat-Timer/main/icon.webp
// ==/UserScript==
// Matches the game page of any Foundry server. Only a server with a route prefix
// (e.g. https://example.com/foundry/game) needs its own @match line or user match.

(function () {
  'use strict';

  // ---- Pure helpers ---------------------------------------------------------
  // Stateless functions with no dependency on Foundry globals (game/Hooks/
  // document) or on init()'s closure state below - kept at this outer scope
  // specifically so the module.exports guard at the end of this file can
  // reach them. init() still closes over them exactly the way it always did
  // (lexical scoping doesn't care how many levels shallower they live), so
  // moving them here changes nothing about how the panel behaves - it only
  // makes them reachable by `node --test` against this exact file, with no
  // build step and no second copy to drift out of sync. See the bottom of
  // this file for what's actually exported.

  function formatDuration(totalSeconds) {
    const s = Math.max(0, Math.round(totalSeconds));
    const m = Math.floor(s / 60);
    const sec = s % 60;
    return m > 0 ? `${m}m${String(sec).padStart(2, "0")}s` : `${sec}s`;
  }
  // 24h regardless of locale: the column is ~40px wide and a locale that
  // renders "09:30 PM" pushes the name column into an ellipsis.
  function formatClock(ts) {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  // Archived sessions are labeled by when the combat STARTED (not ended) -
  // includes the date since, unlike formatClock()'s HH:MM, this has to stay
  // unambiguous across a list that can span weeks or months.
  function formatArchiveLabel(ts) {
    const d = new Date(ts);
    return `${d.toLocaleString(undefined, { month: "short" })} ${d.getDate()}, ${formatClock(ts)}`;
  }
  // Every name interpolated into innerHTML/ChatMessage content goes through
  // this first - names come from token/actor/user names, which anyone with
  // rename permission controls, and chat content can be seen by other
  // clients after "Reveal to Everyone".
  function escapeHtml(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // Shared by darkenHex() and relLuminance() - parses "#rrggbb" (or
  // "rrggbb") into [r, g, b] ints, or null if it doesn't match.
  function parseHexRgb(hex) {
    const m = /^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(hex ?? "");
    return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : null;
  }
  // Scales each RGB channel by `factor` (1 = unchanged, <1 = darker).
  // Computed as real hex values rather than a CSS filter, since a filter is
  // easier for an aggressive Foundry/system theme to override, and hard
  // constraint #2 wants every color fully inline and self-contained.
  function darkenHex(hex, factor) {
    const rgb = parseHexRgb(hex);
    if (!rgb) return hex;
    const scale = (c) => Math.round(c * factor).toString(16).padStart(2, "0");
    return `#${rgb.map(scale).join("")}`;
  }
  // WCAG relative luminance, used to decide whether a label drawn ON a fill
  // should be dark or light. The bar segments are shaded down to 45% of the
  // base color, so a single hardcoded label color is unreadable on roughly
  // half of them.
  function relLuminance(hex) {
    const rgb = parseHexRgb(hex);
    if (!rgb) return 0.5;
    const lin = rgb.map((c8) => {
      const c = c8 / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  }
  function labelColorOn(hex) {
    return relLuminance(hex) > 0.3 ? "rgba(0,0,0,0.62)" : "rgba(255,255,255,0.85)";
  }
  // Deterministic fallback color for an owner id that doesn't resolve to a
  // real, currently-known Foundry user - a synthetic dummy-data id, or a
  // real id from an imported session that isn't in this world's roster.
  // Hashing the id itself keeps the color stable across renders and reloads
  // with no state to persist.
  function hashToHex(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) hash = (hash * 31 + str.charCodeAt(i)) | 0;
    const hue = Math.abs(hash) % 360;
    return hslToHex(hue, 55, 55);
  }
  function hslToHex(h, s, l) {
    s /= 100; l /= 100;
    const k = (n) => (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    const toHex = (n) => Math.round(f(n) * 255).toString(16).padStart(2, "0");
    return `#${toHex(0)}${toHex(8)}${toHex(4)}`;
  }
  function pct(part, whole) {
    return whole > 0 ? Math.round((part / whole) * 100) : 0;
  }

  // dnd5e/pf2e-specific: the Actor "type" value that means "a real player
  // character", as opposed to an NPC/summon - ownership alone can't tell
  // them apart, since a player-owned summon still has an NPC-shaped actor.
  const PC_ACTOR_TYPE = "character";
  function isPcActorType(actorType) {
    return actorType === PC_ACTOR_TYPE;
  }
  // Single source of truth for "does this segment have real combat context
  // at all" - used by every aggregate in init() below.
  function hasCombatContext(seg) {
    return !!seg.combatantId;
  }
  function resolvedOwner(seg) {
    return seg.overrideOwnerId ?? seg.ownerId ?? null;
  }
  function isPlayerControlled(seg) {
    return resolvedOwner(seg) !== null;
  }
  // A defeated PC still gets a real turn (death saves etc. are genuine
  // activity); a defeated NPC's turn is an instant skip - nobody actually
  // decided anything, so it never counts as "a turn" for averaging,
  // regardless of who its time ends up credited to (see effectiveOwner()).
  function isRealTurn(seg) {
    return hasCombatContext(seg) && (!seg.defeated || isPcActorType(seg.actorType));
  }
  // "backtrack" (see switchTurn()) opens its own genuine slot here, same as
  // a plain turn - it no longer reattaches to the revisited combatant's own
  // earlier slot (that would extend that slot's end arbitrarily far into
  // the future, which could push it past a LATER turn's own start and
  // produce a nonsensical negative gap in betweenTurnStats()). It's
  // presumptively GM reorganization time, not anyone's personal turn -
  // defaultCategory() defaults it to "gm" regardless of ownership, which is
  // what actually keeps it out of turnCount/personal stats by default
  // (perCombatantStats()'s turnCount only counts a "player"-category
  // opener) - a human who recognizes real decision-making happened during
  // one can still recategorize it to "Player" via the normal picker, and it
  // becomes a genuine, correctly-credited extra turn for them.
  function isTurnStart(seg) {
    return seg.trigger === "turn" || seg.trigger === "resume" || seg.trigger === "backtrack";
  }
  // Segments that should still open their own fresh row/group in the
  // segment LIST even though they don't open a fresh turn SLOT for stats
  // purposes. A "delay-resume" segment (see switchTurn()) happens far away
  // in time from the announce-delay turn it's actually completing - other
  // combatants' turns ran in between - so visually absorbing it into
  // whatever's currently open would misattribute it entirely; it needs its
  // own row (buildTurnSlots() is what reattaches it to the right slot for
  // stats - see there for why display and stats grouping deliberately
  // diverge here).
  function opensDisplayGroup(seg) {
    return isTurnStart(seg) || seg.trigger === "delay-resume";
  }
  function segMs(seg) {
    return (seg.end ?? Date.now()) - seg.start;
  }

  // A GM and a player both clicking "next turn" within a moment of each
  // other skips a combatant entirely, and the GM usually catches and
  // reverts it within a few seconds - landing back on that combatant would
  // otherwise classify as "backtrack" (see switchTurn()), with its own
  // segment, its own row in the list, its own reattachment bookkeeping, for
  // something that was never really a second turn at all. True only when
  // nothing was genuinely reordered (initiative unchanged - a real PF2e
  // reorder, defeat or Delay, always changes it) AND the whole episode
  // started less than `thresholdMs` ago. A slower revisit, or one where the
  // combatant WAS actually reordered, still goes through the normal
  // "backtrack"/"delay-resume" classification untouched - only a fast,
  // nothing-actually-changed revisit is treated as pure noise.
  function isQuickTurnCorrection(priorThisRound, newInitiative, nowMs, thresholdMs) {
    return !!priorThisRound
      && priorThisRound.initiative === newInitiative
      && (nowMs - priorThisRound.start) < thresholdMs;
  }

  // Same "nothing was genuinely reordered" signal as isQuickTurnCorrection(),
  // for the wider window past it where the correction still gets folded away
  // by default - just recoverably (switchTurn() shows an Undo toast) instead
  // of discarded outright. `foldThresholdMs` is the same value passed to
  // isQuickTurnCorrection() - this only applies once that's already false,
  // i.e. strictly the [foldThresholdMs, softFoldThresholdMs) window.
  function isSoftTurnCorrection(priorThisRound, newInitiative, nowMs, foldThresholdMs, softFoldThresholdMs) {
    if (!priorThisRound || priorThisRound.initiative !== newInitiative) return false;
    const elapsed = nowMs - priorThisRound.start;
    return elapsed >= foldThresholdMs && elapsed < softFoldThresholdMs;
  }

  // Floor for any manual time-editing operation (boundary trade, a
  // timeline-carved segment, or a merge - see the segment-list's "⋯"
  // control and its cut/merge timeline) - neither side of a trade, a newly
  // carved-off segment, nor a merge partner, is ever allowed to shrink
  // below this.
  const MIN_SEGMENT_MS = 1000;
  // A segment can only be retroactively split if BOTH resulting pieces can
  // meet MIN_SEGMENT_MS - i.e. it needs to be at least twice that long.
  // Still exported/tested as a pure predicate (see the module.exports block
  // at the end of this file) even though the segment list itself no longer
  // gates a dedicated chip on it directly - the same floor is what makes a
  // timeline click/drag fail gracefully (via insertRetroactiveSplit()'s own
  // internal clamp) rather than silently producing a sub-1s sliver.
  function canRetroSplit(seg) {
    return seg.end != null && segMs(seg) >= 2 * MIN_SEGMENT_MS;
  }

  const SETUP_PAUSE_THRESHOLD_MS = 5000; // a pause right after a short prior segment is likely a round-boundary pause, not a mid-decision one - default; user-adjustable via ui.setupPauseThresholdMs (see Settings)
  // Setup defaults to GM-owned segments only - a segment with a player
  // owner never AUTOMATICALLY defaults to, or inherits, "setup" here. A
  // human can still manually apply it to any segment via categoryPickerHTML().
  function defaultCategory(trigger, prevSegment, ownerId, threshold = SETUP_PAUSE_THRESHOLD_MS) {
    if (trigger === "pause") {
      const gmOwned = !ownerId;
      const prevDur = prevSegment ? segMs(prevSegment) : Infinity;
      if (gmOwned && prevDur < threshold) return "setup";
      // "ignore" is manual-only - a live pause is real time and must never
      // silently inherit it from the segment before.
      if (prevSegment && prevSegment.category !== "ignore" && (gmOwned || prevSegment.category !== "setup")) {
        return prevSegment.category;
      }
      return gmOwned ? "setup" : "player";
    }
    // A backward move slow enough that isQuickTurnCorrection() didn't
    // already discard it outright is presumptively the GM taking real time
    // to reorganize the tracker, not that combatant's own decision-time -
    // defaults to "gm" regardless of ownership (unlike every other trigger,
    // where an owned combatant defaults to "player"), which is what keeps
    // it out of turnCount/personal stats by default even though it's a
    // genuine isTurnStart() slot of its own. Still just a default - a human
    // who recognizes real activity happened can recategorize it to
    // "Player" via the normal picker, same as any other segment.
    if (trigger === "backtrack") return "gm";
    // A genuinely unowned combatant's own turn is the GM's by default - not
    // "player" - so the category chip reads correctly the moment a
    // monster's turn starts (see effectiveOwner()/countsForGM() in init()).
    return ownerId ? "player" : "gm";
  }

  const MAX_BAR_ENTITIES = 4; // per-entity stack cap in the chat bar chart
  // Orders a list of per-entity items so the "primary" one (a player's own
  // PC, found via isPrimary) ends up last/rightmost in full color, with
  // every other entity trailing to its left in progressively darker shades
  // of the same base color, in their original (turn-order) sequence. With
  // no primary match (e.g. the GM's monsters), the last item in original
  // order anchors instead, so "rightmost = brightest" holds everywhere.
  function orderAndShade(items, isPrimary) {
    if (!items.length) return [];
    const primaryIdx = items.findIndex(isPrimary);
    const primary = primaryIdx >= 0 ? items[primaryIdx] : items[items.length - 1];
    const ordered = [...items.filter((it) => it !== primary), primary];
    // Raised from 0.45 to 0.6 by request, applying to every caller - most
    // relevant to buildGmBarSegments() now that it no longer runs through
    // capEntities() (monsters are never merged away), so a bar can
    // legitimately carry many entities; keeping the darkest one closer to
    // full brightness leaves more of the range usable instead of crushing
    // most entities toward a muddy, hard-to-tell-apart floor. Still-capped
    // callers (buildPlayerBarRows(), buildGmOverheadContent()) trade a
    // little contrast for the same reason, on the same explicit ask.
    const minShade = 0.6;
    return ordered.map((item, i) => ({
      item,
      shade: ordered.length <= 1 ? 1 : minShade + (1 - minShade) * (i / (ordered.length - 1)),
    }));
  }
  // Caps how many entities a single bar splits into. orderAndShade() spreads
  // shades from minShade to 1.0 across however many items it gets - past
  // four or five, neighbouring shades differ by so little that the bar
  // reads as one smear, and minLabelPct suppresses most of the labels
  // anyway. Everything
  // past the cap is merged into a single "+N more" item placed first, so it
  // takes the darkest shade at the far left and the named entities keep the
  // bright end. Sums every numeric field the two callers use.
  function capEntities(items, valueOf, isPrimary, max = MAX_BAR_ENTITIES) {
    if (items.length <= max) return items;
    const primaryIdx = items.findIndex(isPrimary);
    const primary = primaryIdx >= 0 ? items[primaryIdx] : items[items.length - 1];
    const others = items.filter((it) => it !== primary);
    const ranked = [...others].sort((a, b) => valueOf(b) - valueOf(a));
    // max - 2, not max - 1: the merged "+N more" item occupies one of the
    // slices too, and the primary always keeps its own.
    const keep = new Set(ranked.slice(0, Math.max(0, max - 2)));
    const merged = ranked.slice(Math.max(0, max - 2));
    const sum = (field) => merged.reduce((total, it) => total + (it[field] ?? 0), 0);
    const mergedItem = {
      combatantId: "__more__",
      name: `+${merged.length} more`,
      mergedNames: merged.map((it) => it.name), // for the merged slice's tooltip
      actorType: null,
      ms: sum("ms"),
      inTurnMs: sum("inTurnMs"),
      outOfTurnMs: sum("outOfTurnMs"),
      pausedMs: sum("pausedMs"),
      turnCount: sum("turnCount"),
    };
    // Kept entities stay in their original (turn-order) sequence.
    return [mergedItem, ...items.filter((it) => it === primary || keep.has(it))];
  }
  // An entity with no inTurnMs of its own under this owner never had a
  // genuine designated turn - it's only present because some of its time
  // was redirected here (e.g. an Attack of Opportunity) - so it gets folded
  // into the primary entity instead of standing out as its own shaded
  // segment. If NO entity has any inTurnMs, nothing is merged - there's no
  // genuine "owner entity" to fold into.
  function mergeAlienEntities(byEntity, isPrimary) {
    if (!byEntity.some((en) => en.inTurnMs > 0)) return byEntity;
    const primaryIdx = byEntity.findIndex(isPrimary);
    const primary = primaryIdx >= 0 ? byEntity[primaryIdx] : byEntity.find((en) => en.inTurnMs > 0);
    const merged = { ...primary };
    for (const en of byEntity) {
      if (en === primary || en.inTurnMs > 0) continue;
      merged.outOfTurnMs += en.outOfTurnMs;
      merged.pausedMs += en.pausedMs;
      merged.turnCount += en.turnCount;
    }
    return byEntity.filter((en) => en === primary || en.inTurnMs > 0).map((en) => en === primary ? merged : en);
  }

  // Standard normal via Box-Muller, then rescaled to (mean, stdDev).
  function gaussianRandom(mean, stdDev) {
    let u = 0, v = 0;
    while (u === 0) u = Math.random(); // avoid log(0)
    while (v === 0) v = Math.random();
    const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    return mean + z * stdDev;
  }
  // Gaussian duration within [minMs, maxMs]: mean at the range's center,
  // stdDev = range/6 so ~99.7% of draws land inside on their own; clamped
  // at the edges to catch the rare outlier from the Box-Muller tail.
  function randomGaussianDurationMs(minMs, maxMs) {
    const mean = (minMs + maxMs) / 2;
    const stdDev = (maxMs - minMs) / 6;
    const val = gaussianRandom(mean, stdDev);
    return Math.round(Math.min(maxMs, Math.max(minMs, val)));
  }

  // ---- Pure session-stats aggregators ----------------------------------
  // Every one of these used to read allSegments() (init()'s own "whichever
  // session is currently selected" accessor) directly. They now take the
  // segment list as a `segs` parameter instead - same result for every
  // existing call site (which all just pass allSegments()), but it also
  // means the exact same aggregator can be called twice with two different
  // sessions' segments (e.g. a future session-over-session comparison
  // report) instead of only ever being able to see whatever's selected in
  // the panel right now. Left out of this group: perCombatantStats() (still
  // inside init() - it resolves ownerName()/getCombatantColor() from
  // game.users, so it can't be fully closure-free) and getCombatPlayers()
  // (a live-roster UI helper, not a session-stats aggregator).

  // For each combatantId, who resolvedOwner() credited its most recent real
  // (non-instant-skip) turn to. Recomputed fresh every call - not cached -
  // so it always reflects the latest known ownership, including a manual
  // reassignment made after the fact via the player picker.
  function lastLiveOwnerByCombatant(segs) {
    const map = new Map();
    for (const seg of segs) {
      if (isRealTurn(seg)) map.set(seg.combatantId, resolvedOwner(seg));
    }
    return map;
  }
  // Like resolvedOwner(), but with two differences. First, a defeated
  // NPC's instant-skip inherits whoever owned its last real turn (possibly
  // nobody, i.e. the GM/Monsters bucket) instead of always reading as
  // unclaimed - this is what stops that time from silently vanishing from
  // every total. Second, a manual "gm" recategorization always wins over
  // the segment's own technical ownerId - that's the entire point of
  // flagging a player's own turn as "this was really the GM's time, not
  // theirs" (defaultCategory() only ever hands out "gm" on its own to an
  // already-unowned combatant, so ownerId is only non-null here when a
  // human explicitly overrode a segment that technically belonged to
  // someone) - without this, ignoring the override would just resolve
  // straight back to that same player via ownerId, undoing the whole
  // recategorization. A genuinely unowned "gm" segment (ownerId already
  // null) falls through to the same defeated-redirect check as any other
  // unclaimed segment, so that mechanism keeps working unchanged.
  function effectiveOwner(seg, lastLiveOwner) {
    if (seg.overrideOwnerId) return seg.overrideOwnerId;
    if (seg.category !== "gm" && seg.ownerId) return seg.ownerId;
    if (seg.defeated) return lastLiveOwner.get(seg.combatantId) ?? null;
    return null;
  }

  function npcAggregate(segs) {
    let totalMs = 0, turns = 0;
    const lastLiveOwner = lastLiveOwnerByCombatant(segs);
    for (const seg of segs) {
      // ownerId (not resolvedOwner/effectiveOwner) - this isolates a
      // genuinely unowned creature's own turn from a technically-owned
      // segment a human manually flagged "gm" (that one belongs in
      // gmTotalStats()'s combined total, but isn't "a monster's turn").
      if (seg.ownerId != null || !hasCombatContext(seg)) continue;
      if (seg.category !== "player" && seg.category !== "gm") continue;
      if (effectiveOwner(seg, lastLiveOwner) !== null) continue; // claimed by someone -> perCombatantStats/gmTotalStats("gm") instead
      totalMs += segMs(seg);
      // isTurnStart() too - see gmTotalStats() - so a pause/unpause/split
      // inside one monster's turn doesn't count as several turns.
      if (isRealTurn(seg) && isTurnStart(seg)) turns += 1; // an instant-skip's brief duration still counts toward totalMs, but never masquerades as "a turn"
    }
    return { totalS: Math.round(totalMs / 1000), turns, avgS: turns ? Math.round(totalMs / turns / 1000) : 0 };
  }

  // Raw totals for the two categories nobody else already aggregates -
  // "gm" is covered by gmTotalStats()/countsForGM() instead, so it isn't
  // tracked here. Deliberately does not gate on hasCombatContext() like
  // the other aggregates - team/setup time commonly has no combatantId at
  // all (pre-combat prep, between-encounter housekeeping), and that's
  // exactly the time these categories exist to capture, not an edge case
  // to drop.
  function categoryTotals(segs) {
    const t = { team: 0, setup: 0 };
    for (const seg of segs) if (seg.category in t) t[seg.category] += segMs(seg);
    return { teamMs: t.team, setupMs: t.setup };
  }

  // Partitions the whole timeline into turn slots, independent of who ends
  // up owning any individual segment inside one. A slot starts at every
  // "turn"/"resume" segment (a genuine new turn beginning) and absorbs
  // every following segment - pause/unpause/split, or a reassigned chunk -
  // until the next one. The very first segment always opens slot 1;
  // trailing segments after the last trigger stay in the last slot.
  // designatedOwner is the TECHNICAL (non-overridden) owner of whoever's
  // turn this structurally was - it never changes due to reassignment.
  function buildTurnSlots(segs) {
    const slots = [];
    let afterIgnored = false;
    // Each combatant's own most recent slot, keyed by "combatantId:round" -
    // lets a "delay-resume" segment (see switchTurn()) reattach to the turn
    // it's actually completing, instead of bleeding into whatever slot
    // merely happens to be last-open, which can easily belong to a
    // completely different combatant. "backtrack" does NOT use this
    // anymore - it opens its own independent slot (isTurnStart() includes
    // it) rather than reattaching to the revisited combatant's own earlier
    // one, since it's presumptively GM reorganization time, not a
    // continuation of their turn - see defaultCategory()'s "gm" default for
    // it. Reattaching used to also mean a slow backtrack could stretch that
    // combatant's own earlier slot arbitrarily far into the future,
    // sometimes past a LATER turn's own start - a structurally nonsensical
    // negative gap in betweenTurnStats(). Keyed by round rather than
    // cleared on a round boundary: a "delay-resume" segment can itself
    // carry an EARLIER round than its chronological neighbors (the GM can
    // navigate back a full round, not just within one), so "did the last
    // segment's round change" is not a safe signal for "this entry is
    // stale."
    const openSlotByKey = new Map();
    for (const seg of segs) {
      if (seg.category === "ignore") {
        // A wall-clock gap someone manually marked as not real time (e.g.
        // the session resumed days later) - never becomes part of any
        // slot, never lets one slot span across it, and - same reasoning -
        // never lets a pending delay reattach across it either.
        afterIgnored = true;
        openSlotByKey.clear();
        continue;
      }
      const key = seg.combatantId != null && seg.round != null ? `${seg.combatantId}:${seg.round}` : null;
      if (seg.trigger === "delay-resume" && key && openSlotByKey.has(key)) {
        // Not a new turn - this combatant delayed earlier in the round and
        // is now taking the turn they held open. Extend the slot they
        // already have: this segment still counts as in-turn time (it's
        // matched against the same designatedOwner in perCombatantStats()),
        // and the slot's end - what turnWindowStats()/betweenTurnStats()
        // measure turn-to-turn gaps from - becomes THIS segment's end, not
        // the announcement's.
        const slot = openSlotByKey.get(key);
        slot.end = seg.end ?? Date.now();
        slot.segments.push(seg);
        afterIgnored = false;
        continue;
      }
      if (!slots.length || isTurnStart(seg) || afterIgnored) {
        const slot = { designatedOwner: seg.ownerId ?? null, start: seg.start, end: seg.end ?? Date.now(), segments: [seg] };
        slots.push(slot);
        if (key) openSlotByKey.set(key, slot);
      } else {
        const slot = slots[slots.length - 1];
        slot.end = seg.end ?? Date.now();
        slot.segments.push(seg);
      }
      afterIgnored = false;
    }
    return slots;
  }

  // Whether a slot contains any of its OWN designated owner's genuine
  // decision-time - used to decide "does this count as one of their real
  // turns" without requiring that time to sit specifically on the slot's
  // first segment. A turn commonly opens with a few seconds of nothing
  // happening (the moment Foundry advances to them, before they've reacted)
  // followed by a pause - recategorizing that opening sliver (and the
  // pause) to "team"/"setup" is the obvious, correct call for a human to
  // make, and shouldn't require knowing that the FIRST segment specifically
  // is what perCombatantStats()/ownTurnSlotsByOwner() used to key off of.
  // Checking the whole slot instead of just its opener also already does
  // the right thing for a "backtrack" slot (which defaults to "gm" and
  // typically has only that one segment) - it counts once a human
  // recategorizes THAT segment to "player", same as before, since resolvedOwner()
  // reads overrideOwnerId/ownerId directly rather than trusting a fixed position.
  function slotHasOwnPlayerTime(slot) {
    return slot.segments.some((seg) => seg.category === "player" && resolvedOwner(seg) === slot.designatedOwner);
  }

  // Shared by betweenTurnStats() and turnWindowStats(): each player's own
  // real turn-opening slots, grouped by owner, plus the whole session's
  // span. A slot's designatedOwner comes straight from the opening
  // segment's raw ownerId regardless of category - a stray "setup" blip
  // (e.g. a tracker mis-click) still carries a real player's id and would
  // otherwise be mistaken for one of "their" turn boundaries.
  function ownTurnSlotsByOwner(segs) {
    const slots = buildTurnSlots(segs);
    const byOwner = new Map();
    for (const s of slots) {
      if (!s.designatedOwner || !isRealTurn(s.segments[0]) || !isTurnStart(s.segments[0]) || !slotHasOwnPlayerTime(s)) continue;
      if (!byOwner.has(s.designatedOwner)) byOwner.set(s.designatedOwner, []);
      byOwner.get(s.designatedOwner).push(s);
    }
    const spanStart = slots.length ? Math.min(...slots.map((s) => s.start)) : 0;
    const spanEnd = slots.length ? Math.max(...slots.map((s) => s.end)) : 0;
    return { byOwner, spanStart, spanEnd };
  }

  function betweenTurnStats(segs) {
    const { byOwner, spanStart, spanEnd } = ownTurnSlotsByOwner(segs);
    const result = new Map();
    for (const [id, list] of byOwner) {
      list.sort((a, b) => a.start - b.start);
      let sum = 0, count = 0;
      for (let i = 0; i < list.length - 1; i++) {
        const gap = list[i + 1].start - list[i].end;
        if (gap > 0) { sum += gap; count += 1; }
      }
      const wrap = (list[0].start - spanStart) + (spanEnd - list[list.length - 1].end);
      if (wrap > 0) { sum += wrap; count += 1; }
      result.set(id, { avgMs: count ? sum / count : 0, count });
    }
    return result;
  }

  // Fences each player's own timeline into one window per turn, the same
  // way a "round" was defined for them from the start: a turn's window
  // runs from the end of their PREVIOUS turn (or the session start, for
  // their first) through the end of THIS turn - so anything credited to
  // them out-of-turn in between (e.g. an Attack of Opportunity) belongs to
  // the turn whose window it fell in, not floating outside every turn.
  // The last turn has no "next" turn to hand off to, so its window keeps
  // absorbing time through the end of the session instead of stopping at
  // its own turn's end - trailing activity still counts toward the turn
  // that precedes it. Because these windows partition the player's
  // entire credited timeline with no gaps or overlaps, the sum across all
  // of them is always exactly perCombatantStats()'s totalMs for that
  // player - so the average this returns can never disagree with the
  // total shown next to it, unlike a plain inTurnMs/turnCount average.
  function turnWindowStats(segs) {
    const { byOwner, spanStart, spanEnd } = ownTurnSlotsByOwner(segs);
    const lastLiveOwner = lastLiveOwnerByCombatant(segs);

    const result = new Map();
    for (const [owner, list] of byOwner) {
      list.sort((a, b) => a.start - b.start);
      const windows = list.map((slot, i) => ({
        turnIndex: i + 1,
        start: i === 0 ? spanStart : list[i - 1].end,
        end: i === list.length - 1 ? spanEnd : slot.end,
        ms: 0,
      }));
      for (const seg of segs) {
        if ((seg.category !== "player" && seg.category !== "gm") || !hasCombatContext(seg)) continue;
        if (effectiveOwner(seg, lastLiveOwner) !== owner) continue;
        // Half-open [start, end) windows chained end-to-end - every
        // credited segment's start falls in exactly one, except a
        // zero-duration edge case at the very last boundary, which the
        // fallback folds into the last window rather than dropping.
        const w = windows.find((win) => seg.start >= win.start && seg.start < win.end) ?? windows[windows.length - 1];
        w.ms += segMs(seg);
      }
      const totalMs = windows.reduce((sum, w) => sum + w.ms, 0);
      result.set(owner, { windows, avgMs: windows.length ? totalMs / windows.length : 0 });
    }
    return result;
  }

  // Wait = session span minus a player's own active time (in-turn +
  // out-of-turn combined - both mean "not idle"). "setup" segments are
  // excluded from active time but stay inside the span, so they read as
  // wait time for every player. "team" segments are cut out of the span
  // itself, so shared/group time is invisible to individual wait entirely
  // (it only shows up via the GM/Team category totals).
  function absoluteWaitStats(segs) {
    let spanStart = null, spanEnd = null, teamMs = 0, ignoredMs = 0;
    for (const seg of segs) {
      if (!hasCombatContext(seg)) continue;
      const end = seg.end ?? Date.now();
      if (spanStart === null || seg.start < spanStart) spanStart = seg.start;
      if (spanEnd === null || end > spanEnd) spanEnd = end;
      if (seg.category === "team") teamMs += segMs(seg);
      if (seg.category === "ignore") ignoredMs += segMs(seg);
    }
    if (spanStart === null) return new Map();
    const span = Math.max(0, (spanEnd - spanStart) - teamMs - ignoredMs);

    const lastLiveOwner = lastLiveOwnerByCombatant(segs);
    const activeMs = new Map();
    for (const seg of segs) {
      if ((seg.category !== "player" && seg.category !== "gm") || !hasCombatContext(seg)) continue;
      const owner = effectiveOwner(seg, lastLiveOwner);
      if (!owner) continue;
      activeMs.set(owner, (activeMs.get(owner) ?? 0) + segMs(seg));
    }
    const result = new Map();
    for (const [id, active] of activeMs) result.set(id, Math.max(0, span - active));
    return result;
  }

  // Six single-fact "extremes" for the fun-facts chat report. Each field is
  // null when there's no qualifying data yet (e.g. no out-of-turn segments
  // this session), so buildFunFactsContent() can render a "not enough data"
  // tile per fact instead of working off a bogus 0/Infinity value.
  //
  // Longest/shortest turn come from ownTurnSlotsByOwner()'s own real
  // turn-opening slots - the same set perCombatantStats()'s turnCount and
  // betweenTurnStats()/turnWindowStats() already use. "Slowest on average"
  // reuses turnWindowStats()'s per-player Ø turn length directly - the same
  // number already shown as "Ø .../round" on the main chart, so this can
  // never disagree with it. "Longest wait" (plus the session average, for
  // scale) comes straight from absoluteWaitStats().
  //
  // Quickest reaction / most reactions need a dedicated pass: a "reaction"
  // here means a genuine out-of-turn credit (an Attack of Opportunity, or
  // any other manual reassignment away from the slot's designated owner) -
  // isRealTurn() excludes a defeated NPC's near-instant skip from counting,
  // even though its redirected time is also technically "out-of-turn"
  // credit, because an instant-skip's ~0ms duration would otherwise win
  // "quickest reaction" every single time and say nothing real about anyone
  // actually reacting quickly.
  function funFactsStats(segs) {
    const { byOwner } = ownTurnSlotsByOwner(segs);
    // Computed once, up front, and reused below (also by the reaction pass
    // further down) - lastLiveOwnerByCombatant() recomputes from segs, so
    // there's no reason to call it twice.
    const lastLiveOwner = lastLiveOwnerByCombatant(segs);
    let longestTurn = null, shortestTurn = null;
    for (const [ownerId, list] of byOwner) {
      for (const slot of list) {
        // slot.end - slot.start would include EVERY segment absorbed into
        // the slot, regardless of category or who it's actually credited
        // to - a chunk manually recategorized "team" (shared/group time,
        // not this player's own turn), or one reassigned to a DIFFERENT
        // player entirely (e.g. an AoO credited elsewhere during this
        // slot), would inflate "longest turn" for whoever's slot it
        // happened to land in. Sum only the segments that actually count as
        // THIS owner's own credited time instead - same
        // category/context/effectiveOwner filter perCombatantStats() uses
        // to decide a segment is this owner's inTurnMs, not just the
        // category/context half of it.
        const ms = slot.segments.reduce((sum, s) => (
          (s.category === "player" || s.category === "gm") && hasCombatContext(s) && effectiveOwner(s, lastLiveOwner) === ownerId
            ? sum + segMs(s) : sum
        ), 0);
        if (!longestTurn || ms > longestTurn.ms) longestTurn = { ownerId, ms };
        if (!shortestTurn || ms < shortestTurn.ms) shortestTurn = { ownerId, ms };
      }
    }

    let slowestAvg = null;
    for (const [ownerId, tw] of turnWindowStats(segs)) {
      if (!tw.windows.length) continue;
      if (!slowestAvg || tw.avgMs > slowestAvg.avgMs) slowestAvg = { ownerId, avgMs: tw.avgMs };
    }

    let longestWait = null, waitSum = 0, waitCount = 0;
    for (const [ownerId, ms] of absoluteWaitStats(segs)) {
      waitSum += ms;
      waitCount += 1;
      if (!longestWait || ms > longestWait.ms) longestWait = { ownerId, ms };
    }
    const avgWaitMs = waitCount ? waitSum / waitCount : 0;

    let quickestReaction = null;
    const reactionCounts = new Map();
    for (const slot of buildTurnSlots(segs)) {
      for (const seg of slot.segments) {
        if ((seg.category !== "player" && seg.category !== "gm") || !hasCombatContext(seg) || !isRealTurn(seg)) continue;
        const owner = effectiveOwner(seg, lastLiveOwner);
        if (!owner || owner === slot.designatedOwner) continue; // unclaimed, or this IS their own designated turn
        const ms = segMs(seg);
        if (!quickestReaction || ms < quickestReaction.ms) quickestReaction = { ownerId: owner, ms };
        reactionCounts.set(owner, (reactionCounts.get(owner) ?? 0) + 1);
      }
    }
    let mostReactions = null;
    for (const [ownerId, count] of reactionCounts) {
      if (!mostReactions || count > mostReactions.count) mostReactions = { ownerId, count };
    }

    return { longestTurn, shortestTurn, slowestAvg, longestWait, avgWaitMs, quickestReaction, mostReactions };
  }

  // Total paused time, how many pauses happened, and the single longest one
  // - a session-wide interruption summary, independent of category (a pause
  // later reassigned to Team/Setup/GM still counts as time the game was
  // actually paused). Excludes "ignore"-category pauses: those exist
  // specifically for a wall-clock gap that isn't real time (e.g. the
  // session resumed days later - see the Categorization section), and would
  // otherwise make "longest pause" a meaningless multi-day outlier. Needs no
  // owner/name resolution at all - combatantName is already stored raw on
  // the segment - so unlike most of the other report aggregators this one
  // needs nothing from init() beyond formatting.
  function pauseSummaryStats(segs) {
    let totalMs = 0, count = 0, longest = null;
    for (const seg of segs) {
      if (seg.trigger !== "pause" || seg.category === "ignore") continue;
      const ms = segMs(seg);
      totalMs += ms;
      count += 1;
      if (!longest || ms > longest.ms) longest = { ms, combatantName: seg.combatantName, round: seg.round };
    }
    return { totalMs, count, avgMs: count ? totalMs / count : 0, longest };
  }

  // Wall-clock span of the whole session: first segment start to last
  // segment end (or now, if still running) - "how long did this take overall".
  function sessionTotalMs(segs) {
    if (!segs.length) return 0;
    const start = Math.min(...segs.map((s) => s.start));
    const end = Math.max(...segs.map((s) => s.end ?? Date.now()));
    // Excluding an "ignore" segment from the min/max above wouldn't shrink
    // the span by itself - segments before and after it still anchor the
    // same start/end. Its duration has to be explicitly subtracted instead.
    const ignoredMs = segs.filter((s) => s.category === "ignore").reduce((sum, s) => sum + segMs(s), 0);
    return Math.max(0, (end - start) - ignoredMs);
  }

  // Shared by gmTotalStats() and gmRoundStats(): does this segment's time
  // belong to the GM at all - either an unclaimed monster's own turn (the
  // indirect path) or anything explicitly recategorized to "gm" (the
  // direct path, e.g. a player's turn or a pause that was really the GM's
  // time). A GM-direct segment has no combatant by nature - hasCombatContext()
  // only gates the indirect (unclaimed-monster) path.
  function countsForGM(seg, lastLiveOwner) {
    if (effectiveOwner(seg, lastLiveOwner) !== null) return false; // claimed (directly, or via a defeated-instant-skip redirect) -> perCombatantStats instead
    if (seg.category === "gm") return true;
    // The lingering "player"-category unclaimed case: a pause segment can
    // still carry over "player" from whatever ran before it even while
    // gmOwned (see defaultCategory()'s pause branch), and old/imported
    // data may predate the "gm" default entirely.
    return seg.category === "player" && hasCombatContext(seg);
  }

  // A table full of same-named tokens (three "Shadow Fey" mooks sharing one
  // Actor, say) is common, and every per-entity breakdown below is keyed by
  // combatantId - so the underlying numbers are already correctly kept
  // separate, but the rendered label has nothing to tell two same-named
  // rows apart, reading like a merge even though nothing was ever combined.
  // Assigns a stable "A"/"B"/"C"... suffix to a combatantId only when it
  // shares an exact combatantName with another combatant THIS session,
  // ordered by earliest segment.start (whoever showed up first is "A") -
  // computed once from the whole session's raw segments, not from whatever
  // subset or sort order one particular report's own aggregator happens to
  // use, so the same creature reads as the same letter in every report it
  // shows up in. This deliberately doesn't read a token-labeling module's
  // own data (e.g. Niks' Token Tags) - hard constraint #2 rules out a chat
  // report depending on anything its eventual viewer might not have - but
  // uses the same A/B/C convention on purpose, so a table that's adopted
  // letter-tagged tokens sees the two line up anyway, coincidentally or not.
  function disambiguatorsByCombatant(segs) {
    const firstSeen = new Map(); // combatantId -> { name, start }
    for (const seg of segs) {
      if (seg.combatantId == null) continue;
      const cur = firstSeen.get(seg.combatantId);
      if (!cur || seg.start < cur.start) firstSeen.set(seg.combatantId, { name: seg.combatantName, start: seg.start });
    }
    const byName = new Map(); // name -> [{ combatantId, start }, ...]
    for (const [combatantId, { name, start }] of firstSeen) {
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push({ combatantId, start });
    }
    const letters = new Map(); // combatantId -> "A" | "B" | ... (only set for a name shared by 2+ combatants)
    for (const entries of byName.values()) {
      if (entries.length < 2) continue;
      entries.sort((a, b) => a.start - b.start);
      entries.forEach((e, i) => letters.set(e.combatantId, String.fromCharCode(65 + i)));
    }
    return letters;
  }
  function disambiguatedName(name, combatantId, letters) {
    const letter = letters.get(combatantId);
    return letter ? `${name} ${letter}` : name;
  }

  // Combined GM total: monster-turn time (not reassigned away) PLUS any
  // segment explicitly recategorized as "gm". byEntity lets buildBarsContent()
  // render the GM bar as a stack of per-monster segments, same as a player's
  // controlled entities. See gmRoundStats() for the GM's per-round average -
  // unlike a player, the GM has no single "own turn" to fence an average by.
  function gmTotalStats(segs) {
    const lastLiveOwner = lastLiveOwnerByCombatant(segs);
    const letters = disambiguatorsByCombatant(segs);
    const byEntity = new Map();
    let ms = 0;
    for (const seg of segs) {
      if (!countsForGM(seg, lastLiveOwner)) continue;
      const segDurMs = segMs(seg);
      ms += segDurMs;
      if (!byEntity.has(seg.combatantId)) {
        byEntity.set(seg.combatantId, { combatantId: seg.combatantId, name: disambiguatedName(seg.combatantName, seg.combatantId, letters), ms: 0 });
      }
      byEntity.get(seg.combatantId).ms += segDurMs;
    }
    return { totalMs: ms, byEntity: [...byEntity.values()] };
  }

  // Splits gmTotalStats()'s combined total into the two things it currently
  // blends together under combatant-name keys: a genuinely unclaimed
  // monster's own turn (byMonster, same per-combatantId shape gmTotalStats()
  // already returns) vs. a technically-owned segment a human manually
  // recategorized "gm" (manualMs, e.g. "this player's turn was really the
  // GM's time, not theirs") - the same seg.ownerId == null distinction
  // npcAggregate() already uses to tell "a monster's turn" from "a human
  // override", just summed instead of counted into turns. Used by the GM
  // Overhead chat report to show that manual overhead as its own slice
  // instead of it silently appearing as if it were one more monster.
  function gmOverheadStats(segs) {
    const lastLiveOwner = lastLiveOwnerByCombatant(segs);
    const letters = disambiguatorsByCombatant(segs);
    let manualMs = 0;
    const byMonster = new Map();
    for (const seg of segs) {
      if (!countsForGM(seg, lastLiveOwner)) continue;
      const ms = segMs(seg);
      if (seg.ownerId != null) {
        manualMs += ms;
        continue;
      }
      if (!byMonster.has(seg.combatantId)) {
        byMonster.set(seg.combatantId, { combatantId: seg.combatantId, name: disambiguatedName(seg.combatantName, seg.combatantId, letters), ms: 0 });
      }
      byMonster.get(seg.combatantId).ms += ms;
    }
    return { manualMs, byMonster: [...byMonster.values()] };
  }

  // The GM's average "per turn" is defined per ROUND, not per individual
  // monster turn - round 1 is "combat start through the end of round 1",
  // round 2 is "end of round 1 through end of round 2", and so on. Unlike
  // a player's turnWindowStats() (which has to compute window boundaries
  // from turn-slot end times, since a player's own turns are scattered
  // through the timeline), every segment already carries the round it was
  // created in (see Segment in AGENTS.md) - rounds are already a
  // contiguous, gapless partition of the whole session, so grouping by
  // that field directly IS the fencing. A round with no GM-attributed time
  // still counts in the denominator (a quiet round still happened), which
  // is why this can't just reuse gmTotalStats()'s totalMs - it also needs
  // to know how many rounds occurred at all, not only which had GM time.
  function gmRoundStats(segs) {
    const lastLiveOwner = lastLiveOwnerByCombatant(segs);
    const rounds = new Set();
    let ms = 0;
    for (const seg of segs) {
      if (seg.round != null) rounds.add(seg.round);
      if (countsForGM(seg, lastLiveOwner)) ms += segMs(seg);
    }
    return { roundCount: rounds.size, avgMs: rounds.size ? ms / rounds.size : 0 };
  }

  // The tiny aggregate record appended to the campaign log at archive time -
  // pure arithmetic over what perCombatantStats()/sessionTotalMs()/
  // gmRoundStats() already compute (all three passed in, not recomputed
  // here), so this needs no new analysis logic, just a reduction into one
  // small object. avgTurnMs is the WEIGHTED average turn length across every
  // player (sum of credited time / sum of turn counts) - the same ratio
  // turnWindowStats() computes per player individually (perCombatantStats()'s
  // turnCount and turnWindowStats()'s window count are always equal for the
  // same owner - both gate on the identical "designated, real, opening
  // player turn" condition), just aggregated across everyone at once instead
  // of shown per person. avgRoundMs is deliberately sessionTotalMs()/
  // roundCount (everyone's time), not gmRoundStats()'s own GM-only avgMs -
  // this is meant to answer "how fast did rounds go overall", the same
  // question the round-pacing report answers per round, not "how much GM
  // time was in an average round".
  function campaignLogEntry(endedAt, totalMs, roundCount, perCombatantEntries) {
    const perOwnerMs = Object.fromEntries(perCombatantEntries.map((e) => [e.id, e.totalMs]));
    const turnMsSum = perCombatantEntries.reduce((sum, e) => sum + e.totalMs, 0);
    const turnCountSum = perCombatantEntries.reduce((sum, e) => sum + e.turnCount, 0);
    return {
      endedAt,
      totalMs,
      roundCount,
      perOwnerMs,
      avgTurnMs: turnCountSum ? turnMsSum / turnCountSum : 0,
      avgRoundMs: roundCount ? totalMs / roundCount : 0,
    };
  }

  // Buckets one set of segments' tracked time by who it belongs to - same
  // ownership rules summaryEntries() uses for the main chart (player/GM via
  // countsForGM()/effectiveOwner(), plus Team/Setup as their own buckets).
  // lastLiveOwner is passed in rather than recomputed here so a caller that
  // wants "last real owner" resolved across a larger span than the segments
  // being bucketed (e.g. one round's segments, resolved against the whole
  // session's history) can do so - see roundPacingStats() below. Keyed by
  // ownerId, or the sentinel "gm"/"team"/"setup" - a real Foundry user id
  // never collides with those. Shared by roundPacingStats() (one call per
  // round) and sessionCompareStats() (one call per whole session).
  function bucketTimeByOwner(segs, lastLiveOwner) {
    const bucket = new Map();
    for (const seg of segs) {
      let key = null;
      if (seg.category === "team") key = "team";
      else if (seg.category === "setup") key = "setup";
      else if (countsForGM(seg, lastLiveOwner)) key = "gm";
      else if ((seg.category === "player" || seg.category === "gm") && hasCombatContext(seg)) {
        key = effectiveOwner(seg, lastLiveOwner); // claimed -> perCombatantStats()'s scope; null here can't happen (countsForGM() above already caught the unclaimed case)
      }
      if (key === null) continue;
      bucket.set(key, (bucket.get(key) ?? 0) + segMs(seg));
    }
    return bucket;
  }

  // Partitions a session's segments into rounds and buckets each round's
  // time via bucketTimeByOwner(), for the round-pacing chat report.
  // Segments with no round (round == null) are skipped - there's no round
  // to attribute them to - so a round made up entirely of such segments
  // produces no entry at all, same as it stays invisible to gmRoundStats()'s
  // round count. Returns ascending by round number. Kept ownerId-only (no
  // name/color) so this stays a pure, game.users-free function; init()
  // resolves display info the same way summaryEntries() already does for
  // perCombatantStats()/gmTotalStats().
  function roundPacingStats(segs) {
    const lastLiveOwner = lastLiveOwnerByCombatant(segs);
    const roundSegs = new Map(); // round number -> segs[]
    for (const seg of segs) {
      if (seg.round == null) continue;
      if (!roundSegs.has(seg.round)) roundSegs.set(seg.round, []);
      roundSegs.get(seg.round).push(seg);
    }
    return [...roundSegs.entries()].sort((a, b) => a[0] - b[0])
      .map(([round, segsInRound]) => ({ round, byKey: bucketTimeByOwner(segsInRound, lastLiveOwner) }));
  }

  // One session's total plus its bucketTimeByOwner() breakdown, for the
  // "recent combats" comparison chat report - each session's lastLiveOwner
  // is resolved from its own segments only, since sessions are independent
  // (unlike a round, which is resolved against its whole session's
  // history). totalMs comes from sessionTotalMs() itself, not the sum of
  // the bucketed time, so it matches what every other report already calls
  // "this session's total" even if some segment falls outside every bucket
  // (no combatant, not team/setup either).
  function sessionCompareStats(sessions) {
    return sessions.map(({ id, segs }) => ({
      id,
      totalMs: sessionTotalMs(segs),
      byKey: bucketTimeByOwner(segs, lastLiveOwnerByCombatant(segs)),
    }));
  }

  function waitForFoundryReady(cb) {
    function attach() {
      if (window.game?.ready) return cb();
      Hooks.once("ready", cb);
    }
    if (window.Hooks) return attach();
    const id = setInterval(() => {
      if (window.Hooks) {
        clearInterval(id);
        attach();
      }
    }, 200);
  }

  // Guarded so this file can also be `require()`'d under Node (see the
  // module.exports block at the end) without trying to touch a `window`
  // that doesn't exist there - this is the only line whose behavior differs
  // between the two environments, and only in that it does nothing at all
  // outside a browser.
  if (typeof window !== "undefined") {
    waitForFoundryReady(init);
  }

  function init() {
    // Each category carries its own chip colors so a glance down the segment
    // list reads as categories, not as "which of five identical icons is
    // highlighted". `label` is shown as text - an emoji alone was ambiguous
    // (🧑 meant both "player-controlled" and "category: player").
    const CATEGORY_META = {
      player: { icon: "🧑", label: "Player", bg: "#2f4f7a", fg: "#cfe3ff" },
      gm:     { icon: "🎲", label: "GM",     bg: "#6b2f2f", fg: "#ffd2d2" },
      team:   { icon: "👥", label: "Team",   bg: "#2f5f57", fg: "#c9f0e6" },
      setup:  { icon: "🛠️", label: "Setup",  bg: "#6b5220", fg: "#ffe0ad" },
      ignore: { icon: "🚫", label: "Ignore", bg: "#3a3a46", fg: "#b8b8c4" }, // manual-only (never auto-assigned) - excluded from every total, for a segment that's really just a wall-clock gap (e.g. the session resumed days later)
    };

    // Team and Setup are categories, not people. Setup used to reuse the GM's
    // color (getCombatantColor(null)), which made two adjacent bars in the same
    // chat report identical and unidentifiable. Team stays genuinely
    // person-independent (shared/group time); Setup defaults to GM-owned
    // segments only (see defaultCategory()) but can be manually applied to
    // any segment via categoryPickerHTML(), and keeps its own row and color
    // rather than folding into the GM bar, for that same legibility reason.
    const TEAM_COLOR = "#383E42";
    const SETUP_COLOR = "#6b6f74";

    // Fixed, entity-independent colors that mean the same thing everywhere
    // they appear - the chat-report indicator row/legend (buildPlayerBarRows,
    // buildBarsContent) AND the panel's own live "paused" label. Naming them
    // here removes the literal duplication without changing a single byte of
    // the self-contained chat HTML those functions still build inline - see
    // hard constraint #2 in AGENTS.md.
    const PAUSED_COLOR = "#e8a33d";
    const OUT_OF_TURN_COLOR = "#4fc3d9";

    // Panel-chrome-only colors (never sent to chat - see hard constraint #2).
    // Consolidates literals that were previously retyped across buildPanel(),
    // injectPanelStyles(), renderMenu(), renderTabs(), renderFilters(),
    // categoryPickerHTML(), toast()/confirmBar(), etc.
    const THEME = {
      panelBg: "#17171d",
      panelText: "#ddd",
      headerBg: "#2a2a35",
      sectionBg: "#20202a",     // menu/tabs/post-menu dropdown backgrounds
      border: "#3a3a46",        // main panel/section borders
      borderMuted: "#2c2c36",   // lighter dividers between panel sections
      chipBorder: "#3f3f4c",    // inactive chip/pill outline
      controlBorder: "#4a4a58", // toast/confirm/split-button outline
      accent: "#4b3fa0",        // active tab / active filter / post button
      danger: "#e79a9a",        // destructive menu item text
    };

    // ---- Panel UI state ----------------------------------------------------
    // Everything below is pure presentation state. None of it is part of the
    // tracked data, and none of it is stored in the tracking blob - it lives
    // under its own localStorage key so a corrupt/absent UI state can never
    // take session data down with it. Declared this early (rather than down
    // near the rest of the panel-building code, where it used to sit) because
    // reconcileWithLiveState() - called further down, before init() reaches
    // that old spot - can open a fresh segment via openSegment(), which reads
    // ui.setupPauseThresholdMs through defaultCategory(). `ui` being a `let`
    // declared *after* that call used to throw "Cannot access 'ui' before
    // initialization" (a TDZ error) on any reload where the persisted state
    // didn't match Foundry's actual live state - the ordinary case
    // reconcileWithLiveState() exists to handle, not a rare one.
    function uiStorageKey() {
      return `ctp-ui-${game.world?.id ?? "default"}-${game.user?.id ?? "default"}`;
    }
    const UI_DEFAULTS = {
      // false = minimized to the ⚔️ button. Restored on load, see buildPanel().
      panelOpen: true,
      left: null, top: 60, panelWidth: 300, segHeight: 240, summaryOpen: false, maxArchivedSessions: 10,
      // Shared "this is noise, not real tracked time" floor for two
      // otherwise-unrelated situations: a pause this short (toggle lag, a
      // misclick - closeSegment()) folds into whatever ran right before it;
      // a turn-order correction this quick (switchTurn(), see
      // isQuickTurnCorrection()) discards the whole confused episode
      // instead of recording it as its own "backtrack" segment. One shared
      // setting/stepper rather than two, since both describe the same idea
      // at the same rough timescale.
      shortMergeThresholdMs: 3000,
      // Upper bound of the wider "still probably noise, but recoverably"
      // window - see isSoftTurnCorrection()/switchTurn(). Must stay >=
      // shortMergeThresholdMs to mean anything; if a user drags it below,
      // that window is simply empty and every correction past
      // shortMergeThresholdMs classifies normally again.
      backtrackRecoverableThresholdMs: 30000,
      setupPauseThresholdMs: SETUP_PAUSE_THRESHOLD_MS,
    };
    // Past this, each further +5 step needs an explicit confirm - each
    // archived session is its own localStorage key, so a very high cap
    // quietly grows browser storage usage with no other warning.
    const ARCHIVE_CAP_CONFIRM_THRESHOLD = 20;
    let ui = { ...UI_DEFAULTS };
    try {
      const savedUi = JSON.parse(localStorage.getItem(uiStorageKey()) ?? "null");
      if (savedUi && typeof savedUi === "object") ui = { ...UI_DEFAULTS, ...savedUi };
    } catch (e) {
      console.warn("Combat Timer: could not load panel layout", e);
    }
    function persistUi() {
      try {
        localStorage.setItem(uiStorageKey(), JSON.stringify(ui));
      } catch (e) {
        console.warn("Combat Timer: could not save panel layout", e);
      }
    }

    // ---- Persistence ----
    function storageKey() {
      return `ctp-state-${game.world?.id ?? "default"}-${game.user?.id ?? "default"}`;
    }
    // Archived sessions live one-per-key, plus a small manifest holding only
    // { id, startedAt, endedAt } for each - archiving, deleting, or importing
    // into one archived session never has to read or rewrite any of the
    // others, and the manifest itself stays cheap to rewrite no matter how
    // many archived sessions exist (see ui.maxArchivedSessions).
    function archiveManifestKey() {
      return `ctp-state-archive-index-${game.world?.id ?? "default"}-${game.user?.id ?? "default"}`;
    }
    function archivedSessionKey(id) {
      return `ctp-state-archive-${game.world?.id ?? "default"}-${game.user?.id ?? "default"}-${id}`;
    }
    // A separate, much longer-retained history than the archive above - one
    // tiny record per session (see campaignLogEntry()), not the full segment
    // array, so it can hold hundreds of entries without approaching the
    // quota concerns the archive itself already has to manage. Different
    // retention policy, different key, on purpose: the archive stays "last N
    // combats, fully replayable in detail", this stays "every combat ever,
    // numbers only".
    function campaignLogKey() {
      return `ctp-campaign-log-${game.world?.id ?? "default"}-${game.user?.id ?? "default"}`;
    }
    // Throttled so a persistently-failing persist() (e.g. quota permanently
    // exceeded) surfaces once rather than spamming a toast every render tick.
    let lastStorageErrorToastAt = 0;
    const STORAGE_ERROR_TOAST_THROTTLE_MS = 30000;
    function notifyStorageError(message) {
      const now = Date.now();
      if (now - lastStorageErrorToastAt < STORAGE_ERROR_TOAST_THROTTLE_MS) return;
      lastStorageErrorToastAt = now;
      toast(message);
    }
    function loadPersisted() {
      try {
        return JSON.parse(localStorage.getItem(storageKey()) ?? "null");
      } catch (e) {
        console.warn("Combat Timer: could not load saved state", e);
        loadFailed = true;
        return null;
      }
    }
    function loadArchiveManifest() {
      try {
        const raw = JSON.parse(localStorage.getItem(archiveManifestKey()) ?? "null");
        return Array.isArray(raw?.sessions) ? raw.sessions : null;
      } catch (e) {
        console.warn("Combat Timer: could not load the archived-session index", e);
        loadFailed = true;
        return null;
      }
    }
    function loadArchivedSessionSegments(id) {
      try {
        const raw = JSON.parse(localStorage.getItem(archivedSessionKey(id)) ?? "null");
        return Array.isArray(raw?.segments) ? raw.segments : [];
      } catch (e) {
        console.warn("Combat Timer: could not load archived session", id, e);
        loadFailed = true;
        return [];
      }
    }
    // Writes one archived session's data immediately, not through the dirty-
    // flag/persist() cycle below - archiving, importing into an archived
    // session, and undoing that import are all one-off user actions (never
    // the per-tick renderPanel() path), so there's nothing to defer.
    function writeArchivedSession(id, segs) {
      try {
        localStorage.setItem(archivedSessionKey(id), JSON.stringify({ v: 1, segments: segs }));
      } catch (e) {
        console.warn("Combat Timer: could not save archived session", id, e);
        notifyStorageError("Could not save an archived session - check browser storage.");
      }
    }
    function loadCampaignLog() {
      try {
        const raw = JSON.parse(localStorage.getItem(campaignLogKey()) ?? "null");
        return Array.isArray(raw?.sessions) ? raw.sessions : null;
      } catch (e) {
        console.warn("Combat Timer: could not load the campaign log", e);
        loadFailed = true;
        return null;
      }
    }
    function writeCampaignLog() {
      try {
        localStorage.setItem(campaignLogKey(), JSON.stringify({ v: 1, sessions: campaignLog }));
      } catch (e) {
        console.warn("Combat Timer: could not save the campaign log", e);
        notifyStorageError("Could not save the campaign log - check browser storage.");
      }
    }
    // A generous, hardcoded safety backstop, not a user-facing setting like
    // ui.maxArchivedSessions - each entry is a few hundred bytes at most (see
    // campaignLogKey()), so this is insurance against unbounded growth over
    // years of use, not a real-world concern in practice.
    const CAMPAIGN_LOG_MAX_ENTRIES = 500;
    // Appends one session's record immediately, the same one-off write
    // pattern writeArchivedSession() uses - archiving a session is a one-off
    // event, not the per-tick renderPanel() path.
    function appendCampaignLogSession(entry) {
      campaignLog.unshift(entry);
      if (campaignLog.length > CAMPAIGN_LOG_MAX_ENTRIES) campaignLog.length = CAMPAIGN_LOG_MAX_ENTRIES;
      writeCampaignLog();
    }
    function persist() {
      if (liveDirty) {
        try {
          localStorage.setItem(storageKey(), JSON.stringify({ v: 1, segments, currentSegment }));
          liveDirty = false;
        } catch (e) {
          console.warn("Combat Timer: could not save state", e);
          notifyStorageError("Could not save combat-timer data - check browser storage.");
          // liveDirty stays true so the next tick retries the write
        }
      }
      if (manifestDirty) {
        try {
          localStorage.setItem(archiveManifestKey(), JSON.stringify({ v: 1, sessions: archiveManifest }));
          manifestDirty = false;
        } catch (e) {
          console.warn("Combat Timer: could not save the archived-session index", e);
          notifyStorageError("Could not save the archived-session list - check browser storage.");
          // manifestDirty stays true so the next tick retries the write
        }
      }
      if (archiveDirty && viewedArchive) {
        writeArchivedSession(viewedArchive.id, viewedArchive.segments);
        archiveDirty = false;
      }
    }

    let segments = [];          // current session: closed segments
    let currentSegment = null;  // current session: the running segment
    let archiveManifest = [];   // [{ id, startedAt, endedAt }], newest first - small, always fully in memory
    let campaignLog = [];       // [campaignLogEntry(...)], newest first - see campaignLogKey(), small, always fully in memory
    let viewedArchive = null;   // { id, segments } - lazily loaded snapshot of whichever archived session is selected
    let panelVisible = true;
    let loadFailed = false;     // set on any load error; toasted once buildPanel() exists
    let liveDirty = false;      // set at every real mutation of segments/currentSegment; persist() skips that key without it
    let manifestDirty = false;  // set whenever archiveManifest itself changes (archive/evict/delete/import metadata)
    let archiveDirty = false;   // set when viewedArchive.segments is mutated in place (category/owner reassignment)

    const saved = loadPersisted();
    if (saved) {
      segments = saved.segments ?? [];
      currentSegment = saved.currentSegment ?? null;
    }
    const loadedManifest = loadArchiveManifest();
    if (loadedManifest) {
      archiveManifest = loadedManifest;
    } else {
      // One-time migration from either the pre-split combined blob's
      // sessionHistory array, or the short-lived ctp-state-history-<world>-
      // <user> key that superseded it - both held a 2-entry ring buffer of
      // { segments, endedAt }. Each entry becomes its own manifest row and
      // its own archived-session key. Not routed through
      // writeArchivedSession()/notifyStorageError() - this runs before
      // buildPanel() exists (see hard constraint #4 in AGENTS.md), same
      // reason loadFailed's own toast is deferred below.
      let legacyHistory = null;
      try {
        const legacyKey = `ctp-state-history-${game.world?.id ?? "default"}-${game.user?.id ?? "default"}`;
        const legacyBlob = JSON.parse(localStorage.getItem(legacyKey) ?? "null");
        legacyHistory = Array.isArray(legacyBlob?.sessionHistory) ? legacyBlob.sessionHistory : null;
      } catch (e) {
        console.warn("Combat Timer: could not read legacy session history", e);
      }
      if (!legacyHistory && saved && Array.isArray(saved.sessionHistory)) legacyHistory = saved.sessionHistory;
      if (legacyHistory?.length) {
        for (const entry of legacyHistory) {
          if (!entry?.segments?.length) continue;
          const id = uid();
          const startedAt = entry.segments[0]?.start ?? entry.endedAt ?? Date.now();
          archiveManifest.push({ id, startedAt, endedAt: entry.endedAt ?? Date.now() });
          try {
            localStorage.setItem(archivedSessionKey(id), JSON.stringify({ v: 1, segments: entry.segments }));
          } catch (e) {
            console.warn("Combat Timer: could not migrate an archived session", e);
            loadFailed = true;
          }
        }
        manifestDirty = true;
      }
    }
    const loadedCampaignLog = loadCampaignLog();
    if (loadedCampaignLog) campaignLog = loadedCampaignLog;

    function uid() {
      return crypto.randomUUID
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    }

    function getOwningPlayerId(actor) {
      if (!actor) return null;
      const owner = game.users.find((u) => !u.isGM && actor.testUserPermission(u, "OWNER"));
      return owner?.id ?? null;
    }

    // Deterministic fallback color for an owner id that doesn't resolve to a
    // real, currently-known Foundry user - a synthetic dummy-data id (see
    // getDummyPlayerSource()), or a real id from an imported session that
    // isn't in THIS world's roster (a player who left, or data imported from
    // a different game). Hashing the id itself keeps the color stable across
    // renders and reloads with no state to persist, and two different
    // unresolvable ids reliably land on two different colors instead of
    // every one of them collapsing onto the same flat grey.
    function getCombatantColor(ownerId) {
      if (ownerId) return game.users.get(ownerId)?.color.css ?? hashToHex(ownerId);
      const gm = game.users.find((u) => u.isGM && u.active) ?? game.users.find((u) => u.isGM);
      return gm ? gm.color.css : "#c0392b";
    }

    function closeSegment() {
      if (!currentSegment) return;
      liveDirty = true;
      currentSegment.end = currentSegment.end ?? Date.now();
      const prev = segments[segments.length - 1] ?? null;
      if (currentSegment.trigger === "pause" && prev && segMs(currentSegment) < ui.shortMergeThresholdMs) {
        // Too short to be a meaningful pause - absorb it into whatever was
        // running right before instead of leaving a tiny segment behind.
        prev.end = currentSegment.end;
      } else {
        segments.push(currentSegment);
      }
      currentSegment = null;
    }

    // Single source of truth for the Segment shape - every field gets a
    // default here, so a caller (real tracking, a split, dummy data) only
    // has to specify what's actually different from "nothing". Adding a new
    // field means adding it once, here, instead of hunting down every place
    // a segment literal gets built by hand and hoping none get missed.
    function makeSegment(overrides) {
      return {
        id: uid(),
        start: Date.now(),
        end: null,
        trigger: null, // "turn" | "pause" | "unpause" | "resume" | "split" | "backtrack" | "delay-resume"
        combatId: null, // which Combat document this belongs to - used to detect a genuinely new encounter
        round: null, // only known at creation time - can't be reconstructed later from timestamps alone
        turnIndex: null,
        combatantId: null,
        combatantName: "–",
        actorId: null, // stable across the encounter (and across sessions), unlike combatantId
        actorType: null, // combatant.actor.type - raw value, stored as-is; see isPcActorType() for what counts as "a real PC" vs a player-owned summon/pet, which "ownerId !== null" alone can't distinguish
        ownerId: null,
        initiative: null, // combatant.initiative at creation time - the signal switchTurn() uses to tell a genuine mid-round reorder (PF2e's defeat/delay reorder rules) from a GM just navigating backward, see there
        overrideOwnerId: null, // manual reassignment to a specific player, wins over ownerId
        defeated: false,
        category: "player",
        ...overrides,
      };
    }

    function openSegment(trigger, combatant, combat = null) {
      liveDirty = true;
      const prev = segments[segments.length - 1] ?? null;
      const ownerId = getOwningPlayerId(combatant?.actor);
      currentSegment = makeSegment({
        trigger,
        combatId: combat?.id ?? null,
        round: combat?.round ?? null,
        turnIndex: combat?.turn ?? null,
        combatantId: combatant?.id ?? null,
        combatantName: combatant?.name ?? combatant?.token?.name ?? "–",
        actorId: combatant?.actor?.id ?? null,
        actorType: combatant?.actor?.type ?? null,
        ownerId,
        initiative: combatant?.initiative ?? null,
        defeated: combatant?.isDefeated ?? false,
        category: defaultCategory(trigger, prev, ownerId, ui.setupPauseThresholdMs),
      });
    }

    // Manually split the currently running segment right now, e.g. to carve
    // out an Attack of Opportunity or similar interrupt during someone's
    // turn. The new segment keeps the same technical identity (still "whoever
    // is on the clock") until you explicitly reassign it via the player
    // picker - it does NOT count as a new turn (trigger "split" is excluded
    // from turnCount, same as "unpause"/"resume").
    function splitCurrentSegment() {
      if (!currentSegment) return;
      const carryOver = { ...currentSegment }; // copy before closeSegment() mutates the original's `end`
      closeSegment();
      // Ending a reassignment (e.g. closing out a reaction handed to someone
      // else) also has to drop the "player" category that reassignment
      // forced onto the segment - otherwise a still-unowned technical turn
      // (a monster) is left mislabeled "Player" with nobody actually
      // credited, instead of reverting to defaultCategory()'s normal "gm".
      // An ordinary continuation split (no reassignment in play) keeps its
      // category untouched, same as always.
      const reassigned = !!carryOver.overrideOwnerId;
      currentSegment = makeSegment({
        ...carryOver, // same technical identity and category - a split is a continuation, not a reclassification
        id: uid(),
        start: Date.now(),
        end: null,
        trigger: "split",
        overrideOwnerId: null, // a split does NOT inherit a manual reassignment - it reverts to the technical owner
        ...(reassigned ? { category: defaultCategory("split", carryOver, carryOver.ownerId) } : {}),
      });
      selectedSession = "current";
      persist();
    }

    // The retroactive equivalent of splitCurrentSegment(), for a reaction
    // (or similar) noticed only after the tracker already moved on - carves
    // a brand-new segment out of one end of an already-CLOSED segment
    // instead of the live running one. `fromEnd: true` takes the carved
    // time off the segment's tail (the common case - something was missed
    // near the end of that turn); false takes it off the head instead.
    // Same technical-identity carryover and category recompute as a live
    // split - the new segment starts out at the default for its (unchanged)
    // ownerId, then gets manually recategorized/reassigned same as always.
    // Works on the CURRENTLY SELECTED session, live or archived alike (see
    // getSelectedSessionData()), same as a category reassignment does.
    // Returns the id of whichever piece ends up as this turn's structural
    // opener (see the fromEnd:false branch below) - i.e. buildDisplayGroups()'s
    // resulting group key - so the caller can force that group open. A
    // group that was a single segment before this call renders collapsed by
    // default the instant it becomes two (groupHTML()'s multi-segment
    // branch starts closed, with no category chip on the collapsed header
    // at all) - without re-expanding it, the segment you just split lands
    // behind a header with no visible way to categorize or reassign either
    // half. Returns null on failure (not enough room, or seg not found).
    function insertRetroactiveSplit(seg, durationMs, fromEnd) {
      if (!seg || seg.end == null) return null;
      const totalDur = seg.end - seg.start;
      const clamped = Math.min(durationMs, totalDur - MIN_SEGMENT_MS);
      if (clamped < MIN_SEGMENT_MS) return null; // not enough room to carve anything out
      const { segs } = getSelectedSessionData();
      const idx = segs.indexOf(seg);
      if (idx === -1) return null;
      const boundary = fromEnd ? seg.end - clamped : seg.start + clamped;
      // Spread seg itself (like splitCurrentSegment()'s carryOver) rather
      // than hand-listing its fields - makeSegment()'s whole point is that
      // a field added to the Segment shape later only needs updating in one
      // place. Hand-listing here already needed a second update the moment
      // `initiative` was added; the next field would silently default to
      // missing instead of copying from seg, with no error.
      const newSeg = makeSegment({
        ...seg,
        id: uid(),
        start: fromEnd ? boundary : seg.start,
        end: fromEnd ? seg.end : boundary,
        trigger: "split",
        overrideOwnerId: null,
        category: defaultCategory("split", seg, seg.ownerId, ui.setupPauseThresholdMs),
      });
      if (fromEnd) {
        seg.end = boundary;
        segs.splice(idx + 1, 0, newSeg);
      } else {
        // The new piece now sits FIRST chronologically, taking the position
        // that used to structurally open this turn - it has to inherit
        // whatever role seg's own trigger played there ("turn"/"resume"/
        // "delay-resume" if seg WAS the group's/slot's opener, "split"/
        // "backtrack" if it wasn't), or buildDisplayGroups()/buildTurnSlots()
        // would misattribute it to whatever ran immediately before instead
        // of treating it as part of this same turn - "split" alone (which
        // never opens a group/slot) is only correct for the fromEnd branch,
        // where the original opener stays in its original first position.
        // The shrunk remainder becomes a plain "split" continuation, same
        // as the live ✂️ button already produces.
        newSeg.trigger = seg.trigger;
        seg.trigger = "split";
        seg.start = boundary;
        segs.splice(idx, 0, newSeg);
      }
      markSelectedSessionDirty();
      // fromEnd: seg keeps its original (possibly opening) trigger and stays
      // first - it's still the opener. fromEnd:false: newSeg just took over
      // that role (see the trigger swap above) - it's the opener now.
      return fromEnd ? seg.id : newSeg.id;
    }

    // Recombines two adjacent, closed segments into one - the inverse of a
    // split. Only offered between segments that are genuinely contiguous
    // (prevSeg.end === nextSeg.start) AND in the same round (crossing a
    // round boundary would corrupt buildTurnSlots()'s round accounting the
    // same way a stray reorder would) AND both already closed - the live
    // segment already has its own Split button and isn't a merge partner
    // here, same "CLOSED segments only" scoping insertRetroactiveSplit()
    // already uses.
    // `ownerSeg` (prevSeg or nextSeg) is whichever side's identity survives -
    // category, overrideOwnerId, combatantId/Name, ownerId, actorType/Id,
    // defeated, turnIndex all come from it via the makeSegment() spread. The
    // merged segment always spans prevSeg's start through nextSeg's end, and
    // takes EVERY field from ownerSeg - trigger included - via the
    // makeSegment() spread. Trigger has to follow the same identity that
    // wins, not always prevSeg's: a "turn"/"resume"/"delay-resume" trigger
    // is only meaningful in the context of the specific combatant it
    // belongs to (lastSegmentForCombatantInRound()/buildTurnSlots()'s
    // openSlotByKey are both keyed by combatantId+round) - forcing prevSeg's
    // structural trigger onto a merged segment that took nextSeg's identity
    // (a different combatant entirely, e.g. merging across a "backtrack")
    // would fabricate a phantom turn slot for whoever prevSeg's trigger
    // implied, opened under someone else's identity. Returns the merged
    // segment's id, or null if the pair isn't a valid merge target.
    function mergeSegments(prevSeg, nextSeg, ownerSeg) {
      if (!prevSeg || !nextSeg || prevSeg.end == null || nextSeg.end == null) return null;
      if (prevSeg.end !== nextSeg.start) return null;
      if (prevSeg.round !== nextSeg.round) return null;
      const { segs } = getSelectedSessionData();
      const idx = segs.indexOf(prevSeg);
      if (idx === -1 || segs.indexOf(nextSeg) !== idx + 1) return null;
      const merged = makeSegment({ ...ownerSeg, id: uid(), start: prevSeg.start, end: nextSeg.end });
      segs.splice(idx, 2, merged);
      markSelectedSessionDirty();
      return merged.id;
    }
    // Two segments merge "for free" (no picker) exactly when they'd already
    // display identically - same category, same effective owner, same
    // technical combatant - AND actually satisfy mergeSegments()'s own
    // round-equality guard, so this fast path is never offered for a merge
    // that would just fail with a "couldn't merge those" toast (a backtrack
    // segment can carry an earlier round than its chronological neighbor -
    // same category/owner/combatant is not enough on its own to promise a
    // successful merge). Anything else needs an explicit choice of which
    // identity survives (renderSegments()'s merge-confirm bar branches on
    // this) - merging silently would either drop a manual reassignment or a
    // category flag without anyone choosing that.
    function segmentsHaveSameIdentity(a, b) {
      return a.category === b.category && a.overrideOwnerId === b.overrideOwnerId && a.combatantId === b.combatantId && a.round === b.round;
    }

    // Carves a brand-new segment out of an arbitrary [startMs, startMs+durMs)
    // span inside an already-closed segment, then immediately applies
    // category/overrideOwnerId to it - the segment-list timeline's
    // click-and-drag-to-select gesture (see renderSegments()), for e.g. an
    // Attack of Opportunity buried in the middle of someone else's turn.
    // Built entirely out of up to two calls to insertRetroactiveSplit()
    // rather than a new three-way split primitive, so the exact same vetted
    // trigger-inheritance/category-recompute logic governs both new
    // boundaries. Both calls mutate `seg` itself IN PLACE (per
    // insertRetroactiveSplit()'s own contract: the ORIGINAL object is always
    // the piece that shrinks, in both its fromEnd branches) rather than ever
    // returning a *different* object to track - so `seg` is still the right
    // reference to reassign at the end regardless of which branches ran.
    // First call (if the span doesn't already reach the segment's own end)
    // carves the trailing remainder off, shrinking `seg` down to
    // [0, startMs+durMs). Second call (if the span doesn't already start at
    // 0) carves the leading remainder off THAT, shrinking `seg` down to
    // exactly the requested span. Either step is skipped when the span
    // already touches that edge, so a span touching one edge costs only one
    // real cut, not two, and a span that's already the segment's ENTIRE
    // extent costs zero - just a plain reassignment. Returns `seg.id` (only
    // its category/overrideOwnerId ever change - its own id never does), or
    // null on failure (not enough room on either side - the same
    // MIN_SEGMENT_MS floor insertRetroactiveSplit() already enforces applies
    // to each cut individually, reused here for free).
    function carveSpan(seg, startMs, durMs, category, overrideOwnerId) {
      if (!seg || seg.end == null) return null;
      const totalDur = seg.end - seg.start;
      const originalStart = seg.start;
      const tailRemainder = totalDur - startMs - durMs;
      if (tailRemainder > 0 && !insertRetroactiveSplit(seg, tailRemainder, true)) return null;
      if (startMs > 0 && !insertRetroactiveSplit(seg, startMs, false)) return null;
      seg.category = category;
      seg.overrideOwnerId = overrideOwnerId ?? null;
      markSelectedSessionDirty();
      // Each insertRetroactiveSplit() call clamps its own cut to
      // MIN_SEGMENT_MS rather than failing outright when the exact request
      // would leave one side too short - two clamped cuts in sequence can
      // silently land seg on a different span than what was actually
      // requested. Surface it rather than pretending the exact span was
      // honored - the safety floor still wins, the user just gets told.
      if (seg.start - originalStart !== startMs || segMs(seg) !== durMs) {
        toast(`Adjusted slightly to keep both sides at least ${formatDuration(Math.round(MIN_SEGMENT_MS / 1000))}.`);
      }
      return seg.id;
    }


    function reconcileWithLiveState() {
      const liveCombat = game.combat ?? null;
      const liveCombatant = liveCombat?.combatant ?? null;
      const liveCombatantId = liveCombatant?.id ?? null;
      const livePaused = liveCombat ? game.paused : false; // pause outside combat doesn't count
      const currentIsPause = currentSegment?.trigger === "pause";

      if (currentSegment && currentSegment.combatantId === liveCombatantId && currentIsPause === livePaused) {
        return;
      }
      // Same short-pause merge as every other close path - the threshold is
      // judged purely on the pause segment's own wall-clock duration, which is
      // exactly as meaningful whether it's being closed live or caught here
      // (e.g. right after a page reload), so a brief pause doesn't survive as
      // its own tiny segment just because of which path happened to close it.
      closeSegment();
      if (!liveCombat) return; // no combat -> track nothing, currentSegment stays null
      if (livePaused) {
        openSegment("pause", liveCombatant, liveCombat);
      } else if (liveCombatant) {
        openSegment("resume", liveCombatant, liveCombat);
      }
    }
    reconcileWithLiveState();

    // A brand new session starts automatically as soon as we detect the
    // ACTUAL Combat id has changed from whatever the current session was
    // tracking - this is more robust than relying on the "combatStart" hook
    // alone (which may not fire for every reset-and-restart edge case).
    let selectedSession = "current"; // "current" | an archived session's id - display only, NOT the live data
    let playerPickerSegId = null; // which segment's player-reassignment picker is expanded, if any

    // Evicts the oldest archived sessions beyond ui.maxArchivedSessions -
    // called both right after a new one is added, and immediately when the
    // user lowers the cap in renderArchiveList() (so a lowered cap takes
    // effect right away rather than waiting for the next archive event).
    // Manifest row and storage key are removed together so nothing orphaned
    // is left behind.
    function enforceArchiveCap() {
      const cap = Math.max(1, ui.maxArchivedSessions);
      const evictedSessions = [];
      while (archiveManifest.length > cap) {
        const evicted = archiveManifest.pop();
        localStorage.removeItem(archivedSessionKey(evicted.id));
        invalidateViewedArchive(evicted.id);
        if (selectedSession === evicted.id) selectedSession = "current";
        manifestDirty = true;
        evictedSessions.push(evicted);
      }
      if (evictedSessions.length === 1) {
        toast(`Archived session limit (${cap}) reached - oldest session (${formatArchiveLabel(evictedSessions[0].startedAt)}) removed.`);
      } else if (evictedSessions.length > 1) {
        toast(`Archived session limit (${cap}) reached - removed ${evictedSessions.length} older sessions.`);
      }
    }

    // Adds a brand-new archived session (a live archive, or an "import as new"
    // action - see importSessionFromFile()), enforcing ui.maxArchivedSessions
    // via enforceArchiveCap().
    function addArchivedSession(startedAt, endedAt, segs) {
      const id = uid();
      writeArchivedSession(id, segs);
      archiveManifest.unshift({ id, startedAt, endedAt });
      manifestDirty = true;
      enforceArchiveCap();
      return id;
    }

    function archiveSessionIfNeeded() {
      closeSegment();
      if (!segments.length) return;
      const endedAt = Date.now();
      addArchivedSession(segments[0].start, endedAt, segments);
      appendCampaignLogSession(campaignLogEntry(endedAt, sessionTotalMs(segments), gmRoundStats(segments).roundCount, perCombatantStats(segments)));
      segments = [];
      currentSegment = null;
      liveDirty = true; // segments/currentSegment just reset to empty
      selectedSession = "current"; // focus the new session
      // Same reset a manual tab switch already does (see renderTabs()) - a
      // fresh session's segments get fresh ids so there's no collision risk
      // either way, but this bounds liveGroupsSeeded's growth to one
      // session's worth of turns instead of the whole page's lifetime.
      expandedGroups = new Set();
      liveGroupsSeeded = new Set();
    }

    function getSelectedSessionData() {
      if (selectedSession === "current") return { segs: segments, current: currentSegment };
      ensureViewedArchiveLoaded();
      return { segs: viewedArchive?.segments ?? [], current: null };
    }
    // localStorage.getItem is synchronous, but re-parsing an archived
    // session's JSON on every render tick would be wasteful - this only
    // reloads when the selection actually changed since the last call.
    function ensureViewedArchiveLoaded() {
      if (viewedArchive && viewedArchive.id === selectedSession) return;
      viewedArchive = { id: selectedSession, segments: loadArchivedSessionSegments(selectedSession) };
    }
    // Forces the next ensureViewedArchiveLoaded() to reload from storage -
    // needed after a write to an archived session's key that didn't go
    // through the in-memory viewedArchive object itself (import, undo,
    // eviction), so a stale cached copy doesn't linger on screen.
    function invalidateViewedArchive(id) {
      if (viewedArchive?.id === id) viewedArchive = null;
    }

    // This combatant's own most recent segment from the given round, if
    // any - a plain backward scan of the flat session timeline (not
    // buildTurnSlots()'s grouped view), since switchTurn() needs to know
    // per-COMBATANT history, not per-slot. No early-exit on round mismatch:
    // a "backtrack"/"delay-resume" segment can carry a different round than
    // its chronological neighbors (see buildTurnSlots()), so only an exact
    // combatantId+round match is a safe stopping signal.
    function lastSegmentForCombatantInRound(combatantId, round) {
      if (!combatantId || round == null) return null;
      for (let i = segments.length - 1; i >= 0; i--) {
        const s = segments[i];
        if (s.combatantId === combatantId && s.round === round) return s;
      }
      return null;
    }

    // Anyone Foundry's tracker jumped straight past, within the same round,
    // without ever making them `combat.combatant` themselves - a
    // system-level auto-skip (PF2e: knocked unconscious before their own
    // turn, reinserted right after whoever downed them) otherwise leaves no
    // trace at all. Compares the PREVIOUS combatant's position in the
    // CURRENT `combat.turns` array (not a remembered index - the array
    // itself can resort) against the new one; only within the same round,
    // since the order can legitimately reshuffle across a round boundary,
    // making a cross-round position comparison unreliable (skipped this
    // scope for now - the rarer case anyway). Each skipped combatant gets
    // an instant "turn" of their own via a plain open+immediately-close
    // cycle - real turn credit, ~0 duration, the same treatment a defeated
    // NPC's instant-skip already gets (and if the reason they were skipped
    // IS being defeated, isRealTurn() already excludes them from turn
    // averages the same way, with no special-casing needed here) - so every
    // other field (ownerId, actorType, initiative, defeated...) is
    // populated exactly the way openSegment() always populates it.
    // turnIndex ends up wrong for these (openSegment() always reads the
    // CURRENT combat.turn, not this combatant's own actual position) - left
    // as-is since nothing reads turnIndex today, only round/combatantId do.
    function recordSkippedCombatants(combat, prevCombatantId, prevRound) {
      if (!prevCombatantId || combat?.round !== prevRound) return;
      const turns = combat?.turns;
      const newIdx = combat?.turn;
      if (!turns || newIdx == null) return;
      const prevIdx = turns.findIndex((c) => c.id === prevCombatantId);
      if (prevIdx === -1 || newIdx <= prevIdx + 1) return; // nothing skipped
      for (const combatant of turns.slice(prevIdx + 1, newIdx)) {
        openSegment("turn", combatant, combat);
        currentSegment.end = currentSegment.start;
        closeSegment();
      }
    }

    // Shared by both the silent (tier 1) and recoverable (tier 2) fold
    // paths in switchTurn() below - discards priorThisRound and everything
    // recorded after it (an innocent bystander combatant skipped past
    // entirely, say) plus whatever's currently running, and reopens this
    // combatant's turn from scratch, back-dated to when the episode actually
    // began. `recoverable` additionally snapshots what got discarded and
    // shows an Undo toast that can restore it (see undoTurnCorrectionFold())
    // - only worth the bookkeeping for tier 2, where there's real doubt
    // about whether this was actually a genuine backtrack.
    function foldTurnCorrection(combat, priorThisRound, recoverable) {
      const idx = segments.indexOf(priorThisRound);
      const removed = idx !== -1 ? segments.splice(idx) : [];
      // currentSegment (whoever we jumped ahead to) was never pushed to
      // `segments` - captured here, closed as of right now, or it's lost
      // the moment currentSegment is reassigned below.
      const abandoned = currentSegment ? { ...currentSegment, end: Date.now() } : null;
      liveDirty = true;
      currentSegment = null;
      openSegment("turn", combat?.combatant ?? null, combat);
      currentSegment.start = priorThisRound.start;
      if (recoverable) {
        const snapshot = {
          removed,
          abandoned,
          newSegId: currentSegment.id,
          combatId: combat?.id ?? null,
        };
        toast(
          `Folded a quick turn-order correction into ${currentSegment.combatantName}'s turn.`,
          "Undo",
          () => undoTurnCorrectionFold(snapshot),
          60000,
        );
      }
    }

    // Reverses foldTurnCorrection(recoverable=true): puts back whatever it
    // discarded (in their original chronological order, right before the
    // segment it opened in their place), and relabels that segment
    // "backtrack" - i.e. reconstructs exactly what switchTurn() would have
    // recorded had the fold never happened. Silently gives up if a new
    // encounter has started since (archiveSessionIfNeeded() already moved
    // this combat's data to an archived session, so there's nothing live
    // left to patch) - a stale 60-second-old Undo button is a much smaller
    // problem than corrupting an unrelated session's data.
    function undoTurnCorrectionFold(snapshot) {
      const liveCombatId = currentSegment?.combatId ?? segments[segments.length - 1]?.combatId ?? null;
      if (liveCombatId !== snapshot.combatId) return;
      const restored = snapshot.abandoned ? [...snapshot.removed, snapshot.abandoned] : snapshot.removed;
      if (!restored.length) return;
      const insertAt = segments.findIndex((s) => s.id === snapshot.newSegId);
      segments.splice(insertAt === -1 ? segments.length : insertAt, 0, ...restored);
      const target = currentSegment?.id === snapshot.newSegId
        ? currentSegment
        : segments.find((s) => s.id === snapshot.newSegId);
      if (target) {
        target.trigger = "backtrack";
        target.category = defaultCategory("backtrack", null, target.ownerId);
      }
      liveDirty = true;
      persist();
      toast("Restored as a backtrack.");
      renderPanel();
    }

    function switchTurn(combat) {
      const newCombatId = combat?.id ?? null;
      const hasExistingData = !!currentSegment || segments.length > 0;
      const knownCombatId = currentSegment?.combatId ?? segments[segments.length - 1]?.combatId ?? null;
      // Mismatch if there's existing data and its recorded combat id doesn't
      // match the live one - including the case where old data has NO
      // combatId at all (e.g. persisted by a script version from before this
      // field existed). Missing != known real id counts as "different".
      if (newCombatId && hasExistingData && knownCombatId !== newCombatId) {
        archiveSessionIfNeeded();
      }
      // Foundry's turn tracker can visit the same round-position twice for
      // reasons that mean very different things:
      // - Both the GM and a player clicking "next turn" within a moment of
      //   each other skips a combatant entirely. If the GM catches and
      //   reverts it within ui.shortMergeThresholdMs, it's discarded
      //   outright - see isQuickTurnCorrection(). A slower catch, up to
      //   ui.backtrackRecoverableThresholdMs, gets the same treatment but
      //   recoverably (an Undo toast) - see isSoftTurnCorrection() and
      //   foldTurnCorrection(). Neither is worth "backtrack"'s own
      //   bookkeeping - most of the time it's just the DM reorganizing the
      //   tracker, not a real second turn for anyone.
      // - A GM navigating backward to fix a mistake further out than either
      //   of those windows (revisiting a combatant who already had a real
      //   turn this round, nothing about their own position actually
      //   changed) - not a genuinely new turn, see "backtrack" in
      //   isTurnStart()/buildDisplayGroups().
      // - A genuine mid-round reorder - PF2e's rule that a defeated PC's
      //   remaining turn relocates to right after whoever downed them, or a
      //   delayed combatant re-inserting themselves wherever they choose to
      //   act. Both change that combatant's own `initiative` score, which is
      //   what actually reorders the tracker - so that's the signal used
      //   here, not raw turn-index position (a legitimate reorder can move
      //   backward just as easily as a GM's own mistake can). A delayed
      //   combatant's return is "delay-resume": buildTurnSlots() reattaches
      //   it to the announce-delay turn it's completing instead of counting
      //   a second turn (see there), but it still gets its own row in the
      //   segment list (opensDisplayGroup()).
      // - Simply the first time this combatant has come up this round at
      //   all (including catching up on a combatant skipped past entirely)
      //   - always a genuine "turn", regardless of what the raw position
      //   looks like relative to whatever ran immediately before it.
      const newCombatantId = combat?.combatant?.id ?? null;
      const newRound = combat?.round ?? null;
      const newInitiative = combat?.combatant?.initiative ?? null;
      const priorThisRound = lastSegmentForCombatantInRound(newCombatantId, newRound);

      const nowMs = Date.now();
      if (isQuickTurnCorrection(priorThisRound, newInitiative, nowMs, ui.shortMergeThresholdMs)) {
        // It was never really anyone else's turn or a second turn for this
        // combatant; it was one turn that started a little chaotically.
        foldTurnCorrection(combat, priorThisRound, false);
        return;
      }
      if (isSoftTurnCorrection(priorThisRound, newInitiative, nowMs, ui.shortMergeThresholdMs, ui.backtrackRecoverableThresholdMs)) {
        // Same treatment, but slow enough that it might actually have been
        // a genuine backtrack - fold it for now, with an Undo toast in case
        // that guess is wrong.
        foldTurnCorrection(combat, priorThisRound, true);
        return;
      }

      const trigger = !priorThisRound ? "turn"
        : priorThisRound.initiative !== newInitiative ? "delay-resume"
        : "backtrack";
      // Captured before closeSegment() clears currentSegment - needed by
      // recordSkippedCombatants() below to find the previous combatant's
      // own position in the current combat.turns array.
      const prevCombatantId = currentSegment?.combatantId ?? null;
      const prevRound = currentSegment?.round ?? null;
      closeSegment();
      recordSkippedCombatants(combat, prevCombatantId, prevRound);
      openSegment(trigger, combat?.combatant ?? null, combat);
    }

    Hooks.on("combatStart", (combat) => switchTurn(combat));
    Hooks.on("updateCombat", (combat, changed) => {
      if ("turn" in changed || "round" in changed) switchTurn(combat);
    });
    Hooks.on("deleteCombat", () => closeSegment());
    Hooks.on("deleteCombatant", (combatant) => {
      // Some modules auto-delete a combatant as soon as it's defeated (instead
      // of just flagging it defeated and leaving it in the tracker). Treat
      // that the same way as an already-defeated combatant: the current
      // segment is marked defeated (excluded from every aggregate) before
      // reconcileWithLiveState() closes it out and picks up whatever's next.
      if (currentSegment?.combatantId === combatant.id) {
        liveDirty = true;
        currentSegment.defeated = true;
        reconcileWithLiveState();
      }
    });
    Hooks.on("pauseGame", (paused) => {
      if (!game.combat) return; // pausing outside of combat isn't tracked
      const active = game.combat.combatant ?? null;
      closeSegment();
      openSegment(paused ? "pause" : "unpause", active, game.combat);
    });

    // Some modules hide an NPC's real name until a reveal condition is met
    // (an "unidentified creature" system, say), then rename the combatant
    // later. combatantName is captured once at segment creation and never
    // re-read on its own (see Segment in AGENTS.md), so without this a
    // reveal would leave every already-created segment showing the old,
    // hidden name forever - checked once per render tick against the LIVE
    // combat and propagated backward onto every segment for that combatant
    // in the CURRENTLY TRACKED session (segments/currentSegment directly,
    // not allSegments() - this must stay tied to the live data regardless of
    // which tab is selected for viewing). An archived session's combat no
    // longer exists live to compare against, so it can't be fixed there.
    function syncCombatantNames() {
      const combat = game.combat;
      if (!combat) return;
      const liveSegs = currentSegment ? [...segments, currentSegment] : segments;
      for (const c of combat.combatants) {
        const liveName = c.name ?? c.token?.name ?? null;
        if (!liveName) continue;
        for (const seg of liveSegs) {
          if (seg.combatantId === c.id && seg.combatantName !== liveName) {
            seg.combatantName = liveName;
            liveDirty = true;
          }
        }
      }
    }

    // ---- Derived stats (always for the SELECTED session) ----
    function allSegments() {
      const { segs, current } = getSelectedSessionData();
      return current ? [...segs, current] : segs;
    }
    function findSegment(id) {
      return allSegments().find((s) => s.id === id) ?? null;
    }
    // A segment mutated in place (category/owner reassignment) belongs to
    // whichever storage key the currently viewed session lives in - findSegment()
    // can resolve to an archived session's segment just as easily as a live one.
    function markSelectedSessionDirty() {
      if (selectedSession === "current") liveDirty = true;
      else archiveDirty = true;
    }

    // One player's turn/entity-time breakdown. "In-turn" = time during a slot
    // this owner was structurally designated for (their own turn, or one of
    // their controlled entities' turns - e.g. a necromancer's summons).
    // "Out-of-turn" = time reassigned to them from someone else's slot (e.g.
    // an Attack of Opportunity). turnCount/byEntity only count designated
    // slots, never out-of-turn credit, so reassignment can't inflate them.
    // Kept inside init() (unlike the other aggregators, now above the
    // waitForFoundryReady bootstrap) because it resolves ownerName()/
    // getCombatantColor() from game.users, so it can't be made fully
    // closure-free - but still takes segs as a parameter like the others,
    // so it can be pointed at any session's data, not just whatever's
    // currently selected.
    function perCombatantStats(segs) {
      const map = new Map();
      const getOwner = (id) => {
        if (!map.has(id)) {
          map.set(id, {
            id, name: ownerName(id), color: getCombatantColor(id),
            totalMs: 0, turnCount: 0, inTurnMs: 0, outOfTurnMs: 0, pausedMs: 0, byEntity: new Map(),
          });
        }
        return map.get(id);
      };
      // seg's own combatantId/combatantName/actorType, not the slot's - an
      // out-of-turn credit's entity is whichever combatant actually did the
      // acting (e.g. the monster a redirected defeated-NPC segment came
      // from), which can differ from the owner's other entities entirely.
      // name goes through disambiguatedName() the same way gmTotalStats()'s
      // byEntity does - a player controlling two same-named summons is rare,
      // but the same session-wide letters map keeps it consistent if it
      // ever collides with an entity shown in the GM's own breakdown too.
      const letters = disambiguatorsByCombatant(segs);
      const getEntity = (owner, seg) => {
        if (!owner.byEntity.has(seg.combatantId)) {
          owner.byEntity.set(seg.combatantId, {
            combatantId: seg.combatantId, name: disambiguatedName(seg.combatantName, seg.combatantId, letters), actorType: seg.actorType,
            inTurnMs: 0, outOfTurnMs: 0, pausedMs: 0, turnCount: 0,
          });
        }
        return owner.byEntity.get(seg.combatantId);
      };

      const lastLiveOwner = lastLiveOwnerByCombatant(segs);
      for (const slot of buildTurnSlots(segs)) {
        const opening = slot.segments[0];
        if (slot.designatedOwner && isRealTurn(opening) && isTurnStart(opening) && slotHasOwnPlayerTime(slot)) {
          const owner = getOwner(slot.designatedOwner);
          owner.turnCount += 1;
          getEntity(owner, opening).turnCount += 1;
        }
        for (const seg of slot.segments) {
          // "gm" included alongside "player" - a defeated, genuinely-unowned
          // combatant's instant-skip can still be category "gm" (its own
          // default) while effectiveOwner() redirects it to whoever last
          // owned one of its real turns; excluding "gm" here would drop
          // that credit instead of crediting the right player.
          if ((seg.category !== "player" && seg.category !== "gm") || !hasCombatContext(seg)) continue;
          const owner = effectiveOwner(seg, lastLiveOwner);
          if (!owner) continue; // unclaimed -> npcAggregate/gmTotalStats instead
          const e = getOwner(owner);
          const entity = getEntity(e, seg);
          const ms = segMs(seg);
          e.totalMs += ms;
          if (seg.trigger === "pause") { e.pausedMs += ms; entity.pausedMs += ms; }
          if (owner === slot.designatedOwner) {
            e.inTurnMs += ms;
            entity.inTurnMs += ms;
          } else {
            e.outOfTurnMs += ms;
            entity.outOfTurnMs += ms;
          }
        }
      }
      return [...map.values()].map((e) => ({ ...e, byEntity: [...e.byEntity.values()] }));
    }

    // ---- Dummy data (only if the current session is empty) ----

    const randomTurnDurationMs = () => randomGaussianDurationMs(30_000, 210_000);
    const randomPauseDurationMs = () => randomGaussianDurationMs(30_000, 60_000);

    // Always uses every real (non-GM) user the world actually has - not
    // capped at 3 - so the preview reflects the actual campaign roster.
    // Padded up to 3 total with synthetic placeholder players when there
    // aren't enough real ones: `dummy-owner-<Name>` never collides with a
    // real Foundry user id, and ownerName()/getCombatantColor() both
    // know how to resolve it (name straight out of the id, color via a
    // stable hash) - so a 1-player world still gets 2 distinct placeholder
    // people instead of a bare grey "?", but never fakes over a real player.
    function getDummyPlayerSource() {
      const realPlayers = game.users.filter((u) => !u.isGM).map((u) => ({ name: u.name, ownerId: u.id }));
      const needed = Math.max(0, 3 - realPlayers.length);
      const synthetic = ["Aria", "Boro", "Cass"].slice(0, needed).map((name) => ({ name, ownerId: `dummy-owner-${name}` }));
      return [...realPlayers, ...synthetic];
    }

    function generateDummySegments() {
      const players = getDummyPlayerSource();
      const monsters = [
        { name: "Goblin A" },
        { name: "Goblin B" },
        { name: "Ogre" },
      ];
      // Round-robin interleave - works for any player count, not just 3.
      const order = [];
      const maxLen = Math.max(players.length, monsters.length);
      for (let i = 0; i < maxLen; i++) {
        if (players[i]) order.push(players[i]);
        if (monsters[i]) order.push(monsters[i]);
      }

      const out = [];
      let t = Date.now() - 15 * 60 * 1000;
      for (let round = 0; round < 3; round++) {
        for (const [turnIndex, entry] of order.entries()) {
          const isPC = !!entry.ownerId;
          const actorType = isPC ? PC_ACTOR_TYPE : "npc";
          const dur = randomTurnDurationMs();
          out.push(makeSegment({
            start: t, end: t + dur, trigger: "turn",
            combatantId: `dummy-${entry.name}`, combatantName: entry.name,
            round: round + 1, turnIndex, // Foundry rounds are 1-indexed, turn index is 0-indexed
            ownerId: entry.ownerId ?? null, actorType,
            category: isPC ? "player" : "gm", // matches defaultCategory() - an unowned combatant's own turn is the GM's by default
            defeated: !isPC && round === 2 && entry.name === "Goblin A",
          }));
          t += dur;
          if (Math.random() < 0.25) {
            const pauseDur = randomPauseDurationMs();
            out.push(makeSegment({
              start: t, end: t + pauseDur, trigger: "pause",
              combatantId: `dummy-${entry.name}`, combatantName: entry.name,
              round: round + 1, turnIndex,
              ownerId: entry.ownerId ?? null, actorType,
              category: entry.ownerId ? "player" : (Math.random() < 0.5 ? "setup" : "gm"),
            }));
            t += pauseDur;
          }
        }
      }
      return out;
    }

    function loadDummyData() {
      if (selectedSession !== "current") {
        toast("Switch to the “Now” tab first.");
        return;
      }
      if (segments.length || currentSegment) {
        toast("This session already has data. Start a new session first.");
        return;
      }
      segments = generateDummySegments();
      currentSegment = null;
      liveDirty = true;
      persist();
      toast("Dummy data loaded.");
    }

    // All players worth offering in the reassignment picker: currently in
    // combat, plus anyone already seen in this session (in case they left).
    function getCombatPlayers() {
      const seen = new Map();
      const combat = game.combat;
      if (combat) {
        for (const c of combat.combatants) {
          const ownerId = getOwningPlayerId(c.actor);
          if (!ownerId || seen.has(ownerId)) continue;
          seen.set(ownerId, { ownerId, name: game.users.get(ownerId)?.name ?? c.name, color: getCombatantColor(ownerId) });
        }
      }
      for (const seg of allSegments()) {
        if (seg.ownerId && !seen.has(seg.ownerId)) {
          seen.set(seg.ownerId, { ownerId: seg.ownerId, name: game.users.get(seg.ownerId)?.name ?? seg.combatantName, color: getCombatantColor(seg.ownerId) });
        }
      }
      return [...seen.values()];
    }

    // ---- Chat reports (always self-roll, i.e. whisper to yourself) ----

    // Renders one row's worth of proportional, colored sub-segments sharing
    // a common parent width. A part's label is only drawn when its own
    // share is wide enough to plausibly fit it - a narrow sliver still
    // contributes its color and proportion, just without forcing illegible
    // text into it (per design: show every part, label only where it fits).
    function proportionalSegmentsHtml(parts, minLabelPct) {
      const total = parts.reduce((sum, p) => sum + p.ms, 0) || 1;
      return parts.filter((p) => p.ms > 0).map((p) => {
        const w = (p.ms / total) * 100;
        // Two-tier label: the name when the segment is wide enough to carry
        // it, the duration when it isn't, nothing when even that won't fit.
        // The color is derived from the fill - segments are shaded down to 45%
        // of the base color, so a single fixed label color is unreadable on
        // roughly half of them.
        const text = (p.label && w >= (p.labelPct ?? minLabelPct)) ? p.label
          : (p.altLabel && w >= minLabelPct) ? p.altLabel
          : "";
        const label = text
          ? `<span style="font-size:8px; font-weight:600; color:${labelColorOn(p.color)} !important; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; padding:0 2px;">${text}</span>`
          : "";
        return `<div ${p.title ? `title="${escapeHtml(p.title)}"` : ""} style="width:${w}%; height:100%; background:${p.color} !important;
                     box-shadow:inset 0 1px 0 rgba(255,255,255,0.25) !important;
                     display:flex; align-items:center; justify-content:center; overflow:hidden;">${label}</div>`;
      }).join("");
    }

    // Builds the main (solid, per-entity) bar segments and, only when there's
    // something exceptional to show, a slim aligned indicator row splitting
    // each entity's own column into paused / out-of-turn / in-turn. For an
    // ordinary single-entity player with no paused/out-of-turn time this
    // degenerates to exactly today's single solid bar with no indicator row.
    // The main bar should only visually split entities this owner actually,
    // structurally controls (their own PC, plus any of their own summons/pets
    // that ever had a genuine designated turn) - not an alien combatant whose
    // time only ever reached them via a redirect (e.g. Knut's Attack of
    // Opportunity credited from the Gibbering Mouther's turn). An entity with
    // no inTurnMs of its own never had a designated turn under this owner at
    // all, so its ms folds into the primary entity here - the main bar stays
    // one uniform color for it, and its out-of-turn/paused time still shows
    // up in the indicator row below, merged into the primary's own column
    // instead of getting a separate one. If NO entity has any inTurnMs (this
    // owner only ever received redirected time), there's no genuine "owner
    // entity" to fold into, so nothing is merged.
    function buildPlayerBarRows(e) {
      const owned = mergeAlienEntities(e.byEntity, (en) => isPcActorType(en.actorType));
      const entities = capEntities(owned, (en) => en.inTurnMs + en.outOfTurnMs, (en) => isPcActorType(en.actorType));
      const ordered = orderAndShade(entities, (en) => isPcActorType(en.actorType))
        .map(({ item, shade }) => ({ item, color: darkenHex(e.color, shade) }));
      const showLabels = ordered.length > 1;
      const personTotalMs = entities.reduce((sum, en) => sum + en.inTurnMs + en.outOfTurnMs, 0) || 1;

      const mainParts = ordered.map(({ item, color }) => ({
        ms: item.inTurnMs + item.outOfTurnMs,
        color,
        // Name where it fits, duration where it doesn't - an unlabelled stack
        // of shades tells the reader nothing about who is in it.
        label: showLabels ? escapeHtml(item.name) : null,
        labelPct: 28,
        altLabel: showLabels ? formatDuration(Math.round((item.inTurnMs + item.outOfTurnMs) / 1000)) : null,
        // Always a full-name tooltip, not just for the capped "+N more"
        // slice - a narrow, label-less sliver still needs some way to say
        // what it is.
        title: item.mergedNames ? item.mergedNames.join(", ") : `${item.name} · ${formatDuration(Math.round((item.inTurnMs + item.outOfTurnMs) / 1000))}`,
      }));
      const mainSegs = proportionalSegmentsHtml(mainParts, 12);

      let indicatorRow = "";
      if (e.pausedMs > 0 || e.outOfTurnMs > 0) {
        const cols = ordered.map(({ item, color }) => {
          const entMs = item.inTurnMs + item.outOfTurnMs;
          if (entMs <= 0) return "";
          const colWidth = (entMs / personTotalMs) * 100;
          const pausedMs = Math.min(item.pausedMs, entMs);
          // A segment that's both paused and reassigned out-of-turn would
          // otherwise get counted in both buckets. Paused wins - it describes
          // what the time WAS, while out-of-turn describes who it's charged
          // to - so the overlap is drawn from the out-of-turn bucket first.
          const outOfTurnMs = Math.max(0, item.outOfTurnMs - pausedMs);
          const inTurnPlainMs = Math.max(0, entMs - pausedMs - outOfTurnMs);
          const parts = proportionalSegmentsHtml([
            { ms: pausedMs, color: PAUSED_COLOR }, // fixed, entity-independent - means "paused" everywhere in the report
            { ms: outOfTurnMs, color: OUT_OF_TURN_COLOR }, // fixed, entity-independent - means "out-of-turn" everywhere
            { ms: inTurnPlainMs, color },
          ], Infinity); // never label the indicator row - it's a proportion signal, not a number to read
          return `<div style="width:${colWidth}%; height:100%; display:flex;">${parts}</div>`;
        }).join("");
        indicatorRow = `<div style="display:flex; height:4px; margin-top:1px; border-radius:0 0 4px 4px; overflow:hidden;">${cols}</div>`;
      }

      return { mainSegs, indicatorRow };
    }

    // Same idea as buildPlayerBarRows() but for the combined GM/Monsters bar
    // - one segment per contributing combatant, no indicator row (the GM
    // bucket doesn't track paused/out-of-turn time the way a player does).
    // Deliberately never runs through capEntities() - a player's own
    // controlled entities are usually one or two, so merging the rest into
    // "+N more" barely loses anything, but a GM bar can legitimately have
    // many distinct monsters, and that's exactly the breakdown this bar (and
    // buildGmMonsterBreakdownRows() below it) exists to show - collapsing it
    // away would defeat the point.
    function buildGmBarSegments(gm, gmColor) {
      const ordered = orderAndShade(gm.byEntity, () => false)
        .map(({ item, shade }) => ({ item, color: darkenHex(gmColor, shade) }));
      const showLabels = ordered.length > 1;
      const parts = ordered.map(({ item, color }) => ({
        ms: item.ms,
        color,
        label: showLabels ? escapeHtml(item.name) : null,
        labelPct: 28,
        altLabel: showLabels ? formatDuration(Math.round(item.ms / 1000)) : null,
        title: `${item.name} · ${formatDuration(Math.round(item.ms / 1000))}`,
      }));
      return {
        html: proportionalSegmentsHtml(parts, 12),
        // Handed to buildGmMonsterBreakdownRows() so a monster reads as the
        // same color there as it does in this stacked bar, even though the
        // breakdown re-sorts by time instead of turn order.
        colorByEntity: new Map(ordered.map(({ item, color }) => [item.combatantId, color])),
      };
    }

    // One left-aligned bar per monster underneath the stacked GM bar, sorted
    // by time taken (not turn order, unlike the stack above) so the biggest
    // contributors are easy to spot at a glance. Scaled to the longest
    // individual monster's own time, not the GM's combined total - scaling
    // to the total would leave every bar looking tiny once there are more
    // than a couple of monsters. Never capped, same reasoning as
    // buildGmBarSegments() - the whole point is seeing every monster.
    function buildGmMonsterBreakdownRows(gm, colorByEntity) {
      if (gm.byEntity.length < 2) return ""; // nothing to break down with a single contributor
      const sorted = [...gm.byEntity].sort((a, b) => b.ms - a.ms);
      const maxMs = Math.max(1, ...sorted.map((en) => en.ms));
      const rows = sorted.map((en) => {
        const pct = Math.max(4, Math.round((en.ms / maxMs) * 100));
        const color = colorByEntity.get(en.combatantId) ?? OWNER_MERGED_COLOR;
        return `
          <div style="margin:3px 0;">
            <div style="display:flex; justify-content:space-between; gap:6px; font-size:10px; margin-bottom:1px; opacity:0.8; color:#eee !important;">
              <span title="${escapeHtml(en.name)}" style="min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(en.name)}</span>
              <span style="flex-shrink:0;">${formatDuration(Math.round(en.ms / 1000))}</span>
            </div>
            <div style="background:rgba(255,255,255,0.06) !important; border-radius:3px; height:6px; overflow:hidden;">
              <div style="width:${pct}%; height:100%; background:${color} !important;"></div>
            </div>
          </div>`;
      }).join("");
      return `<div style="margin-top:4px; padding-left:14px; border-left:2px solid rgba(255,255,255,0.08) !important;">${rows}</div>`;
    }

    // Shared card chrome (see hard constraint #2) - the single place the
    // inline-!important styling has to be kept correct, instead of two.
    function wrapCard({ title, subtitle, body }) {
      return `
        <div style="font-family:Signika,sans-serif; font-size:13px; color:#eee !important;
             background:linear-gradient(160deg,#2a2a35,#1b1b22) !important; border:1px solid #45414f !important;
             border-radius:8px; padding:10px 12px;">
          <div style="font-weight:700; letter-spacing:0.3px; margin-bottom:6px; color:#eee !important; display:flex; justify-content:space-between; align-items:baseline;">
            <span>${title}</span>
            <span style="opacity:0.7; font-weight:400; font-size:11px;">${subtitle}</span>
          </div>
          ${body || `<div style="opacity:0.6; color:#eee !important;">No data</div>`}
        </div>`;
    }

    function buildBarsContent() {
      const segs = allSegments();
      // Same entry list the panel summary uses, so the two can never disagree
      // about who is in the session.
      const entries = summaryEntries(segs);
      const max = Math.max(1, ...entries.map((e) => e.totalMs));
      const sessionMs = sessionTotalMs(segs);
      // Player averages come from turnWindowStats() - it fences each
      // player's own out-of-turn credit into the turn-cycle it fell in, so
      // the average always multiplies back out to exactly their total. The
      // GM's average is per ROUND instead (gmRoundStats()) - the GM has no
      // single "own turn" the way a player does, so "combat start through
      // end of round 1", "end of round 1 through end of round 2", etc. is
      // the unit that makes sense there. Both are exact partitions of the
      // relevant total, so neither ever needs an "in-turn only" caveat.
      const turnWindows = turnWindowStats(segs);
      const gmRounds = gmRoundStats(segs);
      let anyIndicator = false;

      const bars = entries.map((e) => {
        const s = Math.round(e.totalMs / 1000);
        const pct = Math.max(4, Math.round((e.totalMs / max) * 100));
        const ofTotal = sessionMs > 0 ? ` · ${Math.round((e.totalMs / sessionMs) * 100)}%` : "";
        const tw = e.kind === "player" ? turnWindows.get(e.id) : null;
        let avg = "";
        if (tw && tw.windows.length) {
          // turnWindowStats() fences on this player's own consecutive turns,
          // which in ordinary play (one turn per combatant per round) lines
          // up with the actual combat round - "/round" here, matching the
          // GM's label, without changing what's being computed.
          avg = ` · Ø ${formatDuration(Math.round(tw.avgMs / 1000))}/round`;
        } else if (e.kind === "gm" && gmRounds.roundCount > 0) {
          avg = ` · Ø ${formatDuration(Math.round(gmRounds.avgMs / 1000))}/round`;
        }

        let fillInner, indicatorRow = "", monsterBreakdown = "";
        if (e.kind === "player") {
          const built = buildPlayerBarRows(e);
          fillInner = built.mainSegs;
          indicatorRow = built.indicatorRow;
          if (indicatorRow) anyIndicator = true;
        } else if (e.kind === "gm") {
          const built = buildGmBarSegments(e, e.color);
          fillInner = built.html;
          monsterBreakdown = buildGmMonsterBreakdownRows(e, built.colorByEntity);
        } else {
          fillInner = `<div style="width:100%; height:100%; background:${e.color} !important;
                             box-shadow:inset 0 1px 0 rgba(255,255,255,0.25) !important;"></div>`;
        }

        return `
          <div style="margin:6px 0;">
            <div style="display:flex; justify-content:space-between; gap:6px; font-size:11px; margin-bottom:2px; color:#eee !important;">
              <span title="${escapeHtml(e.name)}" style="min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:#eee !important;">${e.icon} ${escapeHtml(e.name)}</span>
              <span style="flex-shrink:0; opacity:0.85; color:#eee !important;">${formatDuration(s)}${ofTotal}${avg}</span>
            </div>
            <div style="background:rgba(255,255,255,0.08) !important; border-radius:4px; height:9px; overflow:hidden;">
              <div style="width:${pct}%; height:100%; display:flex;">${fillInner}</div>
            </div>
            ${indicatorRow ? `<div style="width:${pct}%;">${indicatorRow}</div>` : ""}
            ${monsterBreakdown}
          </div>`;
      }).join("");

      // The indicator row's two fixed colors are meaningless to anyone who
      // hasn't read the README - and after "Reveal to Everyone", that's most
      // people who see this. Only rendered when a row actually exists.
      const swatch = (color) => `<span style="display:inline-block; width:7px; height:7px; border-radius:2px;
             background:${color} !important; vertical-align:middle; margin-right:3px;"></span>`;
      const legend = anyIndicator
        ? `<div style="font-size:9px; opacity:0.5; margin-top:8px; color:#eee !important;">
             Thin row: ${swatch(PAUSED_COLOR)}paused · ${swatch(OUT_OF_TURN_COLOR)}out of turn
           </div>`
        : "";

      return wrapCard({
        title: "⚔️ Combat Times",
        subtitle: `Total ${formatDuration(Math.round(sessionMs / 1000))}`,
        body: bars + legend,
      });
    }

    // "+N more" merged color for a bucketTimeByOwner() breakdown with more
    // contributors than capEntities()'s cap - also reused as the "Other"
    // bucket's own color in the campaign trend report (see
    // campaignEntryByKey() below), since that's the same idea: several
    // different, not-individually-broken-out things folded into one neutral
    // slice. Unlike buildPlayerBarRows()/buildGmBarSegments() (shades of ONE
    // owner's own color), these buckets are genuinely different
    // people/categories with their own distinct colors already - so the
    // merged slice gets its own fixed, owner-independent grey instead of a
    // shade derived from any one of them. Shared by buildRoundPacingContent(),
    // buildRecentComparisonContent(), and buildCampaignTrendContent() - the
    // three reports that decompose a bar by bucketTimeByOwner()-shaped key
    // rather than by one owner's own entities.
    const OWNER_MERGED_COLOR = "#54545f";

    // Resolves a bucketTimeByOwner() key into a display name/color - shared
    // by buildRoundPacingContent(), buildRecentComparisonContent(), and
    // buildCampaignTrendContent(). This is where those keys (ownerId, or the
    // "gm"/"team"/"setup"/"other" sentinels) become display info via
    // game.users, the same resolution summaryEntries() does for
    // perCombatantStats()/gmTotalStats(). "other" is campaign-trend-only -
    // the campaign log only records perOwnerMs (see campaignLogEntry()), so
    // a logged session's GM/Team/Setup time can't be told apart the way a
    // live session's can; it all folds into one "Other" slice instead.
    function ownerKeyDisplay(key) {
      if (key === "team") return { name: "Team", color: TEAM_COLOR };
      if (key === "setup") return { name: "Setup", color: SETUP_COLOR };
      if (key === "gm") return { name: "GM", color: getCombatantColor(null) };
      if (key === "other") return { name: "Other", color: OWNER_MERGED_COLOR };
      return { name: ownerName(key), color: getCombatantColor(key) };
    }

    // Turns a bucketTimeByOwner() Map into proportionalSegmentsHtml() parts,
    // each bucket keeping its own real color (not shaded, per
    // OWNER_MERGED_COLOR above) and capped past MAX_BAR_ENTITIES into a
    // merged "+N more" slice.
    function ownerBucketParts(byKey) {
      const items = [...byKey.entries()].map(([key, ms]) => ({ ms, ...ownerKeyDisplay(key) })).sort((a, b) => b.ms - a.ms);
      // isPrimary anchors on the largest contributor (items[0], since items
      // is sorted by ms descending) - capEntities() otherwise anchors on the
      // LAST array element when nothing matches isPrimary (the right choice
      // for buildGmBarSegments()'s turn-ordered, unsorted input, but here it
      // would keep the smallest contributor untouched while merging away
      // some of the largest ones instead).
      const capped = capEntities(items, (it) => it.ms, (it) => it === items[0]);
      return capped.map((it) => ({
        ms: it.ms,
        color: it.combatantId === "__more__" ? OWNER_MERGED_COLOR : it.color,
        label: escapeHtml(it.name),
        labelPct: 28,
        altLabel: formatDuration(Math.round(it.ms / 1000)),
        title: it.mergedNames ? it.mergedNames.join(", ") : `${it.name} · ${formatDuration(Math.round(it.ms / 1000))}`,
      }));
    }

    // One labelled, proportionally-scaled bar row - shared by
    // buildRoundPacingContent() (one row per round) and
    // buildRecentComparisonContent() (one row per session).
    function ownerBucketBarRow(label, ms, byKey, pctOfMax) {
      return `
        <div style="margin:6px 0;">
          <div style="display:flex; justify-content:space-between; gap:6px; font-size:11px; margin-bottom:2px; color:#eee !important;">
            <span style="color:#eee !important;">${label}</span>
            <span style="opacity:0.85; color:#eee !important;">${formatDuration(Math.round(ms / 1000))}</span>
          </div>
          <div style="background:rgba(255,255,255,0.08) !important; border-radius:4px; height:9px; overflow:hidden;">
            <div style="width:${pctOfMax}%; height:100%; display:flex;">${proportionalSegmentsHtml(ownerBucketParts(byKey), 12)}</div>
          </div>
        </div>`;
    }

    // One row per round, sized relative to the longest round so a bar that
    // bogs down visibly reads longer than a quick one. Built on
    // roundPacingStats() via the shared ownerBucket* helpers above.
    function buildRoundPacingContent() {
      const segs = allSegments();
      const rounds = roundPacingStats(segs);
      const roundTotals = rounds.map(({ byKey }) => [...byKey.values()].reduce((sum, ms) => sum + ms, 0));
      const max = Math.max(1, ...roundTotals);

      const rows = rounds.map(({ round, byKey }, i) => {
        const pctOfMax = Math.max(4, Math.round((roundTotals[i] / max) * 100));
        return ownerBucketBarRow(`🔄 Round ${round}`, roundTotals[i], byKey, pctOfMax);
      }).join("");

      return wrapCard({
        title: "📈 Round Pacing",
        subtitle: rounds.length ? `${rounds.length} round${rounds.length === 1 ? "" : "s"}` : "",
        body: rows,
      });
    }

    // Six single-fact tiles built on funFactsStats() (which only knows
    // ownerIds) - this is where each fact's ownerId becomes a display
    // name/color via ownerName()/getCombatantColor(), the same resolution
    // summaryEntries() does for the main chart. A fact with no qualifying
    // data (e.g. no out-of-turn segments yet) renders as a muted "–" tile
    // instead of being silently dropped, so the six-tile layout stays fixed
    // regardless of what's actually happened this session.
    function buildFunFactsContent() {
      const segs = allSegments();
      const facts = funFactsStats(segs);
      // Every fact here always resolves to a real player owner - each comes
      // from an aggregator (ownTurnSlotsByOwner()/turnWindowStats()/
      // absoluteWaitStats()/effectiveOwner()) that already filters out the
      // null/GM case before the fact is ever recorded.
      const person = (ownerId) => ({ name: ownerName(ownerId), color: getCombatantColor(ownerId) });

      const tile = (icon, label, fact, valueHtml) => `
        <div style="background:rgba(255,255,255,0.05) !important; border-radius:6px; padding:6px 8px;">
          <div style="font-size:9px; opacity:0.55; color:#eee !important;">${icon} ${label}</div>
          ${fact ? valueHtml(fact) : `<div style="opacity:0.4; font-size:11px; color:#eee !important;">Not enough data yet</div>`}
        </div>`;

      const nameValueHtml = (name, color, valueLine, extraLine = "") => `
        <div style="display:flex; align-items:center; gap:5px; min-width:0;">
          <span style="display:inline-block; width:7px; height:7px; border-radius:50%; background:${color} !important; flex-shrink:0;"></span>
          <span title="${escapeHtml(name)}" style="font-weight:600; color:#eee !important; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(name)}</span>
        </div>
        <div style="font-size:11px; opacity:0.85; color:#eee !important;">${valueLine}</div>
        ${extraLine}`;

      const tiles = [
        tile("🏆", "Longest turn", facts.longestTurn, (f) => {
          const { name, color } = person(f.ownerId);
          return nameValueHtml(name, color, formatDuration(Math.round(f.ms / 1000)));
        }),
        tile("⚡", "Shortest turn", facts.shortestTurn, (f) => {
          const { name, color } = person(f.ownerId);
          return nameValueHtml(name, color, formatDuration(Math.round(f.ms / 1000)));
        }),
        tile("🐌", "Slowest on average", facts.slowestAvg, (f) => {
          const { name, color } = person(f.ownerId);
          return nameValueHtml(name, color, `Ø ${formatDuration(Math.round(f.avgMs / 1000))}/round`);
        }),
        tile("⏳", "Longest wait", facts.longestWait, (f) => {
          const { name, color } = person(f.ownerId);
          const avgLine = `<div style="font-size:9px; opacity:0.45; margin-top:1px; color:#eee !important;">session avg ${formatDuration(Math.round(facts.avgWaitMs / 1000))}</div>`;
          return nameValueHtml(name, color, formatDuration(Math.round(f.ms / 1000)), avgLine);
        }),
        tile("💨", "Quickest reaction", facts.quickestReaction, (f) => {
          const { name, color } = person(f.ownerId);
          return nameValueHtml(name, color, formatDuration(Math.round(f.ms / 1000)));
        }),
        tile("🔁", "Most reactions", facts.mostReactions, (f) => {
          const { name, color } = person(f.ownerId);
          return nameValueHtml(name, color, `${f.count} reaction${f.count === 1 ? "" : "s"}`);
        }),
      ].join("");

      const hasAnyFact = facts.longestTurn || facts.shortestTurn || facts.slowestAvg
        || facts.longestWait || facts.quickestReaction || facts.mostReactions;

      return wrapCard({
        title: "🎉 Fun Facts",
        subtitle: `Total ${formatDuration(Math.round(sessionTotalMs(segs) / 1000))}`,
        body: hasAnyFact ? `<div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-top:2px;">${tiles}</div>` : "",
      });
    }

    // Three tiles built on the pure pauseSummaryStats(segs) aggregator -
    // total paused time (with the average pause length alongside, for
    // scale), how many pauses happened, and the single longest one (with
    // who was on the clock and the round it happened in, when known). Needs
    // no ownerId/color resolution the way the other reports' tiles do -
    // pauseSummaryStats() already carries the longest pause's raw
    // combatantName, so this is pure presentation over what it returns.
    function buildPauseSummaryContent() {
      const segs = allSegments();
      const stats = pauseSummaryStats(segs);

      const tile = (icon, label, value, sub = "") => `
        <div style="background:rgba(255,255,255,0.05) !important; border-radius:6px; padding:6px 8px;">
          <div style="font-size:9px; opacity:0.55; color:#eee !important;">${icon} ${label}</div>
          <div style="font-size:11px; font-weight:600; color:#eee !important;">${value}</div>
          ${sub ? `<div style="font-size:9px; opacity:0.45; margin-top:1px; color:#eee !important;">${sub}</div>` : ""}
        </div>`;

      let body = "";
      if (stats.count > 0) {
        const longestSub = [
          stats.longest.combatantName && stats.longest.combatantName !== "–" ? escapeHtml(stats.longest.combatantName) : null,
          stats.longest.round != null ? `Round ${stats.longest.round}` : null,
        ].filter(Boolean).join(" · ");

        const tiles = [
          tile("⏸️", "Total paused", formatDuration(Math.round(stats.totalMs / 1000)), `Ø ${formatDuration(Math.round(stats.avgMs / 1000))} each`),
          tile("🔢", "Pause count", `${stats.count}`),
          tile("⏱️", "Longest pause", formatDuration(Math.round(stats.longest.ms / 1000)), longestSub),
        ].join("");
        body = `<div style="display:grid; grid-template-columns:repeat(3, 1fr); gap:8px; margin-top:2px;">${tiles}</div>`;
      }

      return wrapCard({
        title: "⏸️ Pauses",
        subtitle: `Total ${formatDuration(Math.round(sessionTotalMs(segs) / 1000))}`,
        body,
      });
    }

    // Splits the combined GM bar buildBarsContent() shows into what it's
    // actually made of: genuinely unclaimed monster turns (gmOverheadStats()
    // .byMonster, one slice per monster, same as gmTotalStats().byEntity
    // normally renders), "Manual GM" (a technically-owned segment a human
    // recategorized "gm" - previously invisible as its own category, shown
    // under whichever combatant it came from instead), and "Setup"
    // (categoryTotals()'s own GM-only category, folded in here rather than
    // shown as its own separate bar). All three are shaded from the GM's own
    // color via the same orderAndShade()/darkenHex() mechanism
    // buildGmBarSegments() already uses - Setup/Manual GM are deliberately
    // NOT given their own fixed colors here, unlike the main chart's
    // standalone Setup bar, since this report's whole point is "all of it is
    // GM overhead." Setup/Manual GM are placed ahead of the real monster
    // entities in the array passed to capEntities()/orderAndShade(), so the
    // monsters still anchor the bright/rightmost end and only the
    // pseudo-entities (or the smallest monsters, past the cap) end up in the
    // darkest/leftmost/merged positions.
    function buildGmOverheadContent() {
      const segs = allSegments();
      const overhead = gmOverheadStats(segs);
      const setupMs = categoryTotals(segs).setupMs;

      const pseudo = [];
      if (setupMs > 0) pseudo.push({ combatantId: "__setup__", name: "Setup", ms: setupMs });
      if (overhead.manualMs > 0) pseudo.push({ combatantId: "__manual__", name: "Manual GM", ms: overhead.manualMs });
      const entities = [...pseudo, ...overhead.byMonster];
      const totalMs = entities.reduce((sum, e) => sum + e.ms, 0);

      let body = "";
      if (totalMs > 0) {
        const gmColor = getCombatantColor(null);
        const capped = capEntities(entities, (e) => e.ms, () => false);
        const ordered = orderAndShade(capped, () => false).map(({ item, shade }) => ({ item, color: darkenHex(gmColor, shade) }));
        const showLabels = ordered.length > 1;
        const parts = ordered.map(({ item, color }) => ({
          ms: item.ms,
          color,
          label: showLabels ? escapeHtml(item.name) : null,
          labelPct: 28,
          altLabel: showLabels ? formatDuration(Math.round(item.ms / 1000)) : null,
          title: item.mergedNames ? item.mergedNames.join(", ") : `${item.name} · ${formatDuration(Math.round(item.ms / 1000))}`,
        }));

        // A textual breakdown alongside the bar - past a handful of monsters
        // the bar alone is hard to read exactly, so the three buckets this
        // report exists to separate get spelled out in percentages too.
        const monstersMs = overhead.byMonster.reduce((sum, m) => sum + m.ms, 0);
        const breakdown = [
          setupMs > 0 ? `Setup ${pct(setupMs, totalMs)}%` : null,
          overhead.manualMs > 0 ? `Manual GM ${pct(overhead.manualMs, totalMs)}%` : null,
          monstersMs > 0 ? `Monsters ${pct(monstersMs, totalMs)}%` : null,
        ].filter(Boolean).join(" · ");

        body = `
          <div style="background:rgba(255,255,255,0.08) !important; border-radius:4px; height:9px; overflow:hidden;">
            <div style="width:100%; height:100%; display:flex;">${proportionalSegmentsHtml(parts, 12)}</div>
          </div>
          <div style="font-size:10px; opacity:0.6; margin-top:6px; color:#eee !important;">${breakdown}</div>`;
      }

      return wrapCard({
        title: "🎲 GM Overhead",
        subtitle: `Total ${formatDuration(Math.round(totalMs / 1000))}`,
        body,
      });
    }

    // "Tonight" (the live session, regardless of what's selected in the
    // panel) plus the n-1 most recently archived sessions - archiveManifest
    // is already newest-first, so this is just its first n-1 entries.
    // Loads each archived session's segments via loadArchivedSessionSegments()
    // directly rather than through the single-entry viewedArchive cache,
    // since this needs several sessions' data alive at once.
    function recentSessionsForCompare(n) {
      const list = [{ id: "current", label: "Tonight", segs: currentSegment ? [...segments, currentSegment] : segments }];
      for (const entry of archiveManifest.slice(0, n - 1)) {
        list.push({ id: entry.id, label: formatArchiveLabel(entry.startedAt), segs: loadArchivedSessionSegments(entry.id) });
      }
      return list;
    }

    // One row per session (most recent first, same order recentSessionsForCompare()
    // already returns), sized relative to the longest so a heavier night
    // stands out at a glance - same ownerBucket* rendering buildRoundPacingContent()
    // uses, just at session granularity instead of round granularity. A
    // short headline compares tonight's total against the average of
    // whichever other sessions are in the window.
    function buildRecentComparisonContent(n) {
      const sessionsInput = recentSessionsForCompare(n);
      const stats = sessionCompareStats(sessionsInput);
      const labelById = new Map(sessionsInput.map((s) => [s.id, s.label]));
      const max = Math.max(1, ...stats.map((s) => s.totalMs));

      const rows = stats.map((s) => {
        const pctOfMax = Math.max(4, Math.round((s.totalMs / max) * 100));
        return ownerBucketBarRow(escapeHtml(labelById.get(s.id)), s.totalMs, s.byKey, pctOfMax);
      }).join("");

      let headline = "";
      const tonight = stats.find((s) => s.id === "current");
      const rest = stats.filter((s) => s.id !== "current");
      if (tonight && rest.length) {
        const restAvgMs = rest.reduce((sum, s) => sum + s.totalMs, 0) / rest.length;
        const diffPct = restAvgMs > 0 ? Math.round(((tonight.totalMs - restAvgMs) / restAvgMs) * 100) : 0;
        const arrow = diffPct > 0 ? "▲" : diffPct < 0 ? "▼" : "▬";
        headline = `<div style="font-size:10px; opacity:0.6; margin-top:6px; color:#eee !important;">Tonight ${arrow} ${Math.abs(diffPct)}% vs. avg of the other ${rest.length}</div>`;
      }

      return wrapCard({
        title: "🔀 Recent Combats",
        subtitle: `${stats.length} session${stats.length === 1 ? "" : "s"}`,
        body: rows + headline,
      });
    }

    // Turns a session's totalMs + perOwnerMs (the campaign log's own tiny
    // shape - see campaignLogEntry() - also used for "Tonight", reduced down
    // to the exact same shape via perCombatantStats(), so every row in
    // buildCampaignTrendContent() renders identically regardless of whether
    // it came from the log or the live session) into a bucketTimeByOwner()-
    // shaped Map ownerBucketBarRow() can render directly. Whatever of
    // totalMs isn't accounted for by perOwnerMs (GM/Team/Setup time - the
    // log doesn't keep those separate, to stay tiny) becomes one "Other"
    // bucket instead of vanishing from the bar.
    function campaignEntryByKey(totalMs, perOwnerMs) {
      const byKey = new Map(Object.entries(perOwnerMs));
      const playerMs = [...byKey.values()].reduce((sum, ms) => sum + ms, 0);
      const otherMs = Math.max(0, totalMs - playerMs);
      if (otherMs > 0) byKey.set("other", otherMs);
      return byKey;
    }

    // One row per session - "Tonight" (the live session, same as
    // buildRecentComparisonContent()) plus the n-1 most recent campaign-log
    // entries - sized relative to the longest shown. Unlike
    // buildRecentComparisonContent(), the "vs. average" headline is measured
    // against the ENTIRE campaign log, not just the displayed window -
    // "campaign average" means the whole campaign even when only a recent
    // slice of it is drawn as bars, which is the entire reason this report
    // exists on top of Recent Combats' own (archive-bounded) comparison.
    function buildCampaignTrendContent(n) {
      const liveSegs = currentSegment ? [...segments, currentSegment] : segments;
      const tonight = {
        label: "Tonight",
        totalMs: sessionTotalMs(liveSegs),
        perOwnerMs: Object.fromEntries(perCombatantStats(liveSegs).map((e) => [e.id, e.totalMs])),
      };
      // formatArchiveLabel(e.endedAt), not startedAt like the archive list's
      // own rows - the campaign log deliberately doesn't keep startedAt (see
      // campaignLogEntry()'s minimal shape), so this is the only timestamp
      // a logged entry has.
      const logged = campaignLog.slice(0, n - 1).map((e) => ({ label: formatArchiveLabel(e.endedAt), totalMs: e.totalMs, perOwnerMs: e.perOwnerMs }));
      const entries = [tonight, ...logged];
      const max = Math.max(1, ...entries.map((e) => e.totalMs));

      const rows = entries.map((e) => {
        const pctOfMax = Math.max(4, Math.round((e.totalMs / max) * 100));
        return ownerBucketBarRow(escapeHtml(e.label), e.totalMs, campaignEntryByKey(e.totalMs, e.perOwnerMs), pctOfMax);
      }).join("");

      let headline = "";
      if (campaignLog.length) {
        const campaignAvgMs = campaignLog.reduce((sum, e) => sum + e.totalMs, 0) / campaignLog.length;
        const diffPct = campaignAvgMs > 0 ? Math.round(((tonight.totalMs - campaignAvgMs) / campaignAvgMs) * 100) : 0;
        const arrow = diffPct > 0 ? "▲" : diffPct < 0 ? "▼" : "▬";
        headline = `<div style="font-size:10px; opacity:0.6; margin-top:6px; color:#eee !important;">Tonight ${arrow} ${Math.abs(diffPct)}% vs. campaign avg of ${campaignLog.length} session${campaignLog.length === 1 ? "" : "s"}</div>`;
      }

      return wrapCard({
        title: "🏕️ Campaign Trend",
        subtitle: `${entries.length} of ${campaignLog.length + 1} sessions`,
        body: rows + headline,
      });
    }

    function buildPlayerListContent() {
      const segs = allSegments();
      const gaps = betweenTurnStats(segs);
      const waits = absoluteWaitStats(segs);
      const turnWindows = turnWindowStats(segs);
      const rows = perCombatantStats(segs)
        .sort((a, b) => b.totalMs - a.totalMs)
        .map((e) => {
          const tw = turnWindows.get(e.id);
          const avgTurn = tw && tw.windows.length ? Math.round(tw.avgMs / 1000) : 0;
          const turnCountTag = e.turnCount ? ` (${e.turnCount}×)` : "";
          const g = gaps.get(e.id);
          const avgGap = g && g.count ? `Ø ${formatDuration(Math.round(g.avgMs / 1000))}` : "–";
          const waitMs = waits.get(e.id) ?? 0;
          return `
            <div style="margin:8px 0;">
              <div style="display:flex; align-items:center; gap:6px; font-weight:600; color:#eee !important;">
                <span style="display:inline-block; width:8px; height:8px; border-radius:50%; background:${e.color} !important; flex-shrink:0;"></span>
                <span title="${escapeHtml(e.name)}" style="min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:#eee !important;">${escapeHtml(e.name)}</span>
              </div>
              <div style="display:flex; flex-wrap:wrap; justify-content:space-between; gap:8px; font-size:10px; opacity:0.8; margin-top:2px; padding-left:14px; color:#eee !important;">
                <span style="color:#eee !important;">Turn: Ø ${formatDuration(avgTurn)}${turnCountTag}</span>
                <span style="color:#eee !important;">Gap: ${avgGap}</span>
                <span style="color:#eee !important;">Wait: ${formatDuration(Math.round(waitMs / 1000))}</span>
              </div>
            </div>`;
        }).join("");

      const legend = rows
        ? `<div style="font-size:9px; opacity:0.45; margin-top:6px; color:#eee !important;">Ø turn length · Ø gap between PC turns · total time waiting</div>`
        : "";

      return wrapCard({
        title: "🧑 Player Overview",
        subtitle: `Total ${formatDuration(Math.round(sessionTotalMs(segs) / 1000))}`,
        body: rows + legend,
      });
    }

    // Acts on whichever session is CURRENTLY DISPLAYED. For "current" this
    // archives (not discards) and starts fresh; for archived sessions it's a
    // real, permanent delete.
    function deleteSelectedSession() {
      if (selectedSession === "current") {
        confirmBar("Start a new session? The current one is archived, not lost.", "Start", () => {
          archiveSessionIfNeeded();
          reconcileWithLiveState();
          persist();
          toast("New session started. The old one is under “Archived”.");
          renderPanel();
        });
        return;
      }
      const entry = archiveManifest.find((s) => s.id === selectedSession);
      if (!entry) return;
      confirmBar("Delete this archived session? No undo.", "Delete", () => {
        archiveManifest = archiveManifest.filter((s) => s.id !== entry.id);
        localStorage.removeItem(archivedSessionKey(entry.id));
        invalidateViewedArchive(entry.id);
        selectedSession = "current";
        manifestDirty = true;
        persist();
        toast("Archived session deleted.");
        renderPanel();
      });
    }

    // Exports only the currently VIEWED session (whichever tab is selected),
    // not the whole archive - matches "what you're looking at" rather than
    // requiring a full-state restore just to move one session elsewhere.
    function exportSelectedSession() {
      const { segs, current } = getSelectedSessionData();
      const entry = selectedSession === "current" ? null : archiveManifest.find((s) => s.id === selectedSession);
      const payload = {
        v: 1, // matches the schema version persist() writes - see makeSegment()
        exportedAt: Date.now(),
        world: game.world?.id ?? null,
        session: selectedSession, // "current" | an archived session's id - informational, doesn't constrain re-import
        startedAt: entry?.startedAt ?? (segs[0]?.start ?? null),
        endedAt: entry?.endedAt ?? null,
        segments: segs,
        currentSegment: current,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      a.href = url;
      a.download = `combat-timer-${game.world?.id ?? "world"}-${selectedSession === "current" ? "current" : "archived"}-${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    }

    // Set right before the hidden file input is clicked (see renderMenu()) -
    // "replace" overwrites whichever session is currently viewed (the
    // long-standing behavior); "new" always adds a brand-new archived entry
    // regardless of what's selected, replacing the old "select an empty
    // archived slot to import into it" path that a fixed-size ring buffer
    // used to offer and a manifest of only-ever-real entries no longer has.
    let importMode = "replace";

    function importSessionFromFile(file) {
      const mode = importMode;
      const reader = new FileReader();
      reader.onload = () => {
        let parsed;
        try {
          parsed = JSON.parse(reader.result);
        } catch (e) {
          toast("That file isn't valid JSON.");
          return;
        }
        if (!Array.isArray(parsed.segments)) {
          toast("That file isn't Combat Timer session data.");
          return;
        }
        // Not a full schema check (this script only supports data it wrote
        // itself - see below) - just enough to reject a hand-edited or
        // cross-version file cleanly instead of it silently breaking reports
        // (a non-string id defeats findSegment()'s lookup, a non-numeric
        // start produces "NaNs" durations) or, worse, a null/non-object
        // element throwing inside the per-second render loop the next time
        // isTurnStart() reads seg.trigger off it.
        const isValidSegment = (s) => s && typeof s === "object" && typeof s.id === "string" && typeof s.start === "number";
        if (parsed.segments.some((s) => !isValidSegment(s)) || (parsed.currentSegment != null && !isValidSegment(parsed.currentSegment))) {
          toast("That file has malformed segment data - import cancelled.");
          return;
        }
        // Imported data is assumed to already be in the current segment
        // shape (this script only supports data it wrote itself) - no
        // backfilling for fields from an older script version.
        const importedSegments = parsed.segments;
        const importedCurrent = parsed.currentSegment ?? null;

        if (mode === "new") {
          confirmBar("Import this file as a new archived session?", "Import", () => {
            const startedAt = parsed.startedAt ?? importedSegments[0]?.start ?? Date.now();
            const endedAt = parsed.endedAt ?? Date.now();
            const id = addArchivedSession(startedAt, endedAt, importedSegments);
            importUndo = { session: "new", id };
            selectedSession = id;
            persist();
            renderPanel();
            toast(`Imported as a new archived session (${formatArchiveLabel(startedAt)}).`, "Undo", () => undoImport());
          });
          return;
        }

        const label = selectedSession === "current" ? "Now"
          : formatArchiveLabel(archiveManifest.find((s) => s.id === selectedSession)?.startedAt ?? Date.now());
        confirmBar(`Replace the “${label}” session with this file?`, "Replace", () => {
          // One-level snapshot taken immediately before the overwrite. Import
          // still replaces outright (no archiving), but the thing it replaced
          // is now recoverable for as long as the panel stays open.
          if (selectedSession === "current") {
            importUndo = { session: "current", segments: [...segments], currentSegment };
            segments = importedSegments;
            currentSegment = importedCurrent;
            liveDirty = true;
            reconcileWithLiveState(); // imported data may not match what's actually live right now
          } else {
            const entry = archiveManifest.find((s) => s.id === selectedSession);
            importUndo = {
              session: selectedSession,
              segments: viewedArchive?.segments ?? loadArchivedSessionSegments(selectedSession),
              entry: entry ? { ...entry } : null,
            };
            writeArchivedSession(selectedSession, importedSegments);
            if (entry) {
              entry.startedAt = parsed.startedAt ?? importedSegments[0]?.start ?? entry.startedAt;
              entry.endedAt = parsed.endedAt ?? Date.now();
            }
            invalidateViewedArchive(selectedSession);
            manifestDirty = true;
          }
          persist();
          renderPanel();
          toast(`Imported into “${label}”.`, "Undo", () => undoImport());
        });
      };
      reader.readAsText(file);
    }

    // Restores whatever the last import overwrote or created. Only one level
    // deep and only for this page session - it's a safety net for a
    // misclick, not a history feature.
    function undoImport() {
      if (!importUndo) return;
      if (importUndo.session === "current") {
        segments = importUndo.segments;
        currentSegment = importUndo.currentSegment;
        liveDirty = true;
        reconcileWithLiveState();
      } else if (importUndo.session === "new") {
        // "Import as new" created a brand-new manifest entry - undo removes
        // it outright, the same as a manual delete.
        archiveManifest = archiveManifest.filter((s) => s.id !== importUndo.id);
        localStorage.removeItem(archivedSessionKey(importUndo.id));
        invalidateViewedArchive(importUndo.id);
        if (selectedSession === importUndo.id) selectedSession = "current";
        manifestDirty = true;
      } else {
        // A replace-in-place import on an archived session - restore its
        // previous segments and manifest metadata.
        writeArchivedSession(importUndo.session, importUndo.segments);
        const entry = archiveManifest.find((s) => s.id === importUndo.session);
        if (entry && importUndo.entry) {
          entry.startedAt = importUndo.entry.startedAt;
          entry.endedAt = importUndo.entry.endedAt;
        }
        invalidateViewedArchive(importUndo.session);
        manifestDirty = true;
      }
      importUndo = null;
      persist();
      toast("Import undone.");
      renderPanel();
    }

    async function postToChat(content, kind) {
      await ChatMessage.create({
        content,
        speaker: ChatMessage.getSpeaker({ alias: "Combat Timer" }),
        whisper: [game.user.id],
        flags: { "combat-timer": { kind, session: selectedSession, at: Date.now() } },
      });
    }

    const PANEL_WIDTH_DEFAULT = 300;
    const PANEL_WIDTH_MIN = 220;
    const PANEL_WIDTH_MAX = 560;
    const SEG_HEIGHT_MIN = 120;
    const SEG_HEIGHT_MAX = 700;

    let segFilter = "all";              // "all" | "setup" | "reassigned" | "long"
    let expandedGroups = new Set();     // turn-slot keys (opening segment id) currently expanded
    let liveGroupsSeeded = new Set();   // live-group keys already given their one-time default-expanded seed
    let collapsedRounds = new Set();    // round numbers explicitly collapsed by the user - default is expanded
    let openCatSegId = null;            // which segment has its category picker open
    let selectedSegId = null;           // which CLOSED segment is selected on its group's cut/merge timeline, if any
    let pendingCarve = null;            // { segId, startMs, durMs } - a dragged-out span awaiting an assignment pick
    let mergePair = null;               // { prevId, nextId } - two adjacent segments awaiting a merge confirmation
    let trackDrag = null;               // in-progress pointer drag on a timeline block, see renderSegments()
    let mergeDragActive = false;        // in-progress drag-to-merge from a timeline's ⠿ handle, see renderSegments()
    // The pickers below (category, player-reassignment, boundary trade, and
    // the cut/merge timeline's own selection/carve/merge state) are mutually
    // exclusive - opening one should always close the others. Centralized
    // here rather than duplicating the same reset at every open-handler: a
    // handler that forgot to reset one of these let two pickers render open
    // at once (harmless today only because every open-handler happened to
    // reset all of them by hand - a fragile invariant to rely on as more
    // pickers get added).
    function closeAllPickers() {
      openCatSegId = null;
      playerPickerSegId = null;
      selectedSegId = null;
      pendingCarve = null;
      mergePair = null;
    }
    let menuOpen = false;               // the ⋯ overflow menu
    let postMenuOpen = false;           // the "Post report" dropdown
    let postMenuPicking = null;         // null | "recent" | "campaign" - which window picker the post-menu is showing instead of the report list
    let archivePickerOpen = false;      // the "Archived" session list
    let settingsPickerOpen = false;     // the tracking-thresholds settings section
    let importUndo = null;              // one-level undo snapshot taken right before an import
    let lastSegSig = null;              // see renderSegments(): skips the rebuild when nothing changed
    let toastTimer = null;
    let dragState = null;
    let resizeState = null;
    let resizeWState = null;
    // Declared here rather than at the `buildPanel()` call site: buildPanel()
    // assigns to it while running (applyPanelPosition() has to measure the real
    // element), which would hit the temporal dead zone if the binding were
    // created by that same call's initializer.
    let panel = null;

    // ---- Small shared helpers ----------------------------------------------
    // Same "unresolvable id" problem as getCombatantColor(): a
    // dummy-data id carries its own name right in the id (see
    // getDummyPlayerSource()) and is resolved back out of it here; anything
    // else unresolvable (an imported session's owner who isn't in this
    // world's roster) gets a short, stable placeholder instead of a bare "?".
    function ownerName(id) {
      if (!id) return null;
      const real = game.users.get(id)?.name;
      if (real) return real;
      const dummy = /^dummy-owner-(.+)$/.exec(id);
      if (dummy) return dummy[1];
      return `Player ${id.slice(0, 4)}`;
    }

    // ---- Panel chrome -------------------------------------------------------
    function openPanel() {
      const reopenBtn = document.getElementById("ctp-reopen");
      if (reopenBtn) reopenBtn.remove();
      if (!document.body.contains(panel)) panel = buildPanel();
      panelVisible = true;
      lastSegSig = null; // freshly built DOM - force a full segment render
      ui.panelOpen = true;
      persistUi();
    }
    function closePanel() {
      if (document.body.contains(panel)) panel.remove();
      panelVisible = false;
      buildReopenButton();
      ui.panelOpen = false;
      persistUi();
    }

    // Keeps the panel inside the viewport. Called on load (the window may have
    // been resized, or the panel dragged on a much wider screen last session)
    // and on every drag move, so it can never end up somewhere unreachable.
    function clampPanelPosition(left, top) {
      const w = panel?.offsetWidth || PANEL_WIDTH_DEFAULT;
      const h = panel?.offsetHeight || 200;
      const maxLeft = Math.max(0, window.innerWidth - w);
      const maxTop = Math.max(0, window.innerHeight - Math.min(h, 120)); // keep at least the header reachable
      return {
        left: Math.min(Math.max(0, left), maxLeft),
        top: Math.min(Math.max(0, top), maxTop),
      };
    }

    // Caps the resizable segment list against the *measured* chrome height
    // (everything else in the panel) rather than the flat SEG_HEIGHT_MAX
    // constant, so the panel's total height can never exceed the viewport -
    // otherwise #ctp-toast, the last element in the panel, renders past
    // window.innerHeight and becomes unreachable.
    function maxSegHeight() {
      const segEl = panel?.querySelector("#ctp-segments");
      if (!panel || !segEl) return SEG_HEIGHT_MAX;
      const top = panel.getBoundingClientRect().top;
      const chromeHeight = panel.offsetHeight - segEl.offsetHeight;
      const available = window.innerHeight - top - chromeHeight - 8;
      return Math.max(SEG_HEIGHT_MIN, Math.min(SEG_HEIGHT_MAX, Math.floor(available)));
    }

    function applyPanelPosition() {
      if (ui.left === null || ui.left === undefined) {
        panel.style.right = "16px";
        panel.style.left = "auto";
        panel.style.top = `${ui.top ?? 60}px`;
        return;
      }
      const { left, top } = clampPanelPosition(ui.left, ui.top ?? 60);
      panel.style.left = `${left}px`;
      panel.style.top = `${top}px`;
      panel.style.right = "auto";
    }

    // Re-clamps position and segment-list height against the current
    // viewport - called on load and on window resize, so a panel sized/moved
    // on a larger screen (or before the browser window shrank) can't leave
    // the confirm/undo bar unreachable.
    function reclampForViewport() {
      if (!panel || !document.body.contains(panel)) return;
      applyPanelPosition();
      const cap = maxSegHeight();
      if (ui.segHeight > cap) {
        ui.segHeight = cap;
        panel.querySelector("#ctp-segments").style.height = `${ui.segHeight}px`;
        persistUi();
      }
    }

    // ---- Toast / inline confirm --------------------------------------------
    // Replaces alert()/confirm(). A browser dialog steals focus from Foundry
    // (which listens for keybinds globally) and looks nothing like the panel;
    // both of these render inside it and dismiss themselves.
    function toast(message, actionLabel = null, onAction = null, durationMs = null) {
      const el = panel?.querySelector("#ctp-toast");
      if (!el) return;
      if (toastTimer) clearTimeout(toastTimer);
      el.innerHTML = `
        <div style="display:flex; align-items:center; gap:8px;">
          <span style="flex:1;">${escapeHtml(message)}</span>
          ${actionLabel ? `<span data-toast-action style="cursor:pointer; padding:2px 8px; border-radius:5px; border:1px solid ${THEME.controlBorder};">${escapeHtml(actionLabel)}</span>` : ""}
        </div>`;
      el.style.display = "block";
      if (actionLabel && onAction) {
        el.querySelector("[data-toast-action]").addEventListener("click", () => {
          hideToast();
          onAction();
        });
      }
      toastTimer = setTimeout(hideToast, durationMs ?? (actionLabel ? 9000 : 3500));
    }
    function hideToast() {
      const el = panel?.querySelector("#ctp-toast");
      if (!el) return;
      el.style.display = "none";
      el.innerHTML = "";
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = null;
    }
    // Destructive actions get a two-button bar in the same slot instead of a
    // native confirm(), so the panel never loses focus mid-combat.
    function confirmBar(message, confirmLabel, onConfirm) {
      const el = panel?.querySelector("#ctp-toast");
      if (!el) return;
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = null;
      el.innerHTML = `
        <div style="display:flex; align-items:center; gap:6px;">
          <span style="flex:1;">${escapeHtml(message)}</span>
          <span data-confirm-no style="cursor:pointer; padding:2px 8px; border-radius:5px; border:1px solid ${THEME.controlBorder};">Cancel</span>
          <span data-confirm-yes style="cursor:pointer; padding:2px 8px; border-radius:5px; background:#8c3b3b; color:#fff;">${escapeHtml(confirmLabel)}</span>
        </div>`;
      el.style.display = "block";
      el.querySelector("[data-confirm-no]").addEventListener("click", () => hideToast());
      el.querySelector("[data-confirm-yes]").addEventListener("click", () => {
        hideToast();
        onConfirm();
      });
    }

    // ---- Panel construction -------------------------------------------------
    // This MUST succeed no matter what - it is the first thing init() does that
    // can possibly fail, so nothing experimental is allowed to run before it.
    // Section order follows the reading order: what scopes the view (tabs) is
    // above what it scopes, and the segment list - the only editable surface -
    // gets the largest, resizable share of the height.
    function buildPanel() {
      const el = document.createElement("div");
      el.id = "combat-timer-panel";
      el.style.cssText = `
        position: fixed; top: 60px; right: 16px; z-index: 9999;
        width: ${ui.panelWidth}px; font-family: "Signika", sans-serif; font-size: 12px;
        background: ${THEME.panelBg};
        border: 1px solid ${THEME.border}; border-radius: 10px;
        box-shadow: 0 8px 24px rgba(0,0,0,0.5); color: ${THEME.panelText}; overflow: hidden;
      `;

      el.innerHTML = `
        <div id="ctp-resize-w" title="Drag to resize the panel width"
             style="position:absolute; left:0; top:0; bottom:0; width:6px; cursor:ew-resize; z-index:3;"></div>

        <div id="ctp-header" style="cursor:move; padding:7px 10px; background:${THEME.headerBg};
             display:flex; justify-content:space-between; align-items:center; user-select:none;">
          <span style="font-weight:600; letter-spacing:0.3px;">⚔️ Combat Times</span>
          <span style="display:flex; gap:2px;">
            <span id="ctp-menu-btn" title="More actions" style="cursor:pointer; opacity:0.6; padding:0 5px; border-radius:4px;">⋯</span>
            <span id="ctp-close" title="Hide the panel" style="cursor:pointer; opacity:0.6; padding:0 5px; border-radius:4px;">✕</span>
          </span>
        </div>

        <div id="ctp-menu" style="display:none; background:${THEME.sectionBg}; border-bottom:1px solid ${THEME.border}; padding:4px;"></div>

        <div id="ctp-settings" style="display:none; font-size:11px;
             background:${THEME.sectionBg}; border-bottom:1px solid ${THEME.border}; padding:4px;"></div>

        <div id="ctp-tabs" style="display:flex; gap:4px; padding:6px 8px; background:${THEME.sectionBg};
             border-bottom:1px solid ${THEME.border}; font-size:11px;"></div>

        <div id="ctp-archive-list" style="display:none; max-height:160px; overflow-y:auto; font-size:11px;
             background:${THEME.sectionBg}; border-bottom:1px solid ${THEME.border}; padding:4px;"></div>

        <div id="ctp-live" style="padding:8px 10px; border-bottom:1px solid ${THEME.borderMuted};"></div>

        <div id="ctp-summary" style="padding:8px 10px; border-bottom:1px solid ${THEME.borderMuted};"></div>

        <div id="ctp-filters" style="display:flex; gap:5px; align-items:center; padding:6px 10px;
             font-size:10px; border-bottom:1px solid ${THEME.borderMuted};"></div>

        <div id="ctp-segments" style="overflow-y:auto; overflow-x:hidden;"></div>

        <div id="ctp-resize" title="Drag to resize the segment list"
             style="height:9px; cursor:ns-resize; display:flex; align-items:center; justify-content:center;
                    border-top:1px solid ${THEME.borderMuted}; user-select:none;">
          <span style="width:26px; height:2px; border-radius:1px; background:${THEME.controlBorder};"></span>
        </div>

        <div id="ctp-post-menu" style="display:none; padding:4px 8px 0;"></div>

        <div style="padding:7px 10px;">
          <button id="ctp-post" style="width:100%; padding:6px; border:none; border-radius:6px;
                  background:${THEME.accent}; color:#fff; cursor:pointer; font-size:11px;">
            📊 Post report ▾
          </button>
        </div>

        <div id="ctp-toast" style="display:none; padding:6px 10px; font-size:11px;
             background:${THEME.sectionBg}; border-top:1px solid ${THEME.border};"></div>

        <input type="file" id="ctp-import-file" accept="application/json" style="display:none;">
      `;
      document.body.appendChild(el);
      panel = el; // applyPanelPosition() measures the real element

      el.querySelector("#ctp-close").addEventListener("click", () => closePanel());
      el.querySelector("#ctp-menu-btn").addEventListener("click", () => {
        menuOpen = !menuOpen;
        postMenuOpen = false;
        renderPanel();
      });
      el.querySelector("#ctp-post").addEventListener("click", () => {
        postMenuOpen = !postMenuOpen;
        menuOpen = false;
        renderPanel();
      });
      el.querySelector("#ctp-import-file").addEventListener("change", (ev) => {
        const file = ev.target.files[0];
        ev.target.value = ""; // allow re-selecting the same file later
        if (file) importSessionFromFile(file);
      });

      // Drag: pointer events (so it keeps tracking outside the window), the
      // position is clamped into the viewport and persisted, and text
      // selection is suppressed for the duration - dragging over Foundry's UI
      // used to select whatever was underneath.
      const header = el.querySelector("#ctp-header");
      header.addEventListener("pointerdown", (ev) => {
        if (ev.target.closest("#ctp-menu-btn, #ctp-close")) return;
        const rect = el.getBoundingClientRect();
        dragState = { dx: ev.clientX - rect.left, dy: ev.clientY - rect.top, moved: false };
        header.setPointerCapture(ev.pointerId);
        document.body.style.userSelect = "none";
      });
      header.addEventListener("pointermove", (ev) => {
        if (!dragState) return;
        dragState.moved = true;
        const { left, top } = clampPanelPosition(ev.clientX - dragState.dx, ev.clientY - dragState.dy);
        el.style.left = `${left}px`;
        el.style.top = `${top}px`;
        el.style.right = "auto";
      });
      const endDrag = () => {
        if (!dragState) return;
        const { moved } = dragState;
        dragState = null;
        document.body.style.userSelect = "";
        if (!moved) return; // a plain click, not a drag - don't commit a position from unmoved "auto" styles
        const left = parseInt(el.style.left, 10);
        const top = parseInt(el.style.top, 10);
        if (Number.isFinite(left)) ui.left = left;
        if (Number.isFinite(top)) ui.top = top;
        persistUi();
      };
      header.addEventListener("pointerup", endDrag);
      header.addEventListener("pointercancel", endDrag);

      // Resize: same pattern, adjusting the segment pane's height only.
      const resizer = el.querySelector("#ctp-resize");
      resizer.addEventListener("pointerdown", (ev) => {
        resizeState = { startY: ev.clientY, startH: ui.segHeight };
        resizer.setPointerCapture(ev.pointerId);
        document.body.style.userSelect = "none";
      });
      resizer.addEventListener("pointermove", (ev) => {
        if (!resizeState) return;
        const next = resizeState.startH + (ev.clientY - resizeState.startY);
        ui.segHeight = Math.min(maxSegHeight(), Math.max(SEG_HEIGHT_MIN, Math.round(next)));
        el.querySelector("#ctp-segments").style.height = `${ui.segHeight}px`;
      });
      const endResize = () => {
        if (!resizeState) return;
        resizeState = null;
        document.body.style.userSelect = "";
        persistUi();
      };
      resizer.addEventListener("pointerup", endResize);
      resizer.addEventListener("pointercancel", endResize);

      // Width resize: dragged from the left edge, keeping the panel's
      // current RIGHT edge fixed on screen regardless of anchor mode - when
      // right-anchored (ui.left === null) that's already what CSS `right`
      // does on its own from a plain width change; when explicitly
      // left-positioned, `left` has to move too or the handle wouldn't
      // track the cursor at all (the left edge would just sit still while
      // only the right edge crept outward).
      const resizerW = el.querySelector("#ctp-resize-w");
      resizerW.addEventListener("pointerdown", (ev) => {
        resizeWState = { rightEdge: el.getBoundingClientRect().right };
        resizerW.setPointerCapture(ev.pointerId);
        document.body.style.userSelect = "none";
      });
      resizerW.addEventListener("pointermove", (ev) => {
        if (!resizeWState) return;
        const maxW = Math.min(PANEL_WIDTH_MAX, window.innerWidth - 20);
        const next = resizeWState.rightEdge - ev.clientX;
        ui.panelWidth = Math.min(maxW, Math.max(PANEL_WIDTH_MIN, Math.round(next)));
        el.style.width = `${ui.panelWidth}px`;
        if (ui.left !== null && ui.left !== undefined) {
          el.style.left = `${resizeWState.rightEdge - ui.panelWidth}px`;
        }
      });
      const endResizeW = () => {
        if (!resizeWState) return;
        resizeWState = null;
        document.body.style.userSelect = "";
        if (ui.left !== null && ui.left !== undefined) ui.left = parseInt(el.style.left, 10);
        persistUi();
        reclampForViewport();
      };
      resizerW.addEventListener("pointerup", endResizeW);
      resizerW.addEventListener("pointercancel", endResizeW);

      el.querySelector("#ctp-segments").style.height = `${ui.segHeight}px`;
      reclampForViewport();
      return el;
    }

    function injectPanelStyles() {
      if (document.getElementById("ctp-styles")) return;
      const style = document.createElement("style");
      style.id = "ctp-styles";
      style.textContent = `
        #combat-timer-panel [data-hover] {
          transition: background 0.12s ease, opacity 0.12s ease, filter 0.12s ease;
        }
        #combat-timer-panel [data-hover]:hover {
          opacity: 1 !important;
          background: rgba(255,255,255,0.12);
        }
        #combat-timer-panel #ctp-menu-btn:hover,
        #combat-timer-panel #ctp-close:hover {
          opacity: 1 !important;
          background: rgba(255,255,255,0.14);
        }
        #combat-timer-panel #ctp-resize:hover span {
          background: #6a6a7c;
        }
        #combat-timer-panel #ctp-resize-w:hover {
          background: rgba(255,255,255,0.1);
        }
        #combat-timer-panel #ctp-post:hover,
        #ctp-reopen:hover {
          filter: brightness(1.15);
        }
        #combat-timer-panel [data-group-row]:hover {
          background: rgba(255,255,255,0.05);
        }
        #combat-timer-panel #ctp-segments::-webkit-scrollbar { width: 8px; }
        #combat-timer-panel #ctp-segments::-webkit-scrollbar-thumb {
          background: ${THEME.border}; border-radius: 4px;
        }
        #combat-timer-panel .ctp-chip {
          cursor: pointer; padding: 2px 7px; border-radius: 5px;
          font-size: 10px; white-space: nowrap;
        }

        /* ---- Cut/merge timeline (groupHTML() / timelineHTML()) --------- */
        /* .ctp-blk gets its color from --c rather than a separate inline
           background: a competing inline background would always beat any
           class rule regardless of specificity, silently preventing
           .ctp-blk-paused's own background (below) from ever applying. */
        #combat-timer-panel .ctp-track { position: relative; --ctp-track-h: 18px; height: var(--ctp-track-h); }
        /* The fill is its OWN clipping layer, separate from .ctp-track -
           only it gets overflow:hidden. .ctp-track itself stays
           overflow:visible so the cut tooltip/band (appended as its direct
           children, see renderSegments()) can float above the bar without
           being clipped by the very box they're describing. */
        #combat-timer-panel .ctp-trackfill {
          height: 100%; border-radius: 3px; display: flex; overflow: hidden;
          background: rgba(255,255,255,0.05);
        }
        #combat-timer-panel .ctp-blk {
          height: var(--ctp-track-h); position: relative; cursor: pointer; background: var(--c);
        }
        #combat-timer-panel .ctp-blk:first-child { border-radius: 3px 0 0 3px; }
        #combat-timer-panel .ctp-blk:last-child { border-radius: 0 3px 3px 0; }
        #combat-timer-panel .ctp-blk-selected { outline: 2px solid #e8e8f0; z-index: 3; border-radius: 3px; }
        #combat-timer-panel .ctp-blk-selected.ctp-blk-armed {
          cursor: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='22' height='22' viewBox='0 0 22 22'><g fill='none' stroke='white' stroke-width='1.6'><circle cx='5' cy='16' r='2.6'/><circle cx='13' cy='16' r='2.6'/><path d='M6.8 14.2 L16 4 M11.2 14.2 L2 4'/></g></svg>") 11 11, crosshair;
        }
        #combat-timer-panel .ctp-blk-mtarget { outline: 2px dashed #7fb98a; z-index: 4; border-radius: 3px; }
        /* Paused segments get a fine diagonal hatch in their own color
           rather than a flat fill - a texture variant for "same person, but
           the clock wasn't really running", distinct from a plain block.
           Lives on ::after (position:absolute, inset:0) rather than on
           .ctp-blk's own background: an absolutely-positioned child is, by
           the CSS spec itself, removed from layout and cannot influence its
           parent's own size - this is what actually fixed a real bug where
           the gradient background (tried directly on .ctp-blk) rendered up
           to ~15px taller than the block's own 18px box in at least one
           real engine, for reasons that traced to the gradient itself
           rather than anything layout-related. Explicit per-stop positions
           (not the newer compact "color start end" shorthand) for the same
           reason - the shorthand rendered as a soft blend instead of hard
           stripes in an older WebKit build tested during that
           investigation, so the more universally-supported syntax is used
           on principle even though it's more verbose.
        */
        #combat-timer-panel .ctp-blk-paused::after {
          content: ""; position: absolute; inset: 0; pointer-events: none;
          background: repeating-linear-gradient(45deg,
            var(--c) 0px, var(--c) 3px,
            rgba(0,0,0,0.32) 3px, rgba(0,0,0,0.32) 5px);
        }
        #combat-timer-panel .ctp-blk:first-child::after { border-radius: 3px 0 0 3px; }
        #combat-timer-panel .ctp-blk:last-child::after { border-radius: 0 3px 3px 0; }
        #combat-timer-panel .ctp-toolsrow { display: flex; justify-content: center; margin-bottom: 4px; }
        #combat-timer-panel .ctp-tools { display: inline-flex; gap: 2px; }
        #combat-timer-panel .ctp-tools > span {
          background: ${THEME.sectionBg}; border: 1px solid ${THEME.controlBorder}; border-radius: 3px;
          font-size: 9px; line-height: 13px; text-align: center; color: ${THEME.panelText}; padding: 0 5px;
        }
        #combat-timer-panel .ctp-tool-arrow { cursor: pointer; }
        #combat-timer-panel .ctp-tool-arrow.off { opacity: 0.25; cursor: default; }
        #combat-timer-panel .ctp-tool-hold { cursor: grab; letter-spacing: 1px; }
        #combat-timer-panel .ctp-band {
          position: absolute; top: 0; bottom: 0; background: rgba(255,255,255,0.22);
          border-left: 2px solid #fff; border-right: 2px solid #fff; box-sizing: border-box;
          pointer-events: none; z-index: 5;
        }
        #combat-timer-panel .ctp-cutline {
          position: absolute; top: -3px; bottom: -3px; width: 1px; background: #fff;
          pointer-events: none; z-index: 5;
        }
        #combat-timer-panel .ctp-tip {
          position: absolute; bottom: 22px; transform: translateX(-50%);
          background: ${THEME.sectionBg}; border: 1px solid ${THEME.controlBorder}; border-radius: 4px;
          padding: 1px 6px; font-size: 10px; font-variant-numeric: tabular-nums;
          white-space: nowrap; pointer-events: none; z-index: 9;
        }

        /* ---- Round containers (roundContainerHTML()) -------------------- */
        #combat-timer-panel .ctp-round-even { background: ${THEME.panelBg}; }
        #combat-timer-panel .ctp-round-odd { background: #1a1a20; }
        #combat-timer-panel .ctp-round-even .ctp-round-head { background: #1c1c24; }
        #combat-timer-panel .ctp-round-odd .ctp-round-head { background: #20202a; }
        #combat-timer-panel .ctp-round-head {
          display: flex; align-items: center; gap: 6px; padding: 5px 10px; font-size: 10px;
          letter-spacing: 0.5px; cursor: pointer;
        }
        #combat-timer-panel .ctp-round-head:hover { filter: brightness(1.12); }
      `;
      document.head.appendChild(style);
    }

    function buildReopenButton() {
      if (document.getElementById("ctp-reopen")) return;
      // z-index: this is the only way back into the panel, so it stays above other
      // scripts' buttons (Foundry Module Archiver/Party Exporter use 99999).
      const btn = document.createElement("div");
      btn.id = "ctp-reopen";
      btn.textContent = "⚔️";
      btn.style.cssText = `
        position: fixed; left: 12px; top: 50%; transform: translateY(-50%); z-index: 100000;
        width: 34px; height: 34px; border-radius: 50%; background: ${THEME.headerBg};
        border: 1px solid ${THEME.border}; display:flex; align-items:center; justify-content:center;
        cursor:pointer; box-shadow: 0 4px 12px rgba(0,0,0,0.4);
      `;
      btn.addEventListener("click", () => openPanel());
      document.body.appendChild(btn);
    }

    panel = buildPanel();
    injectPanelStyles();
    // Deferred until here (not raised from loadPersisted() itself) because
    // toast() reads `panel`, and loadPersisted() runs before buildPanel() -
    // see hard constraint #4 in AGENTS.md on nothing preceding buildPanel().
    if (loadFailed) notifyStorageError("Could not load saved combat-timer data - starting fresh.");
    // Restore the minimized state. The panel is always built first (hard
    // constraint #4) and removed again before the browser paints. A load
    // failure keeps it open, or its warning would never be seen.
    else if (!ui.panelOpen) closePanel();

    // Note: a scene-controls toolbar button was attempted and abandoned.
    // getSceneControlButtons fires exactly once, very early during Foundry's
    // own boot sequence - before a @run-at document-idle Tampermonkey script
    // can possibly attach a listener - and ui.controls.render() does not
    // re-invoke it afterward. The floating ⚔️ reopen button is therefore the
    // only entry point back into the panel once closed.

    // ---- Section renderers ---------------------------------------------------

    function renderMenu() {
      const el = panel.querySelector("#ctp-menu");
      el.style.display = menuOpen ? "block" : "none";
      if (!menuOpen) return;
      const archived = selectedSession !== "current";
      const items = [
        { key: "new", label: "🆕 Start a new session", hint: "archives the current one" },
        ...(archived ? [{ key: "delete", label: "🗑️ Delete this archived session", hint: "permanent", danger: true }] : []),
        { key: "export", label: "📤 Export this session" },
        { key: "import", label: "📥 Import into this session" },
        { key: "importnew", label: "📥 Import as a new archived session" },
        ...(importUndo ? [{ key: "undo", label: "↩ Undo last import" }] : []),
        { key: "dummy", label: "🧪 Load dummy data", hint: "only if empty" },
        { key: "resetpos", label: "📍 Reset panel position" },
        { key: "settings", label: "⚙️ Settings" },
      ];
      el.innerHTML = items.map((it) => `
        <div data-menu="${it.key}" data-hover style="cursor:pointer; padding:5px 7px; border-radius:5px;
             display:flex; justify-content:space-between; gap:8px; align-items:baseline;
             ${it.danger ? `color:${THEME.danger};` : ""}">
          <span>${it.label}</span>
          ${it.hint ? `<span style="opacity:0.45; font-size:10px;">${it.hint}</span>` : ""}
        </div>`).join("");

      el.querySelectorAll("[data-menu]").forEach((node) => {
        node.addEventListener("click", () => {
          const action = node.dataset.menu;
          menuOpen = false;
          if (action === "new" || action === "delete") deleteSelectedSession();
          else if (action === "export") exportSelectedSession();
          else if (action === "import" || action === "importnew") {
            importMode = action === "importnew" ? "new" : "replace";
            panel.querySelector("#ctp-import-file").click();
          }
          else if (action === "undo") undoImport();
          else if (action === "dummy") loadDummyData();
          else if (action === "resetpos") {
            ui.left = null;
            ui.top = 60;
            persistUi();
            applyPanelPosition();
          }
          else if (action === "settings") settingsPickerOpen = !settingsPickerOpen;
          renderPanel();
        });
      });
    }

    // Adjustable tracking-logic thresholds - opened from the "Settings" entry
    // in the ⋯ menu. Follows the same −/+ stepper pattern as the archive-cap
    // control in renderArchiveList(), just with two rows instead of one.
    const SETTINGS_ROWS = [
      {
        key: "shortMergeThresholdMs",
        label: "Merge pauses & quick turn-order corrections shorter than",
        hint: "A pause this short is dropped - absorbed into whatever ran right before it. A turn-order correction this quick (e.g. an accidental double-click skipping someone, caught right away) is dropped too - folded into the turn that follows instead of tracked as its own segment.",
        min: 0, max: 30000, step: 1000,
      },
      {
        key: "backtrackRecoverableThresholdMs",
        label: "Still fold turn-order corrections caught within",
        hint: "Slower than the setting above, but still under this, a correction is folded the same way - just with an Undo toast, in case it was actually a real backtrack (e.g. Delay/reorder) rather than a missed double-click.",
        min: 0, max: 120000, step: 5000,
      },
      {
        key: "setupPauseThresholdMs",
        label: "Assume Setup for pauses after segments shorter than",
        hint: "Guesses a pause is GM downtime (round-boundary), not a mid-decision interruption, when the segment right before it was this short.",
        min: 0, max: 60000, step: 1000,
      },
    ];
    function renderSettings() {
      const el = panel.querySelector("#ctp-settings");
      el.style.display = settingsPickerOpen ? "block" : "none";
      if (!settingsPickerOpen) return;
      el.innerHTML = SETTINGS_ROWS.map((r) => `
        <div style="padding:4px;">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
            <span>${r.label}</span>
            <span style="display:flex; align-items:center; gap:4px; flex-shrink:0;">
              <span data-setting="${r.key}" data-delta="${-r.step}" data-hover style="cursor:pointer; padding:0 5px; border-radius:4px;">−</span>
              <span style="font-variant-numeric:tabular-nums; min-width:2.5em; text-align:center;">${Math.round(ui[r.key] / 1000)}s</span>
              <span data-setting="${r.key}" data-delta="${r.step}" data-hover style="cursor:pointer; padding:0 5px; border-radius:4px;">+</span>
            </span>
          </div>
          <div style="opacity:0.55; font-size:10px; margin-top:1px;">${r.hint}</div>
        </div>`).join("");
      el.querySelectorAll("[data-setting]").forEach((node) => {
        node.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const key = node.dataset.setting;
          const delta = Number(node.dataset.delta);
          const row = SETTINGS_ROWS.find((r) => r.key === key);
          ui[key] = Math.min(row.max, Math.max(row.min, ui[key] + delta));
          persistUi();
          renderPanel();
        });
      });
    }

    function renderTabs() {
      const el = panel.querySelector("#ctp-tabs");
      const viewingArchived = selectedSession !== "current";
      const archivedLabel = viewingArchived
        ? formatArchiveLabel(archiveManifest.find((s) => s.id === selectedSession)?.startedAt ?? Date.now())
        : `Archived (${archiveManifest.length})`;
      el.innerHTML = `
        <span data-session="current" ${viewingArchived ? "data-hover" : ""}
          style="flex:1; text-align:center; padding:4px 2px; border-radius:5px; cursor:pointer;
                 ${viewingArchived ? "" : `background:${THEME.accent};`}
                 opacity:${viewingArchived ? "0.6" : "1"};">Now</span>
        <span id="ctp-archive-toggle" ${viewingArchived ? "" : (archiveManifest.length ? "data-hover" : "")}
          style="flex:2; text-align:center; padding:4px 2px; border-radius:5px;
                 white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
                 ${archiveManifest.length ? "cursor:pointer;" : "cursor:default;"}
                 ${viewingArchived ? `background:${THEME.accent};` : ""}
                 opacity:${viewingArchived ? "1" : (archiveManifest.length ? "0.6" : "0.35")};">${archivedLabel} ▾</span>`;
      el.querySelector('[data-session="current"]').addEventListener("click", () => {
        selectedSession = "current";
        archivePickerOpen = false;
        closeAllPickers();
        expandedGroups = new Set();
        liveGroupsSeeded = new Set();
        renderPanel();
      });
      el.querySelector("#ctp-archive-toggle").addEventListener("click", () => {
        if (!archiveManifest.length) return;
        archivePickerOpen = !archivePickerOpen;
        renderPanel();
      });
    }

    // The list of archived sessions - opened from the "Archived" control in
    // renderTabs(). A separate section (not folded into renderTabs()) so it
    // can hold an arbitrary, scrollable number of entries instead of being
    // squeezed into the fixed-width tab strip the way a 3rd/4th tab would be.
    function renderArchiveList() {
      const el = panel.querySelector("#ctp-archive-list");
      el.style.display = archivePickerOpen ? "block" : "none";
      if (!archivePickerOpen) return;
      const cap = ui.maxArchivedSessions;
      el.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; font-size:10px; opacity:0.6; padding:2px 4px 4px;">
          <span>${archiveManifest.length} of ${cap} kept</span>
          <span style="display:flex; align-items:center; gap:4px;">
            <span data-archive-cap="-5" data-hover style="cursor:pointer; padding:0 5px; border-radius:4px;">−</span>
            <span>Keep last ${cap}</span>
            <span data-archive-cap="5" data-hover style="cursor:pointer; padding:0 5px; border-radius:4px;">+</span>
          </span>
        </div>
        ${archiveManifest.map((s) => `
          <div class="ctp-chip" data-archive-pick="${s.id}" ${selectedSession === s.id ? "" : "data-hover"}
            style="display:block; margin:2px 0;
                   ${selectedSession === s.id ? `background:${THEME.accent};` : `border:1px solid ${THEME.chipBorder};`}">
            📦 ${formatArchiveLabel(s.startedAt)}
          </div>`).join("")}
      `;
      el.querySelectorAll("[data-archive-pick]").forEach((node) => {
        node.addEventListener("click", () => {
          selectedSession = node.dataset.archivePick;
          archivePickerOpen = false;
          closeAllPickers();
          expandedGroups = new Set();
          liveGroupsSeeded = new Set();
          renderPanel();
        });
      });
      const applyArchiveCap = (newCap) => {
        ui.maxArchivedSessions = newCap;
        persistUi();
        enforceArchiveCap(); // lowering the cap evicts excess immediately, not just on the next archive
        persist();
        renderPanel();
      };
      el.querySelectorAll("[data-archive-cap]").forEach((node) => {
        node.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const delta = Number(node.dataset.archiveCap);
          const newCap = Math.max(1, ui.maxArchivedSessions + delta);
          if (delta > 0 && newCap > ARCHIVE_CAP_CONFIRM_THRESHOLD) {
            confirmBar(`Keep ${newCap} archived sessions? Each one is its own browser-storage entry - large numbers use more storage.`, "Keep", () => applyArchiveCap(newCap));
          } else {
            applyArchiveCap(newCap);
          }
        });
      });
    }

    function renderLive() {
      const el = panel.querySelector("#ctp-live");
      const sessionMs = sessionTotalMs(allSegments());
      const totalLine = `<span>${formatDuration(Math.round(sessionMs / 1000))} total</span>`;

      if (selectedSession !== "current") {
        const entry = archiveManifest.find((s) => s.id === selectedSession);
        el.innerHTML = entry
          ? `<div style="display:flex; justify-content:space-between; font-size:11px; opacity:0.65;">
               <span>📦 Archived · started ${formatArchiveLabel(entry.startedAt)}</span>${totalLine}
             </div>
             <div style="font-size:11px; opacity:0.5; margin-top:5px;">Read-only view. Tracking continues on “Now”.</div>`
          : `<div style="font-size:11px; opacity:0.65;">📦 This archived session is gone</div>
             <div style="font-size:11px; opacity:0.5; margin-top:5px;">It may have just been deleted. Pick another from “Archived”.</div>`;
        return;
      }

      const combat = game.combat;
      const turnCount = combat?.turns?.length ?? 0;
      const where = combat
        ? `Round ${combat.round ?? "–"}${turnCount ? ` · turn ${(combat.turn ?? 0) + 1} of ${turnCount}` : ""}`
        : "No active combat";
      const paused = game.paused ? ` <span style="color:${PAUSED_COLOR};">⏸ paused</span>` : "";

      let body = `<div style="font-size:11px; opacity:0.5; margin-top:6px;">Nothing is being tracked right now.</div>`;
      if (currentSegment) {
        const owner = resolvedOwner(currentSegment);
        const color = isPlayerControlled(currentSegment) ? getCombatantColor(owner) : getCombatantColor(null);
        const who = ownerName(owner);
        body = `
          <div style="display:flex; align-items:center; gap:8px; margin-top:6px;">
            <span style="width:9px; height:9px; border-radius:50%; background:${color}; flex-shrink:0;"></span>
            <span title="${escapeHtml(currentSegment.combatantName)}${who ? ` (${escapeHtml(who)})` : ""}" style="flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600;">
              ${escapeHtml(currentSegment.combatantName)}${who ? ` <span style="opacity:0.55; font-weight:400;">${escapeHtml(who)}</span>` : ""}
            </span>
            <span id="ctp-live-dur" style="font-variant-numeric:tabular-nums;">${formatDuration(Math.round(segMs(currentSegment) / 1000))}</span>
            <span id="ctp-split" data-hover title="Split the running segment right now"
                  style="cursor:pointer; padding:4px 8px; border-radius:5px; border:1px solid ${THEME.controlBorder}; white-space:nowrap;">✂️ Split</span>
          </div>`;
      }

      el.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:baseline; font-size:11px; opacity:0.65;">
          <span>${where}${paused}</span>${totalLine}
        </div>
        ${body}`;

      const splitBtn = el.querySelector("#ctp-split");
      if (splitBtn) {
        splitBtn.addEventListener("click", () => {
          splitCurrentSegment();
          toast("Segment split. The new one starts now.");
          renderPanel();
        });
      }
    }

    // Every entry that appears in a total, in one place: players, the combined
    // GM bucket, and the Team/Setup categories when they have any time at all.
    // Shared by the panel summary and the chat bar chart so the two can never
    // disagree about who is in the session.
    function summaryEntries(segs) {
      const entries = perCombatantStats(segs).map((e) => ({ ...e, icon: "🧑", kind: "player" }));
      const gm = gmTotalStats(segs);
      const cat = categoryTotals(segs);
      if (gm.totalMs > 0) {
        // No turnCount/inTurnMs here - buildBarsContent() gets the GM's
        // per-round average from gmRoundStats() instead, since the GM has
        // no single "own turn" the way a player does.
        entries.push({ id: "gm-total", name: "GM", icon: "🎲", color: getCombatantColor(null), totalMs: gm.totalMs, byEntity: gm.byEntity, kind: "gm" });
      }
      if (cat.teamMs > 0) {
        entries.push({ id: "team-total", name: "Team", icon: "👥", color: TEAM_COLOR, totalMs: cat.teamMs, kind: "flat" });
      }
      if (cat.setupMs > 0) {
        entries.push({ id: "setup-total", name: "Setup", icon: "🛠️", color: SETUP_COLOR, totalMs: cat.setupMs, kind: "flat" });
      }
      entries.sort((a, b) => b.totalMs - a.totalMs);
      return entries;
    }

    // Collapsed: one proportion strip answering "was this fight lopsided", plus
    // the three biggest by name. Expanded: a labelled mini-bar per entry. The
    // strip deliberately does not try to identify anyone - every slice carries
    // a title tooltip, and the expanded state is the labelled view.
    function renderSummary() {
      const el = panel.querySelector("#ctp-summary");
      const segs = allSegments();
      const entries = summaryEntries(segs);
      if (!entries.length) {
        el.innerHTML = `<div style="font-size:11px; opacity:0.5;">No tracked time yet.</div>`;
        return;
      }
      // Shared denominator with the chat report's bars (sessionTotalMs(), not
      // the sum of entries) - leftover time (a segment with no active
      // combatant, e.g. pre-combat setup) isn't in any entry, so without this
      // it would silently vanish from the strip instead of showing as "Other".
      const entriesMs = entries.reduce((sum, e) => sum + e.totalMs, 0);
      const sessionMs = sessionTotalMs(segs);
      const total = Math.max(sessionMs, entriesMs) || 1;
      const leftoverMs = Math.max(0, sessionMs - entriesMs);
      const strip = entries.map((e) => `
        <div title="${escapeHtml(e.name)} · ${formatDuration(Math.round(e.totalMs / 1000))} · ${pct(e.totalMs, total)}%"
             style="width:${(e.totalMs / total) * 100}%; min-width:3px; background:${e.color};"></div>`).join("")
        + (leftoverMs > 0 ? `
        <div title="Other (no active turn, e.g. pre-combat setup) · ${formatDuration(Math.round(leftoverMs / 1000))} · ${pct(leftoverMs, total)}%"
             style="width:${(leftoverMs / total) * 100}%; min-width:3px; background:rgba(255,255,255,0.15);"></div>` : "");

      let detail = "";
      if (ui.summaryOpen) {
        const max = Math.max(1, ...entries.map((e) => e.totalMs));
        const rows = entries.map((e) => `
          <div style="display:flex; align-items:center; gap:7px; padding:2px 0; font-size:11px;">
            <span title="${escapeHtml(e.name)}" style="width:56px; flex-shrink:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(e.name)}</span>
            <span style="flex:1; height:6px; border-radius:3px; background:rgba(255,255,255,0.07); overflow:hidden;">
              <span style="display:block; height:100%; width:${Math.max(3, (e.totalMs / max) * 100)}%; background:${e.color};"></span>
            </span>
            <span style="width:46px; text-align:right; opacity:0.8; font-variant-numeric:tabular-nums;">${formatDuration(Math.round(e.totalMs / 1000))}</span>
          </div>`).join("");
        // The GM bar above combines monster time with any gm-recategorized
        // time (that combination is a deliberate, closed decision - see
        // gmTotalStats()). This is the only place that isolates just the
        // creatures' own share of it, only computed when actually shown.
        const npc = npcAggregate(segs);
        const npcLine = npc.turns
          ? `<div style="margin-top:6px; padding-top:6px; border-top:1px solid rgba(255,255,255,0.08); font-size:10px; opacity:0.6;">
               👹 Monsters: ${formatDuration(npc.totalS)} · Ø ${formatDuration(npc.avgS)}/turn
             </div>`
          : "";
        detail = `<div style="margin-top:8px;">${rows}</div>${npcLine}`;
      }

      const top = entries.slice(0, 3)
        .map((e) => `${escapeHtml(e.name)} ${formatDuration(Math.round(e.totalMs / 1000))}`).join(" · ");
      // Full list, not just the top 3 - the tooltip for whichever of the two
      // (truncated "top 3" text, or the collapsed "N entries" count) is
      // currently shown, so nothing here is a dead end.
      const allNamed = entries
        .map((e) => `${e.name} ${formatDuration(Math.round(e.totalMs / 1000))}`).join(" · ");

      el.innerHTML = `
        <div style="display:flex; height:10px; border-radius:3px; overflow:hidden;">${strip}</div>
        <div style="display:flex; justify-content:space-between; gap:8px; font-size:10px; opacity:0.6; margin-top:6px;">
          <span title="${escapeHtml(allNamed)}" style="min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${ui.summaryOpen ? `${entries.length} entries` : top}</span>
          <span id="ctp-summary-toggle" style="cursor:pointer; opacity:0.85; flex-shrink:0;">Details ${ui.summaryOpen ? "▴" : "▾"}</span>
        </div>
        ${detail}`;

      el.querySelector("#ctp-summary-toggle").addEventListener("click", () => {
        ui.summaryOpen = !ui.summaryOpen;
        persistUi();
        renderPanel();
      });
    }

    const SEG_FILTERS = [
      { key: "all", label: "All" },
      { key: "setup", label: "Setup" },
      { key: "reassigned", label: "Reassigned" },
      { key: "long", label: ">1m" },
    ];
    function segmentMatchesFilter(seg) {
      if (segFilter === "setup") return seg.category === "setup" || seg.category === "ignore";
      // A "gm" category on an owned segment (ownerId set) means a human
      // manually recategorized it - that's the anomaly worth surfacing. A
      // genuinely unowned combatant's own turn is ALSO "gm" by default now
      // (see defaultCategory()), but that's every routine monster turn, not
      // a manual intervention, so it's deliberately excluded here.
      if (segFilter === "reassigned") return !!seg.overrideOwnerId || (seg.category === "gm" && seg.ownerId != null) || seg.category === "team";
      if (segFilter === "long") return segMs(seg) >= 60_000;
      return true;
    }
    function renderFilters() {
      const el = panel.querySelector("#ctp-filters");
      el.innerHTML = `<span style="opacity:0.5;">Filter</span>` + SEG_FILTERS.map((f) => `
        <span class="ctp-chip" data-filter="${f.key}" ${segFilter === f.key ? "" : "data-hover"}
          style="border-radius:9px;
                 ${segFilter === f.key ? `background:${THEME.accent};` : `border:1px solid ${THEME.chipBorder}; opacity:0.6;`}">${f.label}</span>`).join("");
      el.querySelectorAll("[data-filter]").forEach((node) => {
        node.addEventListener("click", () => {
          segFilter = node.dataset.filter;
          renderPanel();
        });
      });
    }

    // ---- Segment list --------------------------------------------------------

    // Display-side grouping. Deliberately NOT buildTurnSlots(): that one drops
    // "ignore" segments entirely (correct for statistics, useless here - you
    // could never un-ignore one), and its slots are keyed for aggregation
    // rather than for a stable DOM identity across renders.
    function buildDisplayGroups() {
      const groups = [];
      for (const seg of allSegments()) {
        if (!groups.length || opensDisplayGroup(seg)) {
          groups.push({ key: seg.id, opener: seg, round: seg.round, segments: [seg] });
        } else {
          groups[groups.length - 1].segments.push(seg);
        }
      }
      return groups;
    }
    // Excludes "ignore"-category time - a group spanning a split-off,
    // manually-ignored wall-clock gap shouldn't show that gap baked into its
    // header total (statistics already exclude it via buildTurnSlots(); this
    // keeps the segment list's own display honest about the same thing).
    function groupTotalMs(g) {
      return g.segments.reduce((sum, s) => sum + (s.category === "ignore" ? 0 : segMs(s)), 0);
    }
    function groupIgnoredMs(g) {
      return g.segments.reduce((sum, s) => sum + (s.category === "ignore" ? segMs(s) : 0), 0);
    }
    function groupIsLive(g) {
      return g.segments.some((s) => s.end === null);
    }

    // The rebuild is skipped when nothing that affects the markup changed, so
    // the list keeps its scroll position and any text selection instead of
    // being thrown away once per second. Only the durations of the live
    // segment/group tick, and those are patched in place.
    function segmentSignature(groups) {
      const parts = [
        selectedSession, segFilter, openCatSegId ?? "", playerPickerSegId ?? "", [...expandedGroups].sort().join(","),
        [...collapsedRounds].sort().join(","),
        selectedSegId ?? "",
        pendingCarve ? `${pendingCarve.segId}:${pendingCarve.startMs}:${pendingCarve.durMs}` : "",
        mergePair ? `${mergePair.prevId}:${mergePair.nextId}` : "",
      ];
      for (const g of groups) {
        parts.push(`G${g.key}:${g.segments.length}`);
        for (const s of g.segments) {
          // combatantName included - syncCombatantNames() mutates it in
          // place on already-created segments when a module reveals a
          // hidden NPC name mid-combat, and without it in the signature the
          // list wouldn't reflect that until some other field changed too.
          // start included alongside end - a merge or a carve can each shift
          // or create a segment's start without its own end ever changing.
          parts.push(`${s.id}:${s.category}:${s.overrideOwnerId ?? ""}:${s.defeated ? 1 : 0}:${s.combatantName}:${s.start}:${s.end === null ? "live" : s.end}`);
        }
      }
      return parts.join("|");
    }

    // What color a segment's own dot/chip would be - a "player" segment by
    // its (possibly reassigned) owner's color, everything else by its
    // category color. Shared by groupHTML()'s composition chip, the round
    // container's own composition strip, and the cut/merge timeline's
    // blocks, so all three agree on what color means what.
    function chipColorFor(seg) {
      return seg.category === "player"
        ? getCombatantColor(resolvedOwner(seg))
        : (CATEGORY_META[seg.category]?.bg ?? CATEGORY_META.player.bg);
    }

    // The group's segments actually shown on the cut/merge timeline -
    // "ignore" segments (a manually-flagged wall-clock gap, not real time)
    // are excluded entirely, matching how buildTurnSlots() already treats
    // them ("never becomes part of any slot"). Shown as their own block,
    // they'd be selectable/cuttable/mergeable, and their duration would
    // skew every proportional-width and drag-position calculation relative
    // to what groupTotalMs() (the group header's own displayed total)
    // already excludes - and index-based "adjacent block" math (the merge
    // tools) would misfire the moment one sits between two real blocks.
    // Shared by every timeline render/interaction below so all of them stay
    // in agreement about which segments are actually on the bar.
    function timelineSegments(g) {
      return g.segments.filter((s) => s.category !== "ignore");
    }

    // Finds whichever group a segment currently belongs to and re-expands
    // it - shared by the carve/merge confirm handlers below. A group's key
    // is its opener's id, which a merge or a carve can change (the opener
    // itself getting merged away, or a new segment becoming the group's
    // first segment) - re-deriving the group fresh and expanding whatever
    // its CURRENT key actually is avoids the now-stale key silently leaving
    // the group collapsed right after the edit that was just made to it
    // (the same problem the old retroactive-split UI's own confirm handler
    // already had to solve the same way, before the cut/merge timeline
    // replaced it).
    function reopenGroupContaining(segId) {
      const g = buildDisplayGroups().find((gr) => gr.segments.some((s) => s.id === segId));
      if (g) expandedGroups.add(g.key);
    }

    // The interactive cut/merge surface for a fully-CLOSED group (a group
    // still containing the live segment keeps the plain per-row list only -
    // see groupHTML() - since a running duration has nothing stable to
    // click/drag on and already has its own ✂️ Split button on the live
    // line). Each segment becomes a proportional block on a single bar;
    // clicking a block selects it (turning the pointer into scissors while
    // hovering it - see the [data-blk-seg] handlers in renderSegments()): a
    // plain click cuts at that position, a drag selects a span and asks who
    // it belongs to (carveSpan()). A small arrow/drag control appears above
    // the selection to merge it into whichever neighbor is clicked or
    // dragged onto (mergeSegments()). Blocks are colored via chipColorFor(),
    // the same function the row list and its composition chip already use,
    // so nothing the bar shows ever contradicts what expanding a segment's
    // own row would reveal.
    function timelineHTML(g) {
      const segs = timelineSegments(g);
      const span = segs.reduce((sum, s) => sum + segMs(s), 0) || 1;
      const blocks = segs.map((s) => {
        const w = (segMs(s) / span) * 100;
        const cls = ["ctp-blk"];
        if (s.id === selectedSegId) cls.push("ctp-blk-selected", "ctp-blk-armed");
        if (s.trigger === "pause") cls.push("ctp-blk-paused");
        return `<div class="${cls.join(" ")}" data-blk-seg="${s.id}" style="width:${w}%; --c:${chipColorFor(s)};"></div>`;
      }).join("");

      const selIdx = segs.findIndex((s) => s.id === selectedSegId);
      let toolsRow = "";
      if (selIdx >= 0 && !pendingCarve && !mergePair) {
        const leftOk = selIdx > 0, rightOk = selIdx < segs.length - 1;
        toolsRow = `<div class="ctp-toolsrow"><div class="ctp-tools">
            <span class="ctp-tool-arrow${leftOk ? "" : " off"}" data-merge-dir="-1" title="Merge into the previous segment">◀</span>
            <span class="ctp-tool-hold" data-merge-hold="1" title="Drag onto a neighbor to merge">⠿</span>
            <span class="ctp-tool-arrow${rightOk ? "" : " off"}" data-merge-dir="1" title="Merge into the next segment">▶</span>
          </div></div>`;
      }

      const hint = pendingCarve || mergePair ? ""
        : selIdx >= 0 ? "Scissors: click to cut · drag to select a span"
        : "Click a segment to select it.";

      return `
        <div class="ctp-trackwrap">
          ${toolsRow}
          <div class="ctp-track" data-track="${g.key}"><div class="ctp-trackfill">${blocks}</div></div>
          ${hint ? `<div style="font-size:10px; opacity:0.5; margin-top:6px;">${hint}</div>` : ""}
          ${carveOrMergeBarHTML(g)}
        </div>`;
    }

    // The follow-up bar under a group's timeline once a span has been
    // carved out (asking who it belongs to) or a merge has been proposed
    // (asking, only when needed, whose identity survives). Kept as its own
    // function rather than inlined into timelineHTML() so both branches can
    // early-return "" without the caller needing to know which case applied.
    function carveOrMergeBarHTML(g) {
      if (pendingCarve && g.segments.some((s) => s.id === pendingCarve.segId)) {
        const playerChips = getCombatPlayers().map((p) => `
          <span class="ctp-chip" data-carve-owner="${p.ownerId}"
            style="background:${p.color}; color:${labelColorOn(p.color)};">${escapeHtml(p.name)}</span>`).join("");
        const otherCats = ["gm", "team", "setup", "ignore"]
          .map((key) => `<span class="ctp-chip" data-carve-cat="${key}" data-hover
            style="border:1px solid ${THEME.chipBorder};">${CATEGORY_META[key].label}</span>`).join("");
        return `
          <div style="margin-top:7px; font-size:10px;">
            <div style="opacity:0.6; margin-bottom:4px;">This ${formatDuration(Math.round(pendingCarve.durMs / 1000))} belongs to</div>
            <div style="display:flex; flex-wrap:wrap; gap:4px;">
              ${playerChips}${otherCats}
              <span class="ctp-chip" data-carve-cancel="1" data-hover style="border:1px solid ${THEME.chipBorder};">Cancel</span>
            </div>
          </div>`;
      }
      if (mergePair && g.segments.some((s) => s.id === mergePair.prevId)) {
        const prevSeg = findSegment(mergePair.prevId), nextSeg = findSegment(mergePair.nextId);
        if (!prevSeg || !nextSeg) return "";
        if (segmentsHaveSameIdentity(prevSeg, nextSeg)) {
          return `
            <div style="margin-top:7px; font-size:10px; display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
              <span style="opacity:0.6;">Merge these into one segment?</span>
              <span class="ctp-chip" data-merge-confirm="prev" style="background:${THEME.accent}; color:#fff;">⌫ Merge</span>
              <span class="ctp-chip" data-merge-cancel="1" data-hover style="border:1px solid ${THEME.chipBorder};">Cancel</span>
            </div>`;
        }
        const option = (label, which, seg) => {
          const c = chipColorFor(seg);
          return `<span class="ctp-chip" data-merge-confirm="${which}" style="background:${c}; color:${labelColorOn(c)};">${label}</span>`;
        };
        return `
          <div style="margin-top:7px; font-size:10px;">
            <div style="opacity:0.6; margin-bottom:4px;">Different categories - merge as</div>
            <div style="display:flex; flex-wrap:wrap; gap:4px;">
              ${option("Earlier", "prev", prevSeg)}
              ${option("Later", "next", nextSeg)}
              <span class="ctp-chip" data-merge-cancel="1" data-hover style="border:1px solid ${THEME.chipBorder};">Cancel</span>
            </div>
          </div>`;
      }
      return "";
    }

    // Applies a completed carve - shared by the category chips and the
    // player chips in carveOrMergeBarHTML(), so both paths end the gesture
    // identically (clear pendingCarve, reopen the (possibly new) group,
    // drop the selection, persist, toast).
    function finishCarve(category, overrideOwnerId) {
      if (!pendingCarve) return;
      const seg = findSegment(pendingCarve.segId);
      const { segId, startMs, durMs } = pendingCarve;
      pendingCarve = null;
      if (!seg) { renderPanel(); return; }
      const carvedId = carveSpan(seg, startMs, durMs, category, overrideOwnerId);
      if (!carvedId) {
        toast("Couldn't carve that span - not enough room.");
        renderPanel();
        return;
      }
      reopenGroupContaining(carvedId);
      selectedSegId = null;
      persist();
      toast(`Assigned ${formatDuration(Math.round(durMs / 1000))} to ${category === "player" ? ownerName(overrideOwnerId) : CATEGORY_META[category].label}.`);
      renderPanel();
    }

    // Applies a completed merge - shared by the "⌫ Merge" (same-identity)
    // and "Earlier"/"Later" (different-identity) confirm chips.
    function finishMerge(which) {
      if (!mergePair) return;
      const prevSeg = findSegment(mergePair.prevId), nextSeg = findSegment(mergePair.nextId);
      mergePair = null;
      if (!prevSeg || !nextSeg) { renderPanel(); return; }
      const ownerSeg = which === "next" ? nextSeg : prevSeg;
      const mergedId = mergeSegments(prevSeg, nextSeg, ownerSeg);
      if (!mergedId) {
        toast("Couldn't merge those segments.");
        renderPanel();
        return;
      }
      reopenGroupContaining(mergedId);
      selectedSegId = null;
      persist();
      toast("Merged.");
      renderPanel();
    }


    function categoryChipHTML(seg) {
      const meta = CATEGORY_META[seg.category] ?? CATEGORY_META.player;
      return `<span class="ctp-chip" data-cat-open="${seg.id}" title="Change category"
        style="background:${meta.bg}; color:${meta.fg};">${meta.label} ▾</span>`;
    }

    function categoryPickerHTML(seg) {
      // "setup" defaults to GM-owned segments only (see defaultCategory()),
      // but the manual picker offers it on any segment regardless of owner -
      // a human deciding "this was really just admin time" overrides the
      // default the same way any other manual recategorization does.
      const cats = Object.entries(CATEGORY_META)
        .map(([key, meta]) => {
        const active = seg.category === key;
        const label = key === "player" ? `${meta.label}…` : meta.label;
        return `<span class="ctp-chip" data-seg-id="${seg.id}" data-cat="${key}" ${active ? "" : "data-hover"}
          style="${active ? `background:${meta.bg}; color:${meta.fg};` : `border:1px solid ${THEME.chipBorder};`}">${label}</span>`;
      }).join("");

      let players = "";
      if (playerPickerSegId === seg.id) {
        const chips = getCombatPlayers().map((p) => `
          <span class="ctp-chip" data-seg-id="${seg.id}" data-owner-pick="${p.ownerId}"
            style="background:${p.color}; color:${labelColorOn(p.color)};">${escapeHtml(p.name)}</span>`).join("");
        players = `
          <div style="display:flex; flex-wrap:wrap; gap:4px; margin-top:5px;">
            <span class="ctp-chip" data-seg-id="${seg.id}" data-owner-pick="__default__" data-hover
              style="border:1px dashed rgba(255,255,255,0.35); opacity:0.75;">↩ Default</span>
            ${chips}
          </div>`;
      }
      return `<div style="display:flex; flex-wrap:wrap; gap:4px; margin-top:5px;">${cats}</div>${players}`;
    }

    // What a segment's row should read as - shared by segRowHTML() and
    // groupHTML(). "player" (or a genuinely unowned combatant's own "gm"
    // turn - still real activity, just landing in the GM bucket) shows the
    // technical combatant, or whoever it was manually reassigned to via
    // overrideOwnerId. Anything else - setup/team/ignore, or a "gm"
    // recategorization of an OWNED turn - isn't that combatant's own
    // activity at all, it's a category of time, not a person's, so the
    // category's own label becomes the primary text instead (e.g. a
    // monster's turn split off as GM rules-lookup time reads as "GM", not
    // as if the monster were still doing something) - the technical
    // combatant is demoted to the same muted "(from ...)" note an actual
    // reassignment gets. `fallbackWho` (the account behind a still-genuine,
    // non-reassigned segment's technical owner) is only ever shown in that
    // one case; every other case's secondary note is always the raw
    // combatant name.
    function segmentDisplayName(seg, technicalName, fallbackWho) {
      const isGenuineActivity = seg.category === "player" || (seg.category === "gm" && seg.ownerId == null);
      if (!isGenuineActivity) {
        return { primary: CATEGORY_META[seg.category]?.label ?? technicalName, secondary: technicalName, isNote: true };
      }
      if (seg.overrideOwnerId) {
        return { primary: ownerName(seg.overrideOwnerId), secondary: technicalName, isNote: true };
      }
      return { primary: technicalName, secondary: fallbackWho, isNote: false };
    }

    function segRowHTML(seg) {
      const live = seg.end === null;
      const triggerIcon = seg.trigger === "pause" ? "⏸ "
        : seg.trigger === "split" ? "✂️ "
        : seg.trigger === "backtrack" ? "↩ "
        : seg.trigger === "delay-resume" ? "⏩ "
        : (seg.trigger === "unpause" || seg.trigger === "resume") ? "▶ " : "";
      const technicalName = seg.combatantId ? seg.combatantName : "(no combat)";
      const { primary, secondary, isNote } = segmentDisplayName(seg, technicalName, null);
      const origin = secondary
        ? ` <span style="opacity:0.45;">${isNote ? `(from ${escapeHtml(secondary)})` : escapeHtml(secondary)}</span>`
        : "";
      const defeated = seg.defeated ? " 💀" : "";
      const dur = formatDuration(Math.round(segMs(seg) / 1000));
      const fullText = secondary ? `${primary} ${isNote ? `(from ${secondary})` : secondary}` : primary;
      // No more ✂️ retro-split chip here - the group's own cut/merge
      // timeline (see timelineHTML(), rendered once above this whole list)
      // is now the entry point for carving a new segment out of any one of
      // these rows, live or closed alike.
      return `
        <div data-anchor-seg="${seg.id}" style="padding:4px 0;">
          <div style="display:flex; align-items:center; gap:6px; font-size:11px;">
            <span style="opacity:0.45; font-size:10px; font-variant-numeric:tabular-nums; flex-shrink:0;">${formatClock(seg.start)}</span>
            <span title="${escapeHtml(fullText)}" style="flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
              ${triggerIcon}${escapeHtml(primary)}${origin}${defeated}${live ? " ●" : ""}
            </span>
            <span ${live ? `data-live-dur="${seg.id}"` : ""} style="opacity:0.85; font-variant-numeric:tabular-nums; flex-shrink:0;">${dur}</span>
            ${categoryChipHTML(seg)}
          </div>
          ${openCatSegId === seg.id ? categoryPickerHTML(seg) : ""}
        </div>`;
    }

    function groupHTML(g, expanded) {
      const opener = g.opener;
      const owner = resolvedOwner(opener);
      const isPC = isPlayerControlled(opener);
      const who = ownerName(owner);
      const dot = isPC
        ? `<span style="width:8px; height:8px; border-radius:50%; background:${getCombatantColor(owner)}; flex-shrink:0;"></span>`
        : `<span style="flex-shrink:0;">👹</span>`;
      const live = groupIsLive(g);

      // A slot that never got split is one segment - by far the most common
      // shape in the list. While it contains the live segment, this stays a
      // single non-expandable row exactly as before (nothing stable to
      // cut/merge on a still-running duration, and the live line already has
      // its own ✂️ Split button). Once closed, it becomes expandable like any
      // other group - expanding reveals its own one-block cut/merge timeline
      // (timelineHTML() below), which is now the entry point for carving a
      // reaction out of it, superseding the old always-visible ✂️ chip.
      if (g.segments.length === 1) {
        const seg = g.segments[0];
        const total = formatDuration(Math.round(segMs(seg) / 1000));
        const { primary: primaryName, secondary: secondaryName, isNote } = segmentDisplayName(seg, seg.combatantName, who);
        const secondary = secondaryName
          ? ` <span style="opacity:0.45;">${isNote ? `(from ${escapeHtml(secondaryName)})` : escapeHtml(secondaryName)}</span>`
          : "";
        const fullText = secondaryName ? `${primaryName} ${isNote ? `(from ${secondaryName})` : secondaryName}` : primaryName;
        if (live) {
          return `
            <div data-anchor-group="${g.key}" style="border-bottom:1px solid rgba(255,255,255,0.05); padding:6px 10px;">
              <div style="display:flex; align-items:center; gap:6px; font-size:11px;">
                <span style="opacity:0.45; font-size:10px; font-variant-numeric:tabular-nums; flex-shrink:0;">${formatClock(seg.start)}</span>
                ${dot}
                <span title="${escapeHtml(fullText)}" style="flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
                  ${escapeHtml(primaryName)}${secondary}
                  ${seg.defeated ? " 💀" : ""} ●
                </span>
                <span data-live-dur="${seg.id}" style="font-variant-numeric:tabular-nums; flex-shrink:0; opacity:0.85;">${total}</span>
                ${categoryChipHTML(seg)}
              </div>
              ${openCatSegId === seg.id ? categoryPickerHTML(seg) : ""}
            </div>`;
        }
        const header = `
          <div data-group-row data-group="${g.key}" data-anchor-group="${g.key}" style="display:flex; align-items:center; gap:6px;
               padding:6px 10px; font-size:11px; cursor:pointer;">
            <span style="opacity:0.5; width:9px; flex-shrink:0;">${expanded ? "▾" : "▸"}</span>
            ${dot}
            <span title="${escapeHtml(fullText)}" style="flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
              ${escapeHtml(primaryName)}${secondary}${seg.defeated ? " 💀" : ""}
            </span>
            <span style="font-variant-numeric:tabular-nums; flex-shrink:0; opacity:0.85;">${total}</span>
            ${categoryChipHTML(seg)}
          </div>`;
        const catPicker = openCatSegId === seg.id ? `<div style="padding:0 10px 6px 10px;">${categoryPickerHTML(seg)}</div>` : "";
        if (!expanded) return `<div style="border-bottom:1px solid rgba(255,255,255,0.05);">${header}${catPicker}</div>`;
        return `
          <div style="border-bottom:1px solid rgba(255,255,255,0.05); background:#1b1b23;">
            ${header}${catPicker}
            <div style="margin:0 10px 6px 22px;">${timelineHTML(g)}</div>
          </div>`;
      }

      const total = formatDuration(Math.round(groupTotalMs(g) / 1000));
      const ignoredMs = groupIgnoredMs(g);
      // The time existed and was deliberately excluded, not hidden - shown
      // muted rather than folded silently into (or out of) the real total.
      const ignoredTag = ignoredMs > 0
        ? ` <span style="opacity:0.45;">· 🚫 ${formatDuration(Math.round(ignoredMs / 1000))}</span>`
        : "";
      // visibleSegments narrows which children render under the active
      // filter; the count/total above always reflect the group's real,
      // unfiltered contents so a filtered subtotal never masquerades as the
      // whole - the "X of Y" makes the gap explicit instead.
      const visible = g.visibleSegments ?? g.segments;
      const partsLabel = visible.length === g.segments.length
        ? `${g.segments.length} parts`
        : `${visible.length} of ${g.segments.length} parts`;
      // A collapsed group attributes its whole total to the opener's name and
      // color even when some of its parts were recategorized or reassigned
      // elsewhere - the children show the truth when expanded, but a small
      // composition chip (reusing proportionalSegmentsHtml(), same as
      // the chat report bars) signals the split at a glance instead. Colored
      // via chipColorFor() - the same function the timeline's own blocks use
      // below - so the chip lines up with what expanding reveals.
      // "ignore" segments are left out, matching groupTotalMs()'s exclusion.
      const countable = g.segments.filter((s) => s.category !== "ignore");
      const mixed = new Set(countable.map(chipColorFor)).size > 1;
      const compositionChip = mixed
        ? `<span title="Mixes more than one category/owner - expand to see the split"
                 style="flex-shrink:0; width:30px; height:7px; border-radius:3px; overflow:hidden; display:flex;">
             ${proportionalSegmentsHtml(countable.map((s) => ({ ms: segMs(s), color: chipColorFor(s) })), Infinity)}
           </span>`
        : "";
      // Same primary/secondary swap as the single-segment row above, driven
      // by the OPENER's own category/override - a child segment elsewhere in
      // the group being reassigned or recategorized is already flagged by
      // the composition chip, and shows correctly once expanded, without
      // changing what the collapsed header's own name line says. EXCEPT: a
      // group is structurally "this combatant's turn" (it starts at
      // isTurnStart()), so if the opener itself is the non-genuine outlier
      // (e.g. its first sliver got tagged Setup before the turn's actual
      // action happened) the header must not read as "Setup" for the whole
      // turn - it falls back to the plain technical identity instead, same
      // as if the opener had never been recategorized. A genuine reassignment
      // of the opener (category "player", overrideOwnerId set) still takes
      // priority and is shown, same as before.
      const openerGenuine = opener.category === "player" || (opener.category === "gm" && opener.ownerId == null);
      const { primary: openerPrimary, secondary: openerSecondaryName, isNote: openerIsNote } = openerGenuine
        ? segmentDisplayName(opener, opener.combatantName, who)
        : { primary: opener.combatantName, secondary: who, isNote: false };
      const openerSecondary = openerSecondaryName
        ? ` <span style="opacity:0.45;">${openerIsNote ? `(from ${escapeHtml(openerSecondaryName)})` : escapeHtml(openerSecondaryName)}</span>`
        : "";
      const headerFullText = openerSecondaryName
        ? `${openerPrimary} ${openerIsNote ? `(from ${openerSecondaryName})` : openerSecondaryName} · ${partsLabel}`
        : `${openerPrimary} · ${partsLabel}`;
      const header = `
        <div data-group-row data-group="${g.key}" data-anchor-group="${g.key}" style="display:flex; align-items:center; gap:6px;
             padding:6px 10px; font-size:11px; cursor:pointer;">
          <span style="opacity:0.5; width:9px; flex-shrink:0;">${expanded ? "▾" : "▸"}</span>
          ${dot}
          <span title="${escapeHtml(headerFullText)}" style="flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
            ${escapeHtml(openerPrimary)}${openerSecondary}
            <span style="opacity:0.4;"> · ${partsLabel}</span>
            ${live ? " ●" : ""}
          </span>
          ${compositionChip}
          <span ${live ? `data-group-dur="${g.key}"` : ""} style="font-variant-numeric:tabular-nums; flex-shrink:0;">${total}</span>${ignoredTag}
        </div>`;

      if (!expanded) return `<div style="border-bottom:1px solid rgba(255,255,255,0.05);">${header}</div>`;

      // visible is chronological (oldest first) within a group, so
      // visible[i-1] is always the older/prev side of the boundary between
      // it and visible[i]. The cut/merge timeline itself always reflects the
      // group's FULL, unfiltered segments (see timelineHTML()) - cutting or
      // merging needs the whole picture regardless of what the active filter
      // is currently hiding from the row list below it - and is only shown
      // once the group is fully closed; a still-live group keeps exactly the
      // plain row list it always had, nothing new here.
      const timeline = live ? "" : timelineHTML(g);
      const children = visible.map((s) => segRowHTML(s)).join("");
      return `
        <div style="border-bottom:1px solid rgba(255,255,255,0.05); background:#1b1b23;">
          ${header}
          <div style="margin:0 10px 6px 22px;">
            ${timeline}
            <div style="border-left:2px solid #33333f; padding-left:8px; ${timeline ? "margin-top:6px;" : ""}">${children}</div>
          </div>
        </div>`;
    }

    // Wraps a run of consecutive same-round groups (see renderSegments())
    // into one collapsible container with its own composition strip and
    // total, replacing the old flat "🔄 ROUND N" text marker. Shading
    // alternates by the round NUMBER itself (round % 2), not by position in
    // whatever's currently visible - so a specific round keeps the same
    // shade regardless of filtering/scrolling, rather than flickering
    // depending on what else happens to be shown. A round stays forced open
    // (ignoring collapsedRounds) while it contains the live group, or while
    // any filter is active - same "can't hide what you're filtering for"
    // reasoning renderSegments() already applies at the group level.
    function roundContainerHTML(round, roundGroups, filtering) {
      const roundLive = roundGroups.some(groupIsLive);
      const collapsed = !filtering && !roundLive && collapsedRounds.has(round);
      const total = roundGroups.reduce((sum, g) => sum + groupTotalMs(g), 0);
      const shadeClass = round % 2 === 0 ? "ctp-round-even" : "ctp-round-odd";
      const strip = proportionalSegmentsHtml(
        roundGroups.map((g) => ({ ms: Math.max(1, groupTotalMs(g)), color: chipColorFor(g.opener) })), Infinity);
      const turnWord = roundGroups.length === 1 ? "turn" : "turns";
      const head = `
        <div class="ctp-round-head" data-round-toggle="${round}">
          <span style="opacity:0.5;">${collapsed ? "▸" : "▾"}</span>
          <span style="flex:1;">🔄 ROUND ${round} <span style="opacity:0.45; letter-spacing:0;">· ${roundGroups.length} ${turnWord}</span></span>
          <span style="width:34px; height:5px; border-radius:3px; overflow:hidden; display:flex; flex-shrink:0;">${strip}</span>
          <span style="font-variant-numeric:tabular-nums; opacity:0.7;">${formatDuration(Math.round(total / 1000))}</span>
        </div>`;
      const body = collapsed ? "" : roundGroups.map((g) => groupHTML(g, filtering || expandedGroups.has(g.key))).join("");
      return `<div class="${shadeClass}">${head}${body}</div>`;
    }

    function renderSegments() {
      const host = panel.querySelector("#ctp-segments");
      let groups = buildDisplayGroups();
      // Liveness only seeds the *initial* expanded state, once per group key -
      // after that it's tracked in expandedGroups like every other group, so
      // the chevron can actually collapse a still-running group.
      for (const g of groups) {
        if (groupIsLive(g) && !liveGroupsSeeded.has(g.key)) {
          expandedGroups.add(g.key);
          liveGroupsSeeded.add(g.key);
        }
      }
      const filtering = segFilter !== "all";
      if (filtering) {
        // Keep g.segments as the group's real, full list (groupTotalMs() etc.
        // all read it) - only visibleSegments narrows for display, so a
        // filtered group's header can still show its true total instead of a
        // filtered subtotal masquerading as the whole.
        groups = groups
          .map((g) => ({ ...g, visibleSegments: g.segments.filter(segmentMatchesFilter) }))
          .filter((g) => g.visibleSegments.length);
      }

      const sig = segmentSignature(groups);
      if (sig === lastSegSig) {
        // Nothing structural changed - only patch the two things that tick.
        host.querySelectorAll("[data-live-dur]").forEach((node) => {
          const seg = findSegment(node.dataset.liveDur);
          if (seg) node.textContent = formatDuration(Math.round(segMs(seg) / 1000));
        });
        host.querySelectorAll("[data-group-dur]").forEach((node) => {
          const g = groups.find((x) => x.key === node.dataset.groupDur);
          if (g) node.textContent = formatDuration(Math.round(groupTotalMs(g) / 1000));
        });
        return;
      }
      lastSegSig = sig;

      if (!groups.length) {
        host.innerHTML = `<div style="opacity:0.5; padding:10px; font-size:11px;">${
          filtering ? "Nothing matches this filter." : "No data yet — import a session, or wait for combat to start."
        }</div>`;
        return;
      }

      // Newest first, chronological inside a group. Consecutive groups
      // sharing a round get wrapped into one collapsible container
      // (roundContainerHTML()) instead of a flat "🔄 ROUND N" text marker -
      // a group with round == null (no round to attribute it to) is left
      // exactly as before, unwrapped.
      const ordered = [...groups].reverse();
      let html = "";
      let i = 0;
      while (i < ordered.length) {
        const g = ordered[i];
        if (g.round == null) {
          const expanded = filtering || expandedGroups.has(g.key);
          html += groupHTML(g, expanded);
          i++;
          continue;
        }
        const round = g.round;
        const roundGroups = [];
        while (i < ordered.length && ordered[i].round === round) { roundGroups.push(ordered[i]); i++; }
        html += roundContainerHTML(round, roundGroups, filtering);
      }

      // Anchor on the topmost visible row's own element instead of a raw
      // scrollTop pixel offset - the list is newest-first (new content
      // inserts at the top), so a bare offset points at different content
      // after every new segment (only invisible at scrollTop === 0).
      const hostRectBefore = host.getBoundingClientRect();
      let anchor = null;
      for (const node of host.querySelectorAll("[data-anchor-group], [data-anchor-seg]")) {
        const rect = node.getBoundingClientRect();
        if (rect.bottom > hostRectBefore.top) {
          const attr = node.hasAttribute("data-anchor-seg") ? "data-anchor-seg" : "data-anchor-group";
          const id = node.getAttribute(attr);
          // If this anchor is a child segment, also remember its enclosing
          // group's own key (which survives the group being collapsed, since
          // the header keeps data-anchor-group) as a fallback - so collapsing
          // a group scrolled halfway down the list re-anchors on its
          // now-collapsed header instead of snapping to the top.
          const fallbackKey = attr === "data-anchor-seg" ? groups.find((g) => g.segments.some((s) => s.id === id))?.key ?? null : null;
          anchor = {
            selector: `[${attr}="${CSS.escape(id)}"]`,
            fallbackSelector: fallbackKey ? `[data-anchor-group="${CSS.escape(fallbackKey)}"]` : null,
            offset: rect.top - hostRectBefore.top,
          };
          break;
        }
      }

      host.innerHTML = html;

      const newAnchorEl = anchor && (host.querySelector(anchor.selector) ?? (anchor.fallbackSelector && host.querySelector(anchor.fallbackSelector)));
      if (newAnchorEl) {
        const hostRectAfter = host.getBoundingClientRect();
        const newOffset = newAnchorEl.getBoundingClientRect().top - hostRectAfter.top;
        host.scrollTop = newOffset - anchor.offset;
      }

      host.querySelectorAll("[data-group]").forEach((node) => {
        node.addEventListener("click", () => {
          const key = node.dataset.group;
          const expanding = !expandedGroups.has(key);
          if (expandedGroups.has(key)) expandedGroups.delete(key);
          else expandedGroups.add(key);
          closeAllPickers();
          renderPanel();
          if (expanding) {
            // renderPanel()'s own anchor-preserve logic keeps the header
            // pinned where it was, which leaves everything newly revealed
            // hidden below the fold - scroll the group's last row into view
            // instead, so expanding doesn't require a separate manual scroll
            // to reach the end of it.
            const headerEl = host.querySelector(`[data-group="${CSS.escape(key)}"]`);
            const rows = headerEl?.parentElement?.querySelectorAll("[data-anchor-seg]");
            rows?.[rows.length - 1]?.scrollIntoView({ block: "nearest" });
          }
        });
      });
      // categoryPickerHTML()'s own chips (and, once open, its player-list
      // chips) render as extra direct children of the segment's/group's
      // anchor wrapper, appended after the row itself - opening either one
      // near the bottom of the list used to leave the newly revealed
      // buttons below the fold, same problem as expanding a group above.
      // Scrolling the wrapper's current last child into view covers both
      // cases uniformly, since whichever picker just opened is always that
      // last child right after render. The wrapper's attribute (data-anchor-seg
      // vs. data-anchor-group) has to be read from the click's own ancestor
      // chain *before* rerendering, not guessed from the id afterward - a
      // multi-segment group's opening segment gets both a data-anchor-group
      // (on the collapsed/expanded header) and its own data-anchor-seg (as a
      // child row once expanded) carrying the *same* id, and a plain id-only
      // selector would ambiguously match the header instead of that row.
      const scrollPickerIntoView = (attr, id) => {
        host.querySelector(`[${attr}="${CSS.escape(id)}"]`)?.lastElementChild?.scrollIntoView({ block: "nearest" });
      };
      host.querySelectorAll("[data-cat-open]").forEach((node) => {
        node.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const id = node.dataset.catOpen;
          const opening = openCatSegId !== id;
          const attr = node.closest("[data-anchor-seg]") ? "data-anchor-seg" : "data-anchor-group";
          closeAllPickers();
          if (opening) openCatSegId = id;
          renderPanel();
          if (opening) scrollPickerIntoView(attr, id);
        });
      });
      host.querySelectorAll("[data-cat]").forEach((node) => {
        node.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const seg = findSegment(node.dataset.segId);
          if (!seg) return;
          const cat = node.dataset.cat;
          if (cat === "player") {
            // Don't assign straight away - open the player list, so the time
            // can go to somebody other than the technical owner. This only
            // ever fires from inside an already-open category picker (the
            // "Player…" chip lives in categoryPickerHTML()'s own output), so
            // closeAllPickers() has to be followed by re-affirming
            // openCatSegId - otherwise categoryPickerHTML(seg), gated on
            // openCatSegId === seg.id, stops rendering entirely and the
            // whole picker (player list included) collapses on this click.
            const opening = playerPickerSegId !== seg.id;
            const attr = node.closest("[data-anchor-seg]") ? "data-anchor-seg" : "data-anchor-group";
            closeAllPickers();
            openCatSegId = seg.id;
            if (opening) playerPickerSegId = seg.id;
            renderPanel();
            if (opening) scrollPickerIntoView(attr, seg.id);
            return;
          }
          seg.category = cat;
          seg.overrideOwnerId = null;
          closeAllPickers();
          markSelectedSessionDirty();
          persist();
          toast(`Marked as ${CATEGORY_META[cat].label}.`);
          renderPanel();
        });
      });
      host.querySelectorAll("[data-owner-pick]").forEach((node) => {
        node.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const seg = findSegment(node.dataset.segId);
          if (!seg) return;
          const pick = node.dataset.ownerPick;
          seg.category = "player";
          seg.overrideOwnerId = pick === "__default__" ? null : pick;
          closeAllPickers();
          markSelectedSessionDirty();
          persist();
          toast(pick === "__default__" ? "Back to the default owner." : `Reassigned to ${ownerName(pick)}.`);
          renderPanel();
        });
      });
      host.querySelectorAll("[data-round-toggle]").forEach((node) => {
        node.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const round = Number(node.dataset.roundToggle);
          if (collapsedRounds.has(round)) collapsedRounds.delete(round);
          else collapsedRounds.add(round);
          renderPanel();
        });
      });

      // ---- Cut/merge timeline: selection, scissors cut/carve, merge -----
      // First click on a block only selects it; a SECOND interaction on the
      // now-selected block starts a real drag (setPointerCapture on that
      // same block, matching the header-drag/resize-handle pattern already
      // used elsewhere in this file - move/up/cancel all target the element
      // that captured the pointer, so no document-level listener is needed).
      // A plain click (no real movement) cuts at that position; a drag
      // selects a span and opens the assignment bar (carveOrMergeBarHTML()).
      host.querySelectorAll("[data-blk-seg]").forEach((blk) => {
        const segId = blk.dataset.blkSeg;
        blk.addEventListener("pointerdown", (ev) => {
          if (segId !== selectedSegId) {
            closeAllPickers();
            selectedSegId = segId;
            renderPanel();
            return;
          }
          const track = blk.closest(".ctp-track");
          const rect = track.getBoundingClientRect();
          if (!rect.width) return;
          trackDrag = { segId, trackEl: track, x0: ev.clientX, startPx: ev.clientX - rect.left, moved: false };
          blk.setPointerCapture(ev.pointerId);
        });
        blk.addEventListener("pointermove", (ev) => {
          const seg = findSegment(segId);
          if (!seg || segId !== selectedSegId) return;
          const track = blk.closest(".ctp-track");
          const rect = track.getBoundingClientRect();
          if (!rect.width) return;
          const g = buildDisplayGroups().find((gr) => gr.key === track.dataset.track);
          if (!g) return;
          const segs = timelineSegments(g);
          const span = segs.reduce((sum, s) => sum + segMs(s), 0) || 1;
          const segStart = segs.slice(0, segs.indexOf(seg)).reduce((sum, s) => sum + segMs(s), 0);
          const x = Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
          track.querySelectorAll(".ctp-band, .ctp-cutline, .ctp-tip").forEach((n) => n.remove());
          const tip = document.createElement("div");
          tip.className = "ctp-tip";
          tip.style.left = `${x}px`;
          if (trackDrag && trackDrag.segId === segId) {
            trackDrag.moved = Math.abs(ev.clientX - trackDrag.x0) >= 4;
            const mark = document.createElement("div");
            if (!trackDrag.moved) {
              mark.className = "ctp-cutline";
              mark.style.left = `${x}px`;
            } else {
              mark.className = "ctp-band";
              mark.style.left = `${Math.min(trackDrag.startPx, x)}px`;
              mark.style.width = `${Math.abs(x - trackDrag.startPx)}px`;
            }
            track.appendChild(mark);
            const s0 = (Math.min(trackDrag.startPx, x) / rect.width) * span;
            const s1 = (Math.max(trackDrag.startPx, x) / rect.width) * span;
            tip.textContent = trackDrag.moved
              ? `+${formatDuration(Math.round(Math.max(0, s0 - segStart) / 1000))} · ${formatDuration(Math.round((s1 - s0) / 1000))}`
              : `+${formatDuration(Math.round(Math.max(0, s0 - segStart) / 1000))}`;
          } else {
            tip.textContent = `+${formatDuration(Math.round(Math.max(0, (x / rect.width) * span - segStart) / 1000))}`;
          }
          track.appendChild(tip);
        });
        const endTrackDrag = (ev) => {
          if (!trackDrag || trackDrag.segId !== segId) return;
          const track = trackDrag.trackEl;
          const rect = track.getBoundingClientRect();
          track.querySelectorAll(".ctp-band, .ctp-cutline, .ctp-tip").forEach((n) => n.remove());
          const { startPx, moved } = trackDrag;
          trackDrag = null;
          if (!rect.width) return;
          const seg = findSegment(segId);
          if (!seg) return;
          const g = buildDisplayGroups().find((gr) => gr.segments.some((s) => s.id === segId));
          if (!g) return;
          const segs = timelineSegments(g);
          const span = segs.reduce((sum, s) => sum + segMs(s), 0) || 1;
          const segStart = segs.slice(0, segs.indexOf(seg)).reduce((sum, s) => sum + segMs(s), 0);
          const totalMs = segMs(seg);
          const x = Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
          const clampRel = (px) => Math.max(MIN_SEGMENT_MS, Math.min(totalMs - MIN_SEGMENT_MS, (px / rect.width) * span - segStart));
          if (!canRetroSplit(seg)) {
            toast("Too short to cut further.");
            return;
          }
          if (!moved) {
            const rel = clampRel(x);
            const openerId = insertRetroactiveSplit(seg, totalMs - rel, true);
            if (!openerId) { toast("Not enough room to cut there."); return; }
            reopenGroupContaining(seg.id);
            selectedSegId = null;
            markSelectedSessionDirty();
            persist();
            toast(`Cut at +${formatDuration(Math.round(rel / 1000))}.`);
            renderPanel();
          } else {
            const r0 = clampRel(Math.min(startPx, x));
            const r1 = clampRel(Math.max(startPx, x));
            if (r1 - r0 < MIN_SEGMENT_MS) { toast("That span is too short."); return; }
            pendingCarve = { segId, startMs: r0, durMs: r1 - r0 };
            renderPanel();
          }
        };
        blk.addEventListener("pointerup", endTrackDrag);
        blk.addEventListener("pointercancel", endTrackDrag);
      });

      host.querySelectorAll("[data-merge-dir]").forEach((node) => {
        node.addEventListener("click", (ev) => {
          ev.stopPropagation();
          if (node.classList.contains("off")) return;
          const dir = Number(node.dataset.mergeDir);
          const g = buildDisplayGroups().find((gr) => gr.segments.some((s) => s.id === selectedSegId));
          if (!g) return;
          const segs = timelineSegments(g);
          const idx = segs.findIndex((s) => s.id === selectedSegId);
          const otherIdx = idx + dir;
          if (otherIdx < 0 || otherIdx >= segs.length) return;
          const [prevSeg, nextSeg] = dir < 0 ? [segs[otherIdx], segs[idx]] : [segs[idx], segs[otherIdx]];
          mergePair = { prevId: prevSeg.id, nextId: nextSeg.id };
          renderPanel();
        });
      });
      // Drag-to-merge from the ⠿ handle: same setPointerCapture pattern as
      // the timeline blocks above, but the handle itself never moves - it
      // just watches, via elementFromPoint(), which neighboring block the
      // pointer is currently over.
      host.querySelectorAll("[data-merge-hold]").forEach((hold) => {
        hold.addEventListener("pointerdown", (ev) => {
          ev.stopPropagation();
          mergeDragActive = true;
          hold.setPointerCapture(ev.pointerId);
        });
        hold.addEventListener("pointermove", (ev) => {
          if (!mergeDragActive) return;
          host.querySelectorAll(".ctp-blk-mtarget").forEach((b) => b.classList.remove("ctp-blk-mtarget"));
          const targetBlk = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.("[data-blk-seg]");
          if (!targetBlk) return;
          const g = buildDisplayGroups().find((gr) => gr.segments.some((s) => s.id === selectedSegId));
          if (!g) return;
          const segs = timelineSegments(g);
          const i = segs.findIndex((s) => s.id === selectedSegId);
          const j = segs.findIndex((s) => s.id === targetBlk.dataset.blkSeg);
          if (j >= 0 && Math.abs(i - j) === 1) targetBlk.classList.add("ctp-blk-mtarget");
        });
        const endHold = (ev) => {
          if (!mergeDragActive) return;
          mergeDragActive = false;
          host.querySelectorAll(".ctp-blk-mtarget").forEach((b) => b.classList.remove("ctp-blk-mtarget"));
          const targetBlk = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.("[data-blk-seg]");
          if (!targetBlk) return;
          const g = buildDisplayGroups().find((gr) => gr.segments.some((s) => s.id === selectedSegId));
          if (!g) return;
          const segs = timelineSegments(g);
          const i = segs.findIndex((s) => s.id === selectedSegId);
          const j = segs.findIndex((s) => s.id === targetBlk.dataset.blkSeg);
          if (j < 0 || Math.abs(i - j) !== 1) return;
          const [prevSeg, nextSeg] = i < j ? [segs[i], segs[j]] : [segs[j], segs[i]];
          mergePair = { prevId: prevSeg.id, nextId: nextSeg.id };
          renderPanel();
        };
        hold.addEventListener("pointerup", endHold);
        hold.addEventListener("pointercancel", endHold);
      });

      host.querySelectorAll("[data-carve-cat]").forEach((node) => {
        node.addEventListener("click", (ev) => { ev.stopPropagation(); finishCarve(node.dataset.carveCat, null); });
      });
      host.querySelectorAll("[data-carve-owner]").forEach((node) => {
        node.addEventListener("click", (ev) => { ev.stopPropagation(); finishCarve("player", node.dataset.carveOwner); });
      });
      host.querySelectorAll("[data-carve-cancel]").forEach((node) => {
        node.addEventListener("click", (ev) => { ev.stopPropagation(); pendingCarve = null; renderPanel(); });
      });
      host.querySelectorAll("[data-merge-confirm]").forEach((node) => {
        node.addEventListener("click", (ev) => { ev.stopPropagation(); finishMerge(node.dataset.mergeConfirm); });
      });
      host.querySelectorAll("[data-merge-cancel]").forEach((node) => {
        node.addEventListener("click", (ev) => { ev.stopPropagation(); mergePair = null; renderPanel(); });
      });
    }

    // "Recent combats" and "Campaign trend" both need a second step (how
    // many sessions to include) before they can post, unlike every other
    // report which posts straight from the main list - postMenuPicking
    // names which one's window picker the post-menu is currently showing
    // instead of the report list (null when it's showing the normal list).
    // Only fixed window sizes STRICTLY LESS than what's actually reachable
    // are offered, with "all" always covering the rest - e.g. 8 archived +
    // tonight = 9 reachable -> offer {2, 5, all}, never "10" (unreachable)
    // or a redundant "9" AND "all" both meaning the same thing.
    function reachableCompareWindows(total, candidates) {
      return { total, windows: candidates.filter((n) => n < total) };
    }

    // Renders one of the two window pickers into the post-menu section -
    // `total`/`candidates` set the reachable options (see
    // reachableCompareWindows()), `hint` is the small caption underneath,
    // and `onPick(n)` builds+posts the chosen report. Shared by "Recent
    // combats" (archiveManifest-bounded) and "Campaign trend" (campaignLog-
    // bounded, reaching much further back) - same picker UI either way, just
    // pointed at different data and window sizes.
    function renderWindowPicker(el, { total, candidates, hint, onPick }) {
      const { windows } = reachableCompareWindows(total, candidates);
      const options = [...windows, total]; // "all" always included, as the literal reachable total
      el.innerHTML = `
        <div style="border:1px solid ${THEME.border}; border-radius:6px; overflow:hidden;">
          ${options.map((n) => `
            <div data-window="${n}" data-hover style="cursor:pointer; padding:6px 8px; font-size:11px; text-align:center;">
              ${n === total ? `All (${total})` : `Last ${n}`}
            </div>`).join("")}
        </div>
        <div style="font-size:10px; opacity:0.45; margin:4px 2px 0;">${hint}</div>`;
      el.querySelectorAll("[data-window]").forEach((node) => {
        node.addEventListener("click", async () => {
          const n = Number(node.dataset.window);
          postMenuOpen = false;
          postMenuPicking = null;
          renderPanel();
          await onPick(n);
          toast("Posted to chat — only you can see it.");
        });
      });
    }

    function renderPostMenu() {
      const el = panel.querySelector("#ctp-post-menu");
      el.style.display = postMenuOpen ? "block" : "none";
      if (!postMenuOpen) {
        postMenuPicking = null; // stale sub-view never lingers into the next time the menu opens
        return;
      }
      const canCompareRecent = archiveManifest.length > 0;
      const canCompareCampaign = campaignLog.length > 0;
      if (postMenuPicking === "recent") {
        renderWindowPicker(el, {
          total: archiveManifest.length + 1,
          candidates: [2, 5, 10],
          hint: "Tonight plus your most recently archived sessions.",
          onPick: (n) => postToChat(buildRecentComparisonContent(n), "recent"),
        });
        return;
      }
      if (postMenuPicking === "campaign") {
        renderWindowPicker(el, {
          total: campaignLog.length + 1,
          candidates: [10, 25, 50],
          hint: "Tonight plus your logged campaign history.",
          onPick: (n) => postToChat(buildCampaignTrendContent(n), "campaign"),
        });
        return;
      }
      const options = [
        { key: "bars", label: "📊 Bar chart — time per person" },
        { key: "players", label: "🧑 Player list — turn, gap, wait" },
        { key: "rounds", label: "📈 Round pacing — time per round" },
        { key: "facts", label: "🎉 Fun facts — extremes for the session" },
        { key: "gmoverhead", label: "🎲 GM overhead — monsters, setup, manual" },
        { key: "pauses", label: "⏸️ Pauses — total, count, longest" },
        { key: "recent", label: "🔀 Recent combats — compare sessions", disabled: !canCompareRecent, hint: canCompareRecent ? null : "needs an archived session" },
        { key: "campaign", label: "🏕️ Campaign trend — vs. campaign average", disabled: !canCompareCampaign, hint: canCompareCampaign ? null : "needs a logged session" },
      ];
      el.innerHTML = `
        <div style="border:1px solid ${THEME.border}; border-radius:6px; overflow:hidden;">
          ${options.map((o) => `
            <div data-post="${o.key}" ${o.disabled ? "" : "data-hover"} style="padding:6px 8px; font-size:11px;
                 display:flex; justify-content:space-between; gap:8px; align-items:baseline;
                 ${o.disabled ? "opacity:0.35; cursor:default;" : "cursor:pointer;"}">
              <span>${o.label}</span>
              ${o.hint ? `<span style="opacity:0.7; font-size:10px;">${o.hint}</span>` : ""}
            </div>`).join("")}
        </div>
        <div style="font-size:10px; opacity:0.45; margin:4px 2px 0;">Whispered to you. Right-click the message → “Reveal to Everyone” to share.</div>`;
      el.querySelectorAll("[data-post]").forEach((node) => {
        node.addEventListener("click", async () => {
          const kind = node.dataset.post;
          if (kind === "recent" || kind === "campaign") {
            if ((kind === "recent" && !canCompareRecent) || (kind === "campaign" && !canCompareCampaign)) return;
            postMenuPicking = kind;
            renderPanel();
            return;
          }
          postMenuOpen = false;
          renderPanel();
          const builders = {
            bars: buildBarsContent, players: buildPlayerListContent, rounds: buildRoundPacingContent,
            facts: buildFunFactsContent, gmoverhead: buildGmOverheadContent, pauses: buildPauseSummaryContent,
          };
          await postToChat(builders[kind](), kind);
          toast("Posted to chat — only you can see it.");
        });
      });
    }

    function renderPanel() {
      syncCombatantNames();
      persist();
      if (!panelVisible || !document.body.contains(panel)) return;
      renderMenu();
      renderSettings();
      renderTabs();
      renderArchiveList();
      renderLive();
      renderSummary();
      renderFilters();
      renderSegments();
      renderPostMenu();
    }

    setInterval(renderPanel, 1000);
    window.addEventListener("resize", reclampForViewport);

    // The ⋯ overflow menu and "Post report" dropdown otherwise only close via
    // their own button or picking an entry - a click anywhere else left them
    // open.
    document.addEventListener("pointerdown", (ev) => {
      if (!panel || !document.body.contains(panel)) return;
      if (!menuOpen && !postMenuOpen && !archivePickerOpen && !settingsPickerOpen) return;
      if (ev.target.closest("#ctp-menu, #ctp-menu-btn, #ctp-post-menu, #ctp-post, #ctp-archive-list, #ctp-archive-toggle, #ctp-settings")) return;
      menuOpen = false;
      postMenuOpen = false;
      archivePickerOpen = false;
      settingsPickerOpen = false;
      renderPanel();
    });
  }

  // No effect in Tampermonkey/the browser - `module` doesn't exist there, so
  // this whole block is skipped. Lets `node --test` `require()` this exact
  // file (see test/pure.test.js) without a build step or a second copy of
  // any of these functions to drift out of sync with what actually ships.
  if (typeof module !== "undefined") {
    module.exports = {
      formatDuration, formatClock, formatArchiveLabel, escapeHtml,
      parseHexRgb, darkenHex, relLuminance, labelColorOn, hashToHex, hslToHex, pct,
      PC_ACTOR_TYPE, isPcActorType, hasCombatContext, resolvedOwner, isPlayerControlled,
      isRealTurn, isTurnStart, opensDisplayGroup, segMs, defaultCategory,
      MIN_SEGMENT_MS, canRetroSplit, isQuickTurnCorrection, isSoftTurnCorrection,
      MAX_BAR_ENTITIES, orderAndShade, capEntities, mergeAlienEntities,
      gaussianRandom, randomGaussianDurationMs,
      lastLiveOwnerByCombatant, effectiveOwner, npcAggregate, categoryTotals,
      disambiguatorsByCombatant, disambiguatedName,
      buildTurnSlots, slotHasOwnPlayerTime, ownTurnSlotsByOwner, betweenTurnStats, turnWindowStats,
      absoluteWaitStats, sessionTotalMs, countsForGM, gmTotalStats, gmRoundStats, roundPacingStats,
      funFactsStats, gmOverheadStats, bucketTimeByOwner, sessionCompareStats, pauseSummaryStats,
      campaignLogEntry,
    };
  }
})();
