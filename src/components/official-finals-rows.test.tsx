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

type TeamSide = "home" | "away";

function regulationPlayers(side: TeamSide, extraSecond: boolean) {
  const offset = side === "home" ? 11 : 1;
  const scores = side === "home" ? [15, 15, 15, 15, 15, 15] : [18, 18, 16, 16, 16, 16];
  const differential = side === "home" ? -1 : 1;
  return scores.map((points, i) => ({
    personId: offset + i,
    firstName: "Synthetic",
    familyName: "Player" + (offset + i),
    secondsPlayed: 2400 + (extraSecond && i === 0 ? 1 : 0),
    statistics: {
      points, reboundsTotal: 5, assists: 2, turnovers: 0, steals: 1, blocks: 0, foulsPersonal: 1,
      fieldGoalsMade: Math.floor(points / 2), fieldGoalsAttempted: 15,
      threePointersMade: 0, threePointersAttempted: 1, freeThrowsMade: points % 2,
      freeThrowsAttempted: points % 2, plusMinusPoints: differential * (i < 2 ? 9 : 8),
    },
  } satisfies NbaPublicBoxPlayer));
}

function reportedMinutes(side: TeamSide) {
  const body = fixture();
  return {
    ...body,
    box: {
      ...body.box,
      game: {
        ...body.box.game,
        home: { ...body.box.game.home, players: regulationPlayers("home", side === "home") },
        away: { ...body.box.game.away, players: regulationPlayers("away", side === "away") },
        minutesDiscrepancy: {
          kind: "player-total-over-team-by-one-second",
          teamSide: side, teamId: body.box.game[side].teamId, teamSecondsPublished: 14400, playerSecondsTotal: 14401,
        },
      },
    },
  };
}

it.each([
  ["away", true], ["home", true], ["away", false], ["home", false],
] as const)("shows both original tables with a factual %s discrepancy note (zh=%s)", (side, zh) => {
  const input = reportedMinutes(side);
  const html = renderToStaticMarkup(officialBox(input, game, zone, zh));
  expect(html.match(/<table/g)).toHaveLength(2);
  expect(html.match(/scope="row"/g)).toHaveLength(12);
  expect(html.match(/<td>40:01<\/td>/g)).toHaveLength(1);
  expect(html.match(/<td>40:00<\/td>/g)).toHaveLength(11);
  const team = side === "away" ? "NYK" : "HOU";
  expect(html).toContain(zh ? `${team} 球员上场时间合计 240:01` : `${team} player minutes total 240:01`);
  expect(html).toContain(zh ? "NBA 官网公布的队总时间为 240:00" : "NBA.com published team total is 240:00");
  expect(html).toContain(zh ? "按原值显示" : "shown as published");
  expect(html).not.toMatch(/rounding|rounded|舍入|四舍五入/i);
  expect(html).toContain(input.box.source.url);
});

it("does not add a discrepancy note to a normal table", () => {
  const html = renderToStaticMarkup(officialBox(fixture(), game, zone, false));
  expect(html.match(/<table/g)).toHaveLength(2);
  expect(html).not.toMatch(/240:0[01]|published team total/);
});

it("keeps the verified final but rejects an unmarked one-second difference", () => {
  const body = reportedMinutes("away");
  const { minutesDiscrepancy: _unreported, ...unmarked } = body.box.game;
  expect(_unreported.teamSide).toBe("away");
  expect(officialBox({ ...body, box: { ...body.box, game: unmarked } }, game, zone, false)).toBeNull();
  expect(renderToStaticMarkup(officialDay(day(), date, zone, false))).toContain("NYK @ HOU");
});

type Reported = ReturnType<typeof reportedMinutes>;
const discrepancies: [string, (body: Reported) => unknown][] = [
  ["wrong stated side", b => ({ ...b.box.game, minutesDiscrepancy: { ...b.box.game.minutesDiscrepancy, teamSide: "home" } })],
  ["wrong stated team ID", b => ({ ...b.box.game, minutesDiscrepancy: { ...b.box.game.minutesDiscrepancy, teamId: b.box.game.home.teamId } })],
  ["wrong kind", b => ({ ...b.box.game, minutesDiscrepancy: { ...b.box.game.minutesDiscrepancy, kind: "other" } })],
  ["wrong reported player total", b => ({ ...b.box.game, minutesDiscrepancy: { ...b.box.game.minutesDiscrepancy, playerSecondsTotal: 14402 } })],
  ["wrong reported team total", b => ({ ...b.box.game, minutesDiscrepancy: { ...b.box.game.minutesDiscrepancy, teamSecondsPublished: 14399 } })],
  ["null mark", b => ({ ...b.box.game, minutesDiscrepancy: null })],
  ["other side also one second over", b => ({ ...b.box.game, home: { ...b.box.game.home, players: regulationPlayers("home", true) } })],
  ["no difference", b => ({ ...b.box.game, away: { ...b.box.game.away, players: regulationPlayers("away", false) } })],
  ["wrong team score", b => ({ ...b.box.game, away: { ...b.box.game.away, score: 101 } })],
  ["duplicate identity", b => {
    b.box.game.away.players[0] = { ...b.box.game.away.players[0], personId: b.box.game.home.players[0].personId };
    return b.box.game;
  }],
  ["blank player name", b => {
    b.box.game.away.players[0] = { ...b.box.game.away.players[0], firstName: " " };
    return b.box.game;
  }],
  ["invalid rebounds", b => {
    const row = b.box.game.away.players[0];
    b.box.game.away.players[0] = { ...row, statistics: { ...row.statistics, reboundsTotal: -1 } };
    return b.box.game;
  }],
  ["inconsistent shooting math", b => {
    const row = b.box.game.away.players[0];
    b.box.game.away.players[0] = { ...row, statistics: { ...row.statistics, fieldGoalsMade: 0 } };
    return b.box.game;
  }],
  ["inconsistent plus-minus", b => {
    const row = b.box.game.away.players[0];
    b.box.game.away.players[0] = { ...row, statistics: { ...row.statistics, plusMinusPoints: 0 } };
    return b.box.game;
  }],
];
it.each(discrepancies)("rejects a contradictory marked table without hiding the final: %s", (_name, edit) => {
  const body = reportedMinutes("away");
  expect(officialBox({ ...body, box: { ...body.box, game: edit(body) } }, game, zone, false)).toBeNull();
  expect(renderToStaticMarkup(officialDay(day(), date, zone, false))).toContain("NYK @ HOU");
});

it.each(["home", "away"] as const)("keeps the original five-player minimum for the other side (%s affected)", side => {
  const body = reportedMinutes(side), other = side === "home" ? "away" : "home";
  body.box.game[other].players = players(other === "home" ? 11 : 1, other === "home" ? 18 : 20);
  const html = renderToStaticMarkup(officialBox(body, game, zone, false));
  expect(html.match(/scope="row"/g)).toHaveLength(11);
  expect(html).toContain("NBA.com published team total is 240:00");
});

it("keeps exact overtime unmarked and does not apply the regulation-only mark to overtime", () => {
  const home = { ...game.home, periodPoints: [20, 25, 20, 25, 0] };
  const away = { ...game.away, periodPoints: [20, 25, 20, 25, 10] };
  const final = { ...game, home, away };
  const body = fixture();
  const overtimeBox = {
    ...body.box.game,
    home: { ...home, players: players(11, 18).map(p => ({ ...p, secondsPlayed: 3180 })) },
    away: { ...away, players: players(1, 20).map(p => ({ ...p, secondsPlayed: 3180 })) },
  };
  const view = { ...body, game: final, box: { ...body.box, game: overtimeBox } };
  const html = renderToStaticMarkup(officialBox(view, final, zone, false));
  expect(html.match(/<td>53:00<\/td>/g)).toHaveLength(10);
  expect(html).not.toContain("published team total");
  const overtimeMarked = { ...overtimeBox, minutesDiscrepancy: reportedMinutes("away").box.game.minutesDiscrepancy };
  expect(officialBox({ ...view, box: { ...view.box, game: overtimeMarked } }, final, zone, false)).toBeNull();
});
