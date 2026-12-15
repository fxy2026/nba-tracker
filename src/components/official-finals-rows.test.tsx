import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { OfficialFinalsDayView, OfficialFinalsGameView } from "@/lib/official-finals-view";
import type { NbaPublicFinal } from "@/lib/nba-public-finals";
import type { NbaPublicBoxPlayer } from "@/lib/nba-public-box";
import { officialBox, officialDay } from "./OfficialFinalsRows";

const zone = "Asia/Singapore", date = "2026-12-14";
const game: NbaPublicFinal = {
  nbaGameId: "0022699988", season: "2026-27", phase: "regular", gameDate: date, gameDateTimeUTC: "2026-12-15T01:30:00Z",
  away: { teamId: 1610612752, tricode: "NYK", score: 100, periodPoints: [20, 25, 30, 25] },
  home: { teamId: 1610612745, tricode: "HOU", score: 90, periodPoints: [20, 25, 25, 20] },
};
function day(): OfficialFinalsDayView {
  return {
    kind: "day", status: "ready", date, complete: false, finals: [structuredClone(game)],
    source: { publisher: "NBA", observedAt: "2026-12-15T04:30:00Z", url: "https://www.nba.com/games?date=" + date },
  };
}
function players(offset: number, points: number): NbaPublicBoxPlayer[] {
  return Array.from({ length: 5 }, (_, i) => ({
    personId: offset + i, firstName: "Example", familyName: "Player" + (offset + i), secondsPlayed: 2880,
    statistics: { points, reboundsTotal: 5, assists: 2, turnovers: 0, steals: 1, blocks: 0, foulsPersonal: 1,
      fieldGoalsMade: points / 2, fieldGoalsAttempted: 15, threePointersMade: 0, threePointersAttempted: 1,
      freeThrowsMade: 0, freeThrowsAttempted: 0, plusMinusPoints: offset === 1 ? 10 : -10 },
  }));
}
function fixture() {
  const copy = structuredClone(game);
  return {
    status: "ready", kind: "game", date, complete: false, source: day().source, game: structuredClone(game),
    box: { status: "ready", source: { publisher: "NBA", observedAt: "2026-12-15T04:35:00Z",
      url: "https://www.nba.com/game/nyk-vs-hou-0022699988/box-score" },
      game: { ...copy, gameDateTimeUTC: "2026-12-15T01:30:00.000Z",
        home: { ...copy.home, players: players(11, 18) }, away: { ...copy.away, players: players(1, 20) } } },
  } satisfies OfficialFinalsGameView;
}

it.each([true, false])("shows local dates, explicitly partial coverage and only a verified NBA day source (zh=%s)", zh => {
  const html = renderToStaticMarkup(officialDay(day(), date, zone, zh));
  expect(html).toContain("09:30");
  expect(html).toContain(zone);
  expect(html).toContain(zh ? "可能不全" : "May be incomplete");
  expect(html).toContain(day().source.url);
  expect(html).toContain("NYK @ HOU");
  expect(html).not.toContain("Player1");
  expect(html).not.toContain("/box-score");
  expect(renderToStaticMarkup(officialDay(day(), date, "America/New_York", zh))).toContain("20:30");
});

it.each([
  ["missing", null],
  ["no confirmed games", { ...day(), finals: [] }],
  ["ambiguity", { ...day(), finals: [game, game] }],
  ["wrong day", { ...day(), date: "2026-12-15" }],
  ["not an NBA day page", { ...day(), source: { ...day().source, url: "https://example.invalid" } }],
  ["mismatched time", { ...day(), finals: [{ ...game, gameDateTimeUTC: "2026-12-14T00:00:00Z" }] }],
  ["wrong season", { ...day(), finals: [{ ...game, season: "2025-26" }] }],
  ["unverified period points", { ...day(), finals: [{ ...game, away: { ...game.away, score: 101 } }] }],
  ["inconsistent team", { ...day(), finals: [{ ...game, away: { ...game.away, teamId: game.home.teamId } }] }],
  ["claims completion", { ...day(), complete: true }],
])("never equates an unconfirmed day with no games: %s", (_name, input) => {
  expect(officialDay(input, date, zone, true)).toBeNull();
});

it.each([true, false])("renders two labelled player tables only after the box matches the snapshot (zh=%s)", zh => {
  const body = fixture(), html = renderToStaticMarkup(officialBox(body, game, zone, zh));
  expect(html.match(/<table/g)).toHaveLength(2);
  expect(html.match(/scope="row"/g)).toHaveLength(10);
  expect(html).toContain("48:00");
  expect(html).toContain(zh ? "上场时间" : "recorded minutes");
  expect(html).toContain(body.box.source.url);
  expect(html).not.toContain("/player/");
  expect(html.indexOf("Player1")).toBeLessThan(html.indexOf("Player11"));
});

const conflicts: [string, (body: ReturnType<typeof fixture>) => void][] = [
  ["other official game", b => { b.game.nbaGameId = "0022699989"; }],
  ["box from another ID", b => { b.box.game.nbaGameId = "0022699989"; }],
  ["different tip", b => { b.game.gameDateTimeUTC = "2026-12-15T01:31:00Z"; }],
  ["reversed teams", b => { [b.box.game.away, b.box.game.home] = [b.box.game.home, b.box.game.away]; }],
  ["same score, different quarters", b => { b.box.game.home.periodPoints = [21,24,25,20]; }],
  ["changed score", b => { b.game.home.score++; }],
  ["duplicate player", b => { b.box.game.home.players[0] = { ...b.box.game.home.players[0], personId: 1 }; }],
  ["changed minutes", b => { b.box.game.away.players[0] = { ...b.box.game.away.players[0], secondsPlayed: 2879 }; }],
  ["changed total", b => { b.box.game.home.players[0] = { ...b.box.game.home.players[0], statistics: { ...b.box.game.home.players[0].statistics, points: 21 } }; }],
  ["unrelated source", b => { b.box.source.url = "https://example.invalid/"; }],
  ["premature observation", b => { b.box.source.observedAt = "2026-12-15T01:31:00Z"; }],
];
it.each(conflicts)("withholds a contradictory box, not the original verified final: %s", (_name, edit) => {
  const input = fixture();
  edit(input);
  expect(officialBox(input, game, zone, false)).toBeNull();
  expect(renderToStaticMarkup(officialDay(day(), date, zone, false))).toContain("NYK @ HOU");
});
it("does not invent any players when a box is unavailable", () => {
  expect(officialBox({ ...fixture(), box: { status: "unavailable" } }, game, zone, true)).toBeNull();
});

it.each([true, false])("offers to reload the day only for a verified revision to the same game (zh=%s)", zh => {
  const body = fixture();
  body.game.away.score++;
  body.game.away.periodPoints[3]++;
  const revised = { ...body, box: { status: "unavailable" } };
  const html = renderToStaticMarkup(officialBox(revised, game, zone, zh, () => {}));
  expect(html).toContain(zh ? "重新载入当日终场" : "Reload final scores for this day");
  expect(html).not.toContain("<table");
  expect(html).not.toContain("101");
  const wrong = { ...revised, game: { ...body.game, nbaGameId: "0022699989" } };
  expect(officialBox(wrong, game, zone, zh, () => {})).toBeNull();
  expect(officialBox({ ...revised, game }, game, zone, zh, () => {})).toBeNull();
});
