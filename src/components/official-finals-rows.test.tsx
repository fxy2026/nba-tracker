import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { OfficialFinalsDayView, OfficialFinalsGameView } from "@/lib/official-finals-view";
import type { NbaPublicFinal } from "@/lib/nba-public-finals";
import type { NbaPublicBoxPlayer } from "@/lib/nba-public-box";
// Keep Next's real anchor rendering while exposing the non-DOM prefetch flag.
vi.mock("next/link", async original => {
  const { default: Link } = await original<typeof import("next/link")>();
  return { default: (props: ComponentProps<typeof Link>) => <Link {...props} data-prefetch={String(props.prefetch)} /> };
});
import { focusOfficialBox, officialBox, officialDay, recheckedOfficialBox, recheckedCardForPlayerLink } from "./OfficialFinalsRows";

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

const profileHint = (row: NbaPublicBoxPlayer) => ({
  nbaGameId: game.nbaGameId, personId: row.personId, firstName: row.firstName, familyName: row.familyName,
});
function addHints<T extends { box: object }>(body: T, hints: unknown) {
  return { ...body, box: { ...body.box, playerProfileHints: hints } };
}
const hrefs = (html: string) => html.match(/href="\/player\/[^"]+"/g) ?? [];
const numericCells = (html: string) => html.match(/<td\b[^>]*>[^<]*<\/td>/g) ?? [];

it.each([true, false])("links exact row identities without changing names, row headers or original statistics (zh=%s)", zh => {
  const body = reportedMinutes("away");
  const [one, two] = body.box.game.away.players, [other] = body.box.game.home.players;
  one.firstName = two.firstName = other.firstName = "同名";
  one.familyName = two.familyName = other.familyName = "LongUnbrokenOriginalName".repeat(4);
  const before = renderToStaticMarkup(officialBox(body, game, zone, zh));
  const withLinks = renderToStaticMarkup(officialBox(addHints(body, [profileHint(other), profileHint(two)]), game, zone, zh));
  expect(hrefs(withLinks)).toEqual(['href="/player/2"', 'href="/player/11"']);
  expect(withLinks.match(/scope="row"/g)).toHaveLength(12);
  const labels = withLinks.match(/<th scope="row"[^>]*>[\s\S]*?<\/th>/g) ?? [];
  expect(labels[0]).toContain(`>${one.firstName} ${one.familyName}</th>`);
  expect(labels[0]).not.toContain("<a ");
  expect(labels[0]).toContain("py-2");
  for (const [index, row] of [[1, two], [6, other]] as const) {
    expect(labels[index]).toContain(`href="/player/${row.personId}"`);
    expect(labels[index]).toContain(`${row.firstName} ${row.familyName}`);
    expect(labels[index]).toContain("data-prefetch=\"false\"");
    expect(labels[index]).toContain("min-h-[44px]");
    // Let the link supply its 44px target without padding the row twice.
    expect(labels[index]).toContain("py-0");
    expect(labels[index]).toContain("min-w-0");
    expect(labels[index]).toContain("overflow-wrap:anywhere");
    expect(labels[index]).toContain("scroll-mt-");
    expect(labels[index]).not.toMatch(/target=|tabindex=/i);
  }
  expect(numericCells(withLinks)).toEqual(numericCells(before));
  expect(withLinks).toContain(zh ? "球员上场时间合计 240:01" : "player minutes total 240:01");
  expect(withLinks).toContain(body.box.source.url);
});

const invalidHints: [string, (row: ReturnType<typeof profileHint>) => unknown[]][] = [
  ["absent row hint", () => []],
  ["wrong match", row => [{ ...row, nbaGameId: "0022699989" }]],
  ["wrong first name", row => [{ ...row, firstName: "Different" }]],
  ["wrong family name", row => [{ ...row, familyName: "Different" }]],
  ["same normalized but not original name", row => [{ ...row, firstName: row.firstName.toUpperCase() }]],
  ["string ID", row => [{ ...row, personId: String(row.personId) }]],
  ["zero ID", row => [{ ...row, personId: 0 }]],
  ["negative ID", row => [{ ...row, personId: -1 }]],
  ["fractional ID", row => [{ ...row, personId: 1.25 }]],
  ["unsafe ID", row => [{ ...row, personId: Number.MAX_SAFE_INTEGER + 1 }]],
  ["path-like ID", row => [{ ...row, personId: "1/other" }]],
  ["duplicate exact hints", row => [row, { ...row }]],
  ["duplicate conflicting name", row => [row, { ...row, familyName: "Unknown" }]],
  ["duplicate conflicting game", row => [{ ...row, nbaGameId: "0022699989" }, row]],
  ["duplicate otherwise malformed hint", row => [row, { personId: row.personId }]],
  ["missing exact name fields", row => [{ personId: row.personId, nbaGameId: row.nbaGameId }]],
  ["nonstring original names", row => [{ ...row, firstName: null }]],
  ["extra field including same-site target", row => [{ ...row, href: "/player/999" }]],
  ["extra remote navigation field", row => [{ ...row, url: "https://example.invalid/another-player" }]],
  ["extra nested link field", row => [{ ...row, meta: { link: "/player/1000" } }]],
  ["non-object records", () => [null, false, 1, [], "malformed"]],
];
it.each(invalidHints)("keeps an unverified name as text without disturbing the table or another verified row: %s", (_name, invalid) => {
  const body = fixture();
  const target = profileHint(body.box.game.away.players[0]);
  const other = profileHint(body.box.game.home.players[0]);
  const html = renderToStaticMarkup(officialBox(addHints(body, [...invalid(target), other]), game, zone, false));
  expect(hrefs(html)).toEqual(['href="/player/11"']);
  expect(html).toContain(">Example Player1</th>");
  expect(html.match(/scope="row"/g)).toHaveLength(10);
  expect(numericCells(html)).toEqual(numericCells(renderToStaticMarkup(officialBox(body, game, zone, false))));
  expect(html).not.toContain("example.invalid");
});

it.each([null, "malformed", {}, Array(61).fill(null)])("keeps legacy markup when the hint collection is not a bounded array of hints", hints => {
  const body = fixture();
  expect(renderToStaticMarkup(officialBox(addHints(body, hints), game, zone, false)))
    .toBe(renderToStaticMarkup(officialBox(body, game, zone, false)));
});

it.each(conflicts)("cannot use a valid-looking hint to bypass original box or source validation: %s", (_name, edit) => {
  const body = fixture(), hint = profileHint(body.box.game.away.players[0]);
  edit(body);
  expect(officialBox(addHints(body, [hint]), game, zone, false)).toBeNull();
});

it("focuses only the requested box button and centers the complete compact row, not just the button or the expanded box", () => {
  const focus = vi.fn(), scrollSummary = vi.fn(), scrollButton = vi.fn();
  const visit = vi.fn((selector: string) => selector === "[data-official-box-summary]" ? { scrollIntoView: scrollSummary }
    : selector === "[data-official-box-trigger]" ? { isConnected: true, focus, scrollIntoView: scrollButton } : null);
  const row = { querySelector: visit } as unknown as HTMLLIElement;
  focusOfficialBox(row);
  expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
  expect(scrollSummary).toHaveBeenCalledExactlyOnceWith({ block: "center", inline: "nearest", behavior: "instant" });
  expect(scrollButton).not.toHaveBeenCalled();
  expect(focus.mock.invocationCallOrder[0]).toBeLessThan(scrollSummary.mock.invocationCallOrder[0]);
});

function leadersMarkup(html: string) {
  return html.match(/<details\b[\s\S]*?<\/details>/)?.[0] ?? "";
}

it.each([true, false])("compares each team's leaders without changing table cells or adding another link (%s)", zh => {
  const input = fixture();
  input.box.game.away.players = input.box.game.away.players.map((player, i) => ({
    ...player, ...(i < 2 ? { firstName: "Original", familyName: "Same‑Name" } : {}),
    statistics: { ...player.statistics, reboundsTotal: i < 2 ? 9 : 1, assists: 0 },
  }));
  input.box.game.home.players = input.box.game.home.players.map((player, i) => ({
    ...player, statistics: { ...player.statistics, reboundsTotal: i === 4 ? 12 : 2, assists: i === 1 ? 14 : 1 },
  }));
  const html = renderToStaticMarkup(officialBox(input, game, zone, zh));
  const summary = leadersMarkup(html);
  expect(summary).toContain(zh ? "两队单项最高" : "Team leaders");
  expect(summary).toContain("min-h-[44px]");
  expect(summary.match(/<details[^>]+>/)?.[0]).not.toMatch(/\bopen\b/);
  expect(summary).toContain("NYK");
  expect(summary).toContain("HOU");
  expect(summary).toContain(zh ? "没有高于 0 的记录" : "No value above 0");
  expect(summary).toContain("Original Same‑Name");
  expect(summary).toContain("Example Player15");
  expect(summary).toContain("Example Player12");
  expect(summary.match(/Original Same‑Name/g)).toHaveLength(4);
  expect(summary).not.toContain('<a ');
  expect(html.match(/<table/g)).toHaveLength(2);
  expect(numericCells(html)).toHaveLength(40);
});

it("keeps unavailable and conflicting box summaries out of the UI", () => {
  const unavailable = { ...fixture(), box: { status: "unavailable" } };
  expect(leadersMarkup(renderToStaticMarkup(officialBox(unavailable, game, zone, false)))).toBe("");
  const changed = fixture();
  changed.game.away.score++;
  changed.game.away.periodPoints[3]++;
  expect(leadersMarkup(renderToStaticMarkup(officialBox(changed, game, zone, false, () => {})))).toBe("");
});

it.each([true, false])("binds the exact metric, value, team and ordered players in each leader cell (%s)", zh => {
  const input = fixture();
  const records = [
    [[25, 8, 0], [25, 4, 0], [20, 8, 0], [15, 1, 0], [15, 1, 0]],
    [[15, 3, 11], [16, 12, 3], [17, 2, 11], [20, 4, 1], [22, 1, 1]],
  ];
  for (const [index, side] of [input.box.game.away, input.box.game.home].entries()) {
    side.players = side.players.map((player, i) => {
      const [points, reboundsTotal, assists] = records[index][i];
      return { ...player, statistics: { ...player.statistics, points, reboundsTotal, assists } };
    });
  }
  const summary = leadersMarkup(renderToStaticMarkup(officialBox(input, game, zone, zh)));
  const [header, body] = summary.split('<dl');
  const away = zh ? "客队 NYK" : "Away NYK", home = zh ? "主队 HOU" : "Home HOU";
  expect(header.match(/<span>([^<]+)<\/span>/g)?.slice(-2)).toEqual([`<span>${away}</span>`, `<span>${home}</span>`]);
  const rows = [...body.matchAll(/<dt[^>]*>([^<]+)<\/dt>([\s\S]*?)<\/div>/g)].map(([, metric, row]) => ({
    metric,
    cells: [...row.matchAll(/<dd[^>]*><span[^>]*>([^<]+): <\/span>(?:<strong[^>]*>(\d+)<\/strong> ([^<]+)|<span[^>]*>([^<]+)<\/span>)<\/dd>/g)]
      .map(([, side, value, players, zero]) => [side, value ? Number(value) : null, players?.split(zh ? "；" : "; ") ?? zero]),
  }));
  expect(rows).toEqual([
    { metric: zh ? "得分" : "Points", cells: [[away, 25, ["Example Player1", "Example Player2"]], [home, 22, ["Example Player15"]]] },
    { metric: zh ? "篮板" : "Rebounds", cells: [[away, 8, ["Example Player1", "Example Player3"]], [home, 12, ["Example Player12"]]] },
    { metric: zh ? "助攻" : "Assists", cells: [[away, null, zh ? "没有高于 0 的记录" : "No value above 0"], [home, 11, ["Example Player11", "Example Player13"]]] },
  ]);
});

it("does not turn a missing statistic into zero or expose a partial table", () => {
  const input = fixture();
  const [player, ...other] = input.box.game.home.players;
  const { assists: _missing, ...statistics } = player.statistics;
  expect(_missing).toBe(2);
  const invalid = { ...input, box: { ...input.box, game: {
    ...input.box.game, home: { ...input.box.game.home, players: [{ ...player, statistics }, ...other] },
  } } };
  expect(officialBox(invalid, game, zone, false)).toBeNull();
});

it("renders a newly verified single-game recheck without any day-reload path", () => {
  const html = renderToStaticMarkup(recheckedOfficialBox(fixture(), game, zone, false));
  expect(html).toContain("Team leaders");
  expect(html).not.toContain("Reload final scores for this day");
});
it.each(["score", "tipoff", "day proof", "box proof"] as const)("rejects a rechecked box with changed %s", change => {
  const body = fixture();
  if (change === "score") body.game.home.score++;
  if (change === "tipoff") body.game.gameDateTimeUTC = "2026-12-15T02:30:00Z";
  if (change === "day proof") body.source.observedAt = body.game.gameDateTimeUTC;
  if (change === "box proof") body.box.source.url = "https://example.test/box-score";
  expect(recheckedOfficialBox(body, game, zone, false)).toBeNull();
});

it("re-registers the confirmed recheck against current competition, not a fabricated day list", () => {
  const card = {
    source: "espn" as const, eventId: "1", key: "espn:1", tipoffUTC: game.gameDateTimeUTC,
    seasonYear: Number(game.season.slice(0, 4)) + 1, seasonType: 2 as const, status: "final" as const, statusText: "", sourceUrl: null,
    away: { id: "18", name: "New York", tricode: "NYK", abbreviation: "NY", score: game.away.score },
    home: { id: "10", name: "Houston", tricode: "HOU", abbreviation: "HOU", score: game.home.score },
  };
  const slate = { source: "espn" as const, state: "ready" as const, date: "2026-12-15", timeZone: zone,
    retrievedAtUTC: "2026-12-15T13:00:00Z", games: [card] };
  const identity = { key: card.key, sourceUrl: card.sourceUrl, date: slate.date, zone, final: game };
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-12-15T15:00:00Z"));
    expect(recheckedCardForPlayerLink(slate, identity, game)).toBe(card);
    expect(recheckedCardForPlayerLink({ ...slate, games: [card, { ...card, key: "espn:2", status: "live" }] }, identity, game)).toBeNull();
    expect(recheckedCardForPlayerLink({ ...slate, games: [{ ...card, sourceUrl: "https://www.espn.com/nba/game/_/gameId/1" }] }, identity, game)).toBeNull();
  } finally { vi.useRealTimers(); }
});

it.each([true, false])("adds each team's non-interactive visual column key at its own tail (zh=%s)", zh => {
  const html = renderToStaticMarkup(officialBox(fixture(), game, zone, zh));
  const tables = html.match(/<table\b[\s\S]*?<\/table>/g) ?? [];
  expect(tables).toHaveLength(2);
  for (const [index, table] of tables.entries()) {
    const side = index === 0 ? game.away : game.home;
    const tail = table.match(/<tr aria-hidden="true"[^>]*>((?:(?!<tr)[\s\S])*)<\/tr><\/tbody>/)?.[1] ?? "";
    expect([...tail.matchAll(/data-column="([^"]+)"/g)].map(match => match[1])).toEqual(
      [`${side.tricode} · ${zh ? "球员" : "Player"}`, ...(zh ? ["时间", "得分", "篮板", "助攻"] : ["MIN", "PTS", "REB", "AST"])],
    );
    expect(tail).not.toMatch(/<a\b|tabindex|scope=|<td/);
    expect(table.match(/scope="col"/g)).toHaveLength(5);
    expect(numericCells(table)).toHaveLength(20);
  }
});
