import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseNbaPublicBox } from "./nba-public-box";
import { validateNbaPublicBoxMinutesDiscrepancy } from "./nba-public-box-minutes";
import { MAX_HTML_BYTES } from "./nba-public-page";

const tag = (body: string) => '<script id="__NEXT_DATA__" type="application/json">' + body + "</script>";
const wrap = (game: unknown) => JSON.stringify({
  props: { pageProps: { game, unrelated: { label: "NOT_FOR_THE_BOX" } } },
}).replaceAll("<", "\\u003c");
const html = (game: unknown) => "<!doctype html><html><body>" + tag(wrap(game)) + "</body></html>";

function sample(overtime = false) {
  const homePeriods = overtime ? [22, 23, 24, 22, 9] : [24, 25, 29, 22];
  const awayPeriods = overtime ? [20, 21, 22, 28, 4] : [22, 24, 27, 22];
  function team(home: boolean) {
    const periods = home ? homePeriods : awayPeriods;
    return {
      teamId: home ? 1610612765 : 1610612763, teamTricode: home ? "DET" : "MEM",
      score: home ? 100 : 95,
      periods: periods.map((score, i) => ({ period: i + 1, periodType: i < 4 ? "REGULAR" : "OVERTIME", score })),
      players: Array.from({ length: 5 }, (_, i) => ({
        personId: (home ? 990000 : 980000) + i,
        firstName: "Test", familyName: "Jokić " + i, profileImage: "NOT_FOR_THE_BOX",
        notPlayingReason: "NOT_FOR_THE_BOX",
        statistics: {
          minutes: overtime ? "53:00" : "48:00", points: home ? 20 : 19, reboundsTotal: 8, assists: 2,
          steals: 2, blocks: 1, turnovers: 2, foulsPersonal: 3, plusMinusPoints: home ? 5 : -5,
          fieldGoalsMade: 7, fieldGoalsAttempted: 12, threePointersMade: home ? 2 : 1, threePointersAttempted: 4,
          freeThrowsMade: 4, freeThrowsAttempted: 4,
        },
      })),
    };
  }
  const homeTeam = team(true), awayTeam = team(false);
  const game = {
    gameId: "0022600420", gameCode: "20261214/MEMDET", gameStatus: 3, gameStatusText: overtime ? "Final/OT" : "Final",
    gameEt: "2026-12-14T20:30:00Z", gameTimeUTC: "2026-12-15T01:30:00Z", period: homePeriods.length,
    homeTeamId: homeTeam.teamId, awayTeamId: awayTeam.teamId, homeTeam, awayTeam,
  };
  const context = {
    sourceUrl: "https://www.nba.com/game/mem-vs-det-0022600420/box-score",
    observedAt: "2026-12-15T06:30:00+00:00",
    expected: {
      nbaGameId: game.gameId, season: "2026-27", phase: "regular" as const, gameDate: "2026-12-14",
      gameDateTimeUTC: "2026-12-15T01:30:00.000Z",
      home: { teamId: homeTeam.teamId, tricode: homeTeam.teamTricode, score: homeTeam.score, periodPoints: homePeriods },
      away: { teamId: awayTeam.teamId, tricode: awayTeam.teamTricode, score: awayTeam.score, periodPoints: awayPeriods },
    },
  };
  return { game, context };
}
type Fixture = ReturnType<typeof sample>;
function unplayed(player: Fixture["game"]["homeTeam"]["players"][number], personId: number, minutes = "") {
  const roster = structuredClone(player);
  roster.personId = personId;
  roster.firstName = "UNPLAYED_DO_NOT_KEEP";
  for (const key of Object.keys(roster.statistics)) Reflect.set(roster.statistics, key, key === "minutes" ? minutes : 0);
  return roster;
}

describe("NBA official public box score", () => {
  it("uses the exact verified teams, regular season and US Eastern day across UTC midnight", () => {
    const { game, context } = sample();
    game.homeTeam.players.push(unplayed(game.homeTeam.players[0], 990011));
    game.awayTeam.players.push(unplayed(game.awayTeam.players[0], 980011, "00:00"));
    const page = html(game);
    const result = parseNbaPublicBox(page, context);
    expect(result).toMatchObject({
      schemaVersion: 1, kind: "nba-public-box",
      source: { publisher: "NBA", url: context.sourceUrl, observedAt: "2026-12-15T06:30:00.000Z",
        htmlSha256: createHash("sha256").update(page, "utf8").digest("hex") },
      game: context.expected,
    });
    expect(result!.game.home.players.map(p => p.personId)).toEqual([990000, 990001, 990002, 990003, 990004]);
    expect(result!.game.away.players.map(p => p.personId)).toEqual([980000, 980001, 980002, 980003, 980004]);
    expect(result!.game.home.players[0]).toEqual({
      personId: 990000, firstName: "Test", familyName: "Jokić 0", secondsPlayed: 2880,
      statistics: { points: 20, reboundsTotal: 8, assists: 2, steals: 2, blocks: 1, turnovers: 2, foulsPersonal: 3, plusMinusPoints: 5,
        fieldGoalsMade: 7, fieldGoalsAttempted: 12, threePointersMade: 2, threePointersAttempted: 4, freeThrowsMade: 4, freeThrowsAttempted: 4 },
    });
    expect(JSON.stringify(result)).not.toMatch(/NOT_FOR_THE_BOX|UNPLAYED_DO_NOT_KEEP|notPlayingReason|profileImage|990011|980011/);
  });

  it("keeps a positive-time, zero-point appearance, and accepts both limits of regulation minutes", () => {
    const { game, context } = sample();
    const starter = game.homeTeam.players[0];
    starter.statistics.minutes = "47:30";
    const bench = unplayed(starter, 990011, "0:30");
    bench.firstName = "Played";
    game.homeTeam.players.push(bench);
    const result = parseNbaPublicBox(html(game), context);
    expect(result?.game.home.players.at(-1)).toMatchObject({ personId: 990011, secondsPlayed: 30, statistics: { points: 0 } });
  });

  it("validates overtime periods and exact team playing time separately from source acquisition time", () => {
    const { game, context } = sample(true);
    const result = parseNbaPublicBox(html(game), context);
    expect(result?.game.home.players.reduce((sum, p) => sum + p.secondsPlayed, 0)).toBe(265 * 60);
    context.observedAt = "2026-12-15T02:22:59Z";
    expect(parseNbaPublicBox(html(game), context)).toBeNull();
  });

  it("rejects overtime after a non-tied regulation even if both sources agree on those splits", () => {
    const { game, context } = sample(true);
    expect(parseNbaPublicBox(html(game),context)).not.toBeNull();
    game.homeTeam.periods[3].score++;
    game.homeTeam.periods[4].score--;
    context.expected.home.periodPoints[3]++;
    context.expected.home.periodPoints[4]--;
    expect(parseNbaPublicBox(html(game),context)).toBeNull();
  });

  it("checks daylight saving time and equivalent explicit UTC", () => {
    const { game, context } = sample();
    game.gameEt = "2026-10-21T20:30:00Z";
    game.gameTimeUTC = "2026-10-22T00:30:00+00:00";
    game.gameCode = "20261021/MEMDET";
    context.expected.gameDate = "2026-10-21";
    context.expected.gameDateTimeUTC = "2026-10-22T00:30:00Z";
    const result = parseNbaPublicBox(html(game), context);
    expect(result?.game).toMatchObject({ gameDate: "2026-10-21", gameDateTimeUTC: "2026-10-22T00:30:00.000Z" });
    game.gameEt = "2026-10-21T19:30:00Z";
    expect(parseNbaPublicBox(html(game), context)).toBeNull();
  });

  it.each([
    "http://www.nba.com/game/mem-vs-det-0022600420/box-score",
    "https://www.nba.com.evil.invalid/game/mem-vs-det-0022600420/box-score",
    "https://www.nba.com@evil.invalid/game/mem-vs-det-0022600420/box-score",
    "https://www.nba.com:443/game/mem-vs-det-0022600420/box-score",
    "https://www.nba.com/game/mem-vs-det-0022600420/box-score?next=1",
    "https://www.nba.com/game/det-vs-mem-0022600420/box-score",
    "https://www.nba.com/game/mem-vs-det-0022600421/box-score",
  ])("requires the exact public matchup URL rather than %s", sourceUrl => {
    const { game, context } = sample();
    expect(parseNbaPublicBox(html(game), { ...context, sourceUrl })).toBeNull();
  });

  it.each<[string, (fixture: Fixture) => void]>([
    ["another NBA ID", ({ game }) => { game.gameId = "0022600421"; }],
    ["wrong NBA season", ({ context }) => { context.expected.season = "2025-26"; }],
    ["wrong ET date", ({ context }) => { context.expected.gameDate = "2026-12-15"; }],
    ["wrong game code", ({ game }) => { game.gameCode = "20261215/MEMDET"; }],
    ["wrong ET wall time", ({ game }) => { game.gameEt = "2026-12-14T21:30:00Z"; }],
    ["invalid calendar instant", ({ game }) => { game.gameTimeUTC = "2026-11-31T01:30:00Z"; }],
    ["wrong UTC instant", ({ game }) => { game.gameTimeUTC = "2026-12-15T01:31:00Z"; }],
    ["swapped home and away metadata", ({ game }) => { game.homeTeamId = game.awayTeamId; }],
    ["imposter tricode", ({ game }) => { game.homeTeam.teamTricode = "NYK"; }],
    ["incorrect official team ID in expected evidence", ({ context }) => { context.expected.away.teamId = 1610612752; }],
    ["ongoing game", ({ game }) => { game.gameStatus = 2; }],
    ["wrong phase in status text", ({ game }) => { game.gameStatusText = "Q4 12:00"; }],
    ["wrong game period", ({ game }) => { game.period = 3; }],
    ["correct final but wrong period order", ({ game }) => {
      [game.homeTeam.periods[0].score, game.homeTeam.periods[1].score] = [game.homeTeam.periods[1].score, game.homeTeam.periods[0].score];
    }],
    ["invented period type", ({ game }) => { game.awayTeam.periods[0].periodType = "OVERTIME"; }],
    ["team total", ({ game }) => { game.homeTeam.score++; }],
    ["missing positive-minute row", ({ game }) => { game.homeTeam.players.pop(); }],
    ["time imbalance", ({ game }) => { game.homeTeam.players[0].statistics.minutes = "47:59"; }],
    ["invalid minutes", ({ game }) => { game.homeTeam.players[0].statistics.minutes = "47:60"; }],
    ["more than full match minutes", ({ game }) => { game.homeTeam.players[0].statistics.minutes = "48:01"; }],
    ["duplicate NBA player on a team", ({ game }) => { game.homeTeam.players[0].personId = game.homeTeam.players[1].personId; }],
    ["NBA player on both teams", ({ game }) => { game.homeTeam.players[0].personId = game.awayTeam.players[0].personId; }],
    ["duplicate even in unplayed rows", ({ game }) => { game.homeTeam.players.push(unplayed(game.homeTeam.players[0], game.homeTeam.players[0].personId)); }],
    ["invalid player ID", ({ game }) => { game.homeTeam.players[0].personId = 0; }],
    ["missing required statistic", ({ game }) => { Reflect.deleteProperty(game.homeTeam.players[0].statistics, "assists"); }],
    ["negative count", ({ game }) => { game.homeTeam.players[0].statistics.reboundsTotal = -1; }],
    ["made exceeds attempts", ({ game }) => { game.homeTeam.players[0].statistics.freeThrowsAttempted = 3; }],
    ["two-point makes exceed attempts", ({ game }) => { game.homeTeam.players[0].statistics.threePointersAttempted = 8; }],
    ["impossible scoring arithmetic with totals unchanged", ({ game }) => { game.homeTeam.players[0].statistics.threePointersMade = 3; }],
    ["valid player line but omitted team points", ({ game }) => {
      game.homeTeam.players[0].statistics.freeThrowsMade--;
      game.homeTeam.players[0].statistics.points--;
    }],
    ["nonzero inactive row", ({ game }) => { game.homeTeam.players.push({ ...game.homeTeam.players[0], personId: 999999, statistics: { ...game.homeTeam.players[0].statistics, minutes: "" } }); }],
    ["markup in player display name", ({ game }) => { game.homeTeam.players[0].firstName = "<img>"; }],
  ])("rejects %s without returning a partial player table", (_, corrupt) => {
    const fixture = sample();
    corrupt(fixture);
    expect(parseNbaPublicBox(html(fixture.game), fixture.context)).toBeNull();
  });

  it("requires one inert data script and ignores inert or executable surrounds without running code", () => {
    const { game, context } = sample();
    const valid = tag(wrap(game));
    const surrounds = '<!--' + valid + '--><template>' + valid + '</template><textarea>' + valid + '</textarea>'
      + '<script>throw new Error("Executable page code must not run")</script>';
    expect(parseNbaPublicBox(surrounds, context)).toBeNull();
    expect(parseNbaPublicBox(surrounds + valid, context)?.game.nbaGameId).toBe(game.gameId);
    expect(parseNbaPublicBox(valid + valid, context)).toBeNull();
    expect(parseNbaPublicBox(valid.replace("application/json", "text/javascript"), context)).toBeNull();
    expect(parseNbaPublicBox(valid.replace("<script", '<script src="https://example.invalid/"'), context)).toBeNull();
    expect(parseNbaPublicBox(tag("{oops}"), context)).toBeNull();
    expect(parseNbaPublicBox(tag(JSON.stringify({ game })), context)).toBeNull();
  });

  it("rejects overridden JSON keys, including equivalent Unicode-escaped keys", () => {
    const { game, context } = sample();
    const json = wrap(game);
    const gameKey = '"gameId":"' + game.gameId + '"';
    const duplicate = json.replace(gameKey, '"game\\u0049d":"0022600421",' + gameKey);
    expect(JSON.parse(duplicate).props.pageProps.game.gameId).toBe(game.gameId);
    expect(parseNbaPublicBox(tag(duplicate), context)).toBeNull();
  });

  it("rejects oversized HTML and an oversized embedded script independently", () => {
    const { game, context } = sample();
    expect(parseNbaPublicBox(" ".repeat(MAX_HTML_BYTES) + html(game), context)).toBeNull();
    expect(parseNbaPublicBox(tag(JSON.stringify({
      props: { pageProps: { game, padding: "x".repeat(1024 * 1024) } },
    })), context)).toBeNull();
  });
});

type Side = "home" | "away";
const teamKey = (side: Side) => side === "home" ? "homeTeam" : "awayTeam";
function oneSecondFixture(side: Side = "away", overtime = false) {
  const { game, context } = sample(overtime);
  const stats = () => ({ minutes: overtime ? "265:00" : "240:00" });
  const home = Object.assign(game.homeTeam, { statistics: stats() });
  const away = Object.assign(game.awayTeam, { statistics: stats() });
  const team = side === "home" ? home : away;
  team.players[0].statistics.minutes = overtime ? "52:00" : "47:00";
  const bench = unplayed(team.players[0], 999901, "1:01");
  bench.firstName = "Bench";
  team.players.push(bench);
  return { game: { ...game, homeTeam: home, awayTeam: away }, context, team, bench };
}
type ExceptionFixture = ReturnType<typeof oneSecondFixture>;

describe("an explicitly bounded one-second discrepancy in regulation playing time", () => {
  it.each(["away", "home"] as const)("retains exact individual values and marks only the %s side", side => {
    const { game, context, team } = oneSecondFixture(side);
    const result = parseNbaPublicBox(html(game), context);
    expect(result?.game.minutesDiscrepancy).toEqual({
      kind: "player-total-over-team-by-one-second", teamSide: side, teamId: team.teamId,
      teamSecondsPublished: 14_400, playerSecondsTotal: 14_401,
    });
    expect(result?.game[side].players).toHaveLength(6);
    expect(result?.game[side].players.map(p => p.secondsPlayed)).toEqual([2820, 2880, 2880, 2880, 2880, 61]);
    expect(result?.game[side === "away" ? "home" : "away"].players.map(p => p.secondsPlayed)).toEqual(Array(5).fill(2880));
  });

  it("keeps an ordinary regulation or overtime table unchanged without team-minute metadata", () => {
    for (const overtime of [false, true]) {
      const { game, context } = sample(overtime);
      // Existing full-overlap totals are not subject to the exception's
      // additional whole-team plus/minus proof or new metadata shape.
      game.awayTeam.players[0].statistics.plusMinusPoints--;
      const result = parseNbaPublicBox(html(game), context);
      expect(result?.game.away.players).toHaveLength(5);
      expect(result!.game).not.toHaveProperty("minutesDiscrepancy");
    }
  });

  it("does not extend the new exception to overtime", () => {
    const { game, context } = oneSecondFixture("away", true);
    expect(parseNbaPublicBox(html(game), context)).toBeNull();
  });

  it.each<[string, (fixture: ExceptionFixture) => void]>([
    ["no separately published team minutes", ({ team }) => { Reflect.deleteProperty(team, "statistics"); }],
    ["contrary published team minutes", ({ team }) => { team.statistics.minutes = "240:01"; }],
    ["an alternate team-total encoding", ({ team }) => { team.statistics.minutes = "PT240M"; }],
    ["no independently published opponent minutes", ({ game }) => { Reflect.deleteProperty(game.homeTeam, "statistics"); }],
    ["an opposing minute deficit", ({ game }) => { game.homeTeam.players[0].statistics.minutes = "47:59"; }],
    ["two discrepant teams", ({ game }) => {
      const extra = unplayed(game.homeTeam.players[0], 999902, "1:01"); extra.firstName = "Extra";
      game.homeTeam.players[0].statistics.minutes = "47:00"; game.homeTeam.players.push(extra);
    }],
    ["a one-second deficit", ({ bench }) => { bench.statistics.minutes = "0:59"; }],
    ["a two-second surplus", ({ bench }) => { bench.statistics.minutes = "1:02"; }],
    ["a malformed player time", ({ bench }) => { bench.statistics.minutes = "0:61"; }],
    ["a missing positive-minute row", ({ team }) => { team.players.pop(); }],
    ["a duplicate player across teams", ({ game, bench }) => { bench.personId = game.homeTeam.players[0].personId; }],
    ["a player's time beyond the game length", ({ team, bench }) => {
      team.players[0].statistics.minutes = "48:01"; bench.statistics.minutes = "0:00";
    }],
    ["a point total contradicting the recorded final", ({ bench }) => { bench.statistics.points++; bench.statistics.freeThrowsMade++; bench.statistics.freeThrowsAttempted++; }],
    ["bad shooting arithmetic despite the expected point total", ({ team }) => { team.players[0].statistics.threePointersMade++; }],
    ["a plus/minus discrepancy for the annotated team", ({ team }) => { team.players[0].statistics.plusMinusPoints--; }],
    ["a plus/minus discrepancy for the opposing team", ({ game }) => { game[teamKey("home")].players[0].statistics.plusMinusPoints++; }],
    ["a period score contradiction", ({ team }) => { team.periods[0].score--; team.periods[1].score++; }],
    ["a swapped court identity", ({ team }) => { team.teamId = 1610612752; team.teamTricode = "NYK"; }],
  ])("still rejects %s", (_, corrupt) => {
    const fixture = oneSecondFixture();
    corrupt(fixture);
    expect(parseNbaPublicBox(html(fixture.game), fixture.context)).toBeNull();
  });
});

describe("client-safe readback of the explicit exception", () => {
  function readback() {
    const { game, context } = oneSecondFixture();
    const parsed = parseNbaPublicBox(html(game), context)!.game;
    return { parsed, evidence: parsed.minutesDiscrepancy! };
  }

  it("recomputes the proof from both teams and returns only the defined evidence", () => {
    const { parsed, evidence } = readback();
    expect(validateNbaPublicBoxMinutesDiscrepancy(parsed, { ...evidence, privateOrUnexpected: "not exported" })).toEqual(evidence);
  });

  it("cannot use a marker from an ordinary game or a marker assigned to a different side", () => {
    const { parsed, evidence } = readback();
    expect(validateNbaPublicBoxMinutesDiscrepancy(parsed, undefined)).toBeNull();
    expect(validateNbaPublicBoxMinutesDiscrepancy(parsed, { ...evidence, playerSecondsTotal: 14_402 })).toBeNull();
    expect(validateNbaPublicBoxMinutesDiscrepancy(parsed, { ...evidence, teamSecondsPublished: "240:00" })).toBeNull();
    expect(validateNbaPublicBoxMinutesDiscrepancy(parsed, { ...evidence, teamId: parsed.home.teamId })).toBeNull();
    expect(validateNbaPublicBoxMinutesDiscrepancy(parsed, { ...evidence, teamSide: "home", teamId: parsed.home.teamId })).toBeNull();
    const normal = sample();
    expect(validateNbaPublicBoxMinutesDiscrepancy(parseNbaPublicBox(html(normal.game), normal.context)!.game, evidence)).toBeNull();
  });

  it("fails closed on a malformed positive appearance instead of displaying an unverified table", () => {
    const { parsed, evidence } = readback();
    const wrong = { ...parsed.home.players[0], statistics: { ...parsed.home.players[0].statistics, assists: -1 } };
    expect(validateNbaPublicBoxMinutesDiscrepancy({ ...parsed, home: { ...parsed.home, players: [wrong, ...parsed.home.players.slice(1)] } }, evidence)).toBeNull();
  });
});
