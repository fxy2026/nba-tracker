import { describe, expect, it } from "vitest";
import { parseNbaPublicFinals } from "./nba-public-finals";
import { TEAM_META } from "./teams";

const date = "2026-12-14";
const context = { date, sourceUrl: `https://www.nba.com/games?date=${date}`, observedAt: "2026-12-15T06:00:00.000Z" };
const scores = (points: number[]) => points.map((score, i) => ({ period: i+1, score }));
function game() {
  return {
    gameId: "0022699999", leagueId: "00", gameStatus: 3, gameStatusText: "Final",
    seasonYear: "2026-27", seasonType: "Regular Season", period: 4,
    gameTimeUtc: "2026-12-15T01:30:00Z", gameTimeEastern: "2026-12-14T20:30:00Z",
    awayTeam: { teamId: TEAM_META.NYK.teamId, teamTricode: "NYK", score: 113, periods: scores([27,24,33,29]) },
    homeTeam: { teamId: TEAM_META.HOU.teamId, teamTricode: "HOU", score: 107, periods: scores([25,26,30,26]) },
  };
}
const separate = () => ({
  ...game(), gameId: "0022699998", gameTimeUtc: "2026-12-15T00:00:00Z", gameTimeEastern: "2026-12-14T19:00:00Z",
  awayTeam: { ...game().awayTeam, teamId: TEAM_META.TOR.teamId, teamTricode: "TOR" },
  homeTeam: { ...game().homeTeam, teamId: TEAM_META.CHA.teamId, teamTricode: "CHA" },
});
const nextState = (games: unknown[]=[game()], overrides: Record<string,unknown>={}) => ({
  props: { pageProps: { hasError:false, selectedDate:date, gameCardFeed: { modules: [{ cards: games.map(cardData=>({cardData})) }] }, ...overrides } },
});
const wrap = (payload: unknown=nextState()) =>
  `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(payload)}</script>`;
const parse = (value: string=wrap()) => parseNbaPublicFinals(value,context);

describe("public NBA embedded finals without executing any HTML", () => {
  it("reads the exact nested card payload and retains UTC and source-designated sides", () => {
    const result = parse();
    expect(result).toMatchObject({
      status:"ready", complete:false, selectedDate:date, season:"2026-27",
      sourceUrl:context.sourceUrl, observedAt:context.observedAt,
      finals:[{ nbaGameId:game().gameId, season:"2026-27",phase:"regular",gameDate:date,gameDateTimeUTC:"2026-12-15T01:30:00Z",
        away:{teamId:TEAM_META.NYK.teamId,tricode:"NYK",score:113,periodPoints:[27,24,33,29]},
        home:{teamId:TEAM_META.HOU.teamId,tricode:"HOU",score:107,periodPoints:[25,26,30,26]} }],
    });
  });

  it("does not look at identically named fields outside the one contract", () => {
    expect(parse(wrap({ ...nextState([]), games: [game()] }))).toMatchObject({
      status:"no-verified-finals", complete:false, finals:[],
    });
  });

  it.each([
    "https://www.nba.com.evil.test/games?date=2026-12-14",
    "https://nba.com/games?date=2026-12-14",
    "http://www.nba.com/games?date=2026-12-14",
    "https://www.nba.com/games?date=2026-12-14&source=official",
    "https://www.nba.com/games?date=2026-12-15",
  ])("does not trust a substitute source URL %s", sourceUrl => {
    expect(parseNbaPublicFinals(wrap(),{...context,sourceUrl})).toMatchObject({status:"invalid",complete:false});
  });

  it.each([
    () => `<!--${wrap()}-->`,
    () => `<textarea>${wrap()}</textarea>`,
    () => `<template>${wrap()}</template>`,
    () => `<meta content='${wrap()}'>`,
    () => wrap().replace('type="application/json"','type="text/javascript"'),
    () => wrap().replace('id="__NEXT_DATA__"','id="__NEXT_DATA__" id="something-else"'),
    () => wrap().replace('id="__NEXT_DATA__"','id="__NEXT_DATA__" src="/whatever"'),
    () => wrap()+wrap(),
    () => `<script id="__NEXT_DATA__" type="application/json">window.__NEXT_DATA__=${JSON.stringify(nextState())};</script>`,
    () => `script#__NEXT_DATA__ type=application/json ${JSON.stringify(nextState())}`,
  ])("rejects missing, disguised, executable, or ambiguous markers (%#)", input => {
    expect(parse(input())).toMatchObject({status:"invalid",complete:false});
  });

  it("reads the correct inert tag regardless of attribute order, without treating other script bodies as data", () => {
    const fake = `<script>const text = "<script id='__NEXT_DATA__' type='application/json'>ignored";</script>`;
    const actual = `<SCRIPT TYPE = 'application/json' id = '__NEXT_DATA__'>${JSON.stringify(nextState())}</SCRIPT>`;
    expect(parse(fake+actual)).toMatchObject({status:"ready",complete:false});
  });

  it("fails closed on oversized HTML or embedded JSON", () => {
    expect(parse("x".repeat(2 * 1024 * 1024 + 1) + wrap())).toMatchObject({status:"invalid",complete:false});
    const big = nextState([], { unrelated:"汉".repeat(400_000) });
    expect(parse(wrap(big))).toMatchObject({status:"invalid",complete:false});
  });

  it.each([{hasError:true}, {hasError:undefined}, {selectedDate:"2026-12-15"},
    {gameCardFeed:[]}, {gameCardFeed:{modules:[{cards:null}]}}])(
    "rejects missing, failed, or wrong-day page metadata %j", patch => {
      expect(parse(wrap(nextState([game()],patch)))).toMatchObject({status:"invalid",complete:false});
    },
  );

  it("rejects an overflowing slate instead of promoting a truncated prefix", () => {
    expect(parse(wrap(nextState(Array.from({length:101},game))))).toMatchObject({status:"invalid",complete:false});
  });

  it("does not accept a future tipoff even if the selected date and all final fields agree", () => {
    const beforeTipoff = {...context,observedAt:"2026-12-15T01:29:59Z"};
    expect(parseNbaPublicFinals(wrap(),beforeTipoff)).toMatchObject({status:"no-verified-finals",complete:false});
  });

  it("rejects a final observed before even the regulation clock could have elapsed", () => {
    const tooEarly = {...context,observedAt:"2026-12-15T02:17:59.999Z"};
    expect(parseNbaPublicFinals(wrap(),tooEarly)).toMatchObject({status:"no-verified-finals",complete:false});
    expect(parseNbaPublicFinals(wrap(),{...context,observedAt:"2026-12-15T02:18:00Z"}))
      .toMatchObject({status:"ready",complete:false});
  });

  it("never claims day completeness when the source has no eligible final", () => {
    expect(parse(wrap(nextState([])))).toMatchObject({status:"no-verified-finals",complete:false,finals:[]});
    expect(parse(wrap(nextState([{...game(),gameStatus:2,gameStatusText:"Q3"}]))))
      .toMatchObject({status:"no-verified-finals",complete:false,finals:[]});
  });

  it.each([
    { gameId: "0022599999" }, { gameId: "0022600000" }, { gameId: 22699999 },
    { leagueId: "10" }, { seasonYear: "2025-26" }, { seasonType: "Playoffs" },
    { gameStatusText: "Canceled" },
    { gameTimeUtc: "2026-12-14T23:30:00Z" }, { gameTimeEastern: "2026-12-14T19:30:00Z" },
    { gameTimeUtc: "2026-12-15T08:00:00Z", gameTimeEastern: "2026-12-15T03:00:00Z" },
    { awayTeam: { ...game().awayTeam, teamId: TEAM_META.HOU.teamId } },
    { awayTeam: game().homeTeam },
    { awayTeam: { ...game().awayTeam, score:112 } },
    { awayTeam: { ...game().awayTeam, periods:scores([27,24,33]) } },
    { awayTeam: { ...game().awayTeam, periods:[...game().awayTeam.periods.slice(0,3),{period:3,score:29}] } },
    { awayTeam: { ...game().awayTeam, score:107, periods:scores([22,24,33,28]) } },
  ])("excludes a malformed or contradictory card without removing an unrelated final (%#)", patch => {
    const result = parse(wrap(nextState([{...game(),...patch},separate()])));
    expect(result).toMatchObject({status:"ready",complete:false,finals:[{nbaGameId:separate().gameId}]});
  });

  it("allows overtime only when the prior periods really reached overtime level", () => {
    const ot = {...game(),period:5,gameStatusText:"Final/OT",
      awayTeam:{...game().awayTeam,score:114,periods:scores([27,24,19,27,17])},
      homeTeam:{...game().homeTeam,score:110,periods:scores([25,25,23,24,13])}};
    expect(parse(wrap(nextState([ot])))).toMatchObject({status:"ready",finals:[{nbaGameId:ot.gameId}]});
    const notTied = {...ot,homeTeam:{...ot.homeTeam,periods:scores([25,25,23,23,14])}};
    expect(parse(wrap(nextState([notTied])))).toMatchObject({status:"no-verified-finals"});
  });

  it("distinguishes true repeated observations from conflicting claims to a game ID", () => {
    expect(parse(wrap(nextState([game(),game()])))).toMatchObject({status:"ready",finals:[{nbaGameId:game().gameId}]});
    const conflict = {...game(),homeTeam:{...game().homeTeam,score:108,periods:scores([25,26,30,27])}};
    for (const wrong of [conflict,{...game(),gameStatus:2},
      {...game(),homeTeam:game().awayTeam,awayTeam:game().homeTeam}]) {
      expect(parse(wrap(nextState([game(),wrong,separate()])))).toMatchObject({
        status:"ready",complete:false,finals:[{nbaGameId:separate().gameId}],
      });
    }
  });

  it("does not pick between different IDs for the same matchup and exact time, including reversed sides", () => {
    expect(parse(wrap(nextState([game(),{...game(),gameId:"0022699996",
      homeTeam:game().awayTeam,awayTeam:game().homeTeam},separate()])))).toMatchObject({
      status:"ready",finals:[{nbaGameId:separate().gameId}],complete:false,
    });
  });

  it("rejects a UTC instant outside the selected ET day even if the feed labels it with that day", () => {
    const wrong = {...game(),gameTimeUtc:"2026-12-14T04:59:59Z",gameTimeEastern:"2026-12-13T23:59:59Z"};
    expect(parse(wrap(nextState([wrong])))).toMatchObject({status:"no-verified-finals",complete:false});
    const boundary = {...game(),gameTimeUtc:"2026-12-14T05:00:00Z",gameTimeEastern:"2026-12-14T00:00:00Z"};
    expect(parse(wrap(nextState([boundary])))).toMatchObject({status:"ready",finals:[{nbaGameId:game().gameId}]});
  });

  it("honors Eastern DST and rejects a stale fixed-offset wall clock", () => {
    const summer = "2027-03-15";
    const fixture = {...game(),gameTimeUtc:"2027-03-16T00:30:00Z",gameTimeEastern:"2027-03-15T20:30:00Z"};
    const query = {...context,date:summer,sourceUrl:`https://www.nba.com/games?date=${summer}`,observedAt:"2027-03-16T08:00:00Z"};
    expect(parseNbaPublicFinals(wrap(nextState([fixture],{selectedDate:summer})),query)).toMatchObject({status:"ready"});
    const wrong = {...fixture,gameTimeEastern:"2027-03-15T19:30:00Z"};
    expect(parseNbaPublicFinals(wrap(nextState([wrong],{selectedDate:summer})),query))
      .toMatchObject({status:"no-verified-finals"});
  });
});
