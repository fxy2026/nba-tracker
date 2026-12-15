import { describe, expect, it } from "vitest";
import type { EspnScoreGame, EspnScoreboardView } from "./espn-scoreboard";
import type { NbaPublicFinal } from "./nba-public-finals";
import { matchOfficialFinalForCard } from "./official-finals-card-match";

const date = "2026-12-14";
// One verified matchup (2026-12-14 ET) with its official period totals; no external link needed.
const game: EspnScoreGame = {
  source: "espn", eventId: "401910110", key: "espn:401910110", tipoffUTC: "2026-12-15T01:00:00.000Z",
  seasonYear: 2027, seasonType: 2, status: "final", statusText: "Final", sourceUrl: null,
  away: { id: "9", tricode: "GSW", abbreviation: "GS", name: "Golden State Warriors", score: 129 },
  home: { id: "29", tricode: "MEM", abbreviation: "MEM", name: "Memphis Grizzlies", score: 135 },
};
const final: NbaPublicFinal = {
  nbaGameId: "0022600361", season: "2026-27", phase: "regular", gameDate: date, gameDateTimeUTC: "2026-12-15T01:00:00Z",
  away: { teamId: 1610612744, tricode: "GSW", score: 129, periodPoints: [34, 29, 35, 31] },
  home: { teamId: 1610612763, tricode: "MEM", score: 135, periodPoints: [43, 24, 34, 34] },
};
function view(games = [game]): EspnScoreboardView {
  return { source: "espn", state: "ready", date: "2026-12-15", timeZone: "Asia/Singapore", retrievedAtUTC: "2026-12-15T10:49:22.199Z", games };
}
const pick = (card: EspnScoreGame, finals = [final]) => matchOfficialFinalForCard(view([card]), card, date, finals);

describe("match a selected ESPN final to the official day already read", () => {
  it("uses assigned NBA IDs and accepts equivalent offsets; does not pair a different game played at that same time", () => {
    const sameTimeDifferentOpponent: NbaPublicFinal = {
      ...final, nbaGameId: "0022600999", away: { ...final.away, tricode: "CHI", teamId: 1610612741 },
    };
    expect(pick(game, [sameTimeDifferentOpponent, final])).toBe(final.nbaGameId);
    expect(pick(game, [{ ...final, gameDateTimeUTC: "2026-12-14T20:00:00-05:00" }])).toBe(final.nbaGameId);
    expect(pick(game, [sameTimeDifferentOpponent])).toBeNull();
  });

  it("distinguishes two occurrences of the same teams on one date by exact absolute instant", () => {
    const nextTime = "2026-12-15T04:00:00Z";
    const other = { ...game, eventId: "9999", key: "espn:9999", tipoffUTC: nextTime };
    const otherFinal = { ...final, nbaGameId: "0022600999", gameDateTimeUTC: nextTime };
    expect(matchOfficialFinalForCard(view([game, other]), game, date, [otherFinal, final])).toBe(final.nbaGameId);
    expect(matchOfficialFinalForCard(view([game, other]), other, date, [final, otherFinal])).toBe(otherFinal.nbaGameId);
  });

  it.each([
    ["scheduled", { status: "scheduled" }],
    ["live", { status: "live" }],
    ["postponed", { status: "postponed" }],
    ["canceled", { status: "canceled" }],
    ["postseason", { seasonType: 3 }],
    ["wrong season", { seasonYear: 2026 }],
    ["rescheduled by a minute", { tipoffUTC: "2026-12-15T01:01:00Z" }],
    ["floating time", { tipoffUTC: "2026-12-15T01:00:00" }],
    ["same names, wrong team ID", { home: { ...game.home, id: "20" } }],
    ["team code disagrees with the mapped ID", { home: { ...game.home, tricode: "PHI" } }],
    ["same teams, switched roles", { away: game.home, home: game.away }],
    ["same identity, different final total", { away: { ...game.away, score: 128 } }],
  ] satisfies [string, Partial<EspnScoreGame>][])("rejects %s", (_label, patch) => {
    expect(pick({ ...game, ...patch })).toBeNull();
  });

  it("withholds ambiguous duplicate pairs, even if an alternate copy has a different score or says LIVE", () => {
    const duplicate: EspnScoreGame = { ...game, eventId: "9999", key: "espn:9999", status: "live" };
    expect(matchOfficialFinalForCard(view([game, duplicate]), game, date, [final])).toBeNull();
    expect(pick(game, [final, { ...final, nbaGameId:"0022600999", home: { ...final.home, score: 140 } }])).toBeNull();
    expect(pick(game, [final, { ...final, gameDateTimeUTC: "2026-12-15T02:00:00Z" }])).toBeNull();
  });

  it("cannot reuse a card object from an older view or navigate without a ready result", () => {
    expect(matchOfficialFinalForCard(view([{ ...game }]), game, date, [final])).toBeNull();
    expect(matchOfficialFinalForCard({ ...view(), state: "unavailable" }, game, date, [final])).toBeNull();
    expect(pick(game, [])).toBeNull();
  });

  it("limits matching to the card's verified local day and its actual ET day", () => {
    const otherLocal = { ...view(), date };
    const otherEt = "2026-12-15";
    const otherTime = "2026-12-15T14:00:00Z";
    const next = { ...game, eventId: "9999", key: "espn:9999", tipoffUTC: otherTime };
    const nextFinal = { ...final, nbaGameId: "0022600999", gameDate: otherEt, gameDateTimeUTC: otherTime };
    const spanning = { ...view([game, next]), retrievedAtUTC: "2026-12-15T15:59:00Z" };
    expect(matchOfficialFinalForCard(otherLocal, game, date, [final])).toBeNull();
    expect(matchOfficialFinalForCard(spanning, game, otherEt, [nextFinal])).toBeNull();
    expect(matchOfficialFinalForCard(spanning, next, date, [final])).toBeNull();
    expect(matchOfficialFinalForCard(spanning, next, otherEt, [nextFinal])).toBe(nextFinal.nbaGameId);
    expect(pick(game, [{ ...final, gameDate: otherEt }])).toBeNull();
  });

  it("uses the ESPN receipt's ET window, rejects future tips, and includes the exact 14th preceding date", () => {
    expect(matchOfficialFinalForCard({ ...view(), retrievedAtUTC: "2026-12-15T00:59:59Z" }, game, date, [final])).toBeNull();
    expect(matchOfficialFinalForCard({ ...view(), retrievedAtUTC: "2026-12-29T04:59:59Z" }, game, date, [final])).toBe(final.nbaGameId);
    expect(matchOfficialFinalForCard({ ...view(), retrievedAtUTC: "2026-12-29T05:00:00Z" }, game, date, [final])).toBeNull();
    expect(matchOfficialFinalForCard({ ...view(), timeZone: "Not/AZone" }, game, date, [final])).toBeNull();
  });
});
