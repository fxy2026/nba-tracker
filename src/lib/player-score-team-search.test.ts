import { describe, expect, it, vi } from "vitest";
import fixedIndex from "@/data/playerindex-2025-26.json";
import { GET as searchIdentity } from "@/app/api/players/search/route";
import { GET as searchCompare } from "@/app/api/search/route";
import { scoreTeamName } from "./score-team-presentation";
import { TEAM_META } from "./teams";

vi.mock("server-only", () => ({}));
vi.mock("./api", async () => {
  const { default: data } = await import("@/data/playerindex-2025-26.json");
  const snapshot = {
    provenance: { source: "bundled-archive", season: data.parameters.Season, stale: true, retrievedAt: null },
    players: data.resultSets[0].rowSet.map(row => ({
      personId: row[0], firstName: row[2], lastName: row[1], teamId: row[4],
      teamCity: row[7], teamName: row[8], teamAbbr: row[9], jersey: row[10], position: row[11],
      pts: row[22], reb: row[23], ast: row[24],
    })),
  };
  return { getBundledPlayerIndexSnapshot: () => snapshot, getPlayerIndexSnapshot: async () => snapshot };
});

const expected = (code: string) => fixedIndex.resultSets[0].rowSet.filter(row => row[9] === code);
const params = (q: string, suffix = "") => new Request("https://example.test/?q=" + encodeURIComponent(q) + suffix);
const identity = async (q: string, limit = 30) => (await (await searchIdentity(params(q, "&limit=" + limit))).json()).data;
const compare = async (q: string) => (await (await searchCompare(params(q, "&context=1"))).json()).data;
const ascending = (ids: number[]) => ids.toSorted((a, b) => a - b);

describe("exact Chinese scoreboard names reach players in the chosen index", () => {
  it.each(Object.keys(TEAM_META))("%s agrees with the fixed index in both entry points", async code => {
    const name = scoreTeamName(code, true);
    const rows = expected(code);
    expect(rows.length).toBeGreaterThan(0);
    const [found, picks] = await Promise.all([identity(name), compare(name)]);
    expect(ascending(found.map((row: { id: number }) => row.id))).toEqual(ascending(rows.map(row => Number(row[0]))));
    expect(picks.map((row: { personId: number }) => row.personId)).toEqual(rows.slice(0, 20).map(row => row[0]));
    expect(found.every((row: { teamAbbr: string; indexProvenance: { source: string; season: string } }) =>
      row.teamAbbr === code && row.indexProvenance.source === "bundled-archive" && row.indexProvenance.season === "2025-26")).toBe(true);
    for (const [i, pick] of picks.entries()) expect(pick).toMatchObject({
      teamAbbr: code, pts: rows[i][22], reb: rows[i][23], ast: rows[i][24],
      indexProvenance: { source: "bundled-archive", season: "2025-26", stale: true },
    });
  });

  it("does not confuse Orlando with Magic Johnson or infer a team from part of a name", async () => {
    for (const fetcher of [identity, compare]) {
      const ids = (rows: { id?: number; personId?: number }[]) => rows.map(row => row.id ?? row.personId);
      expect(ids(await fetcher("魔术"))).not.toContain(77142);
      expect(ids(await fetcher("魔术师"))).toContain(77142);
      expect(ids(await fetcher("库里"))).toContain(201939);
      for (const q of ["魔术附加", "湖人 center", "湖", "勇", "不知名队"]) expect(await fetcher(q)).toEqual([]);
    }
    expect(await identity("  76人  ")).toEqual(await identity("76人"));
  });

  it("preserves the directory limit and established English and historical ID lookup", async () => {
    const lakers = await identity("湖人");
    expect(await identity("湖人", 8)).toEqual(lakers.slice(0, 8));
    expect((await compare("Lakers")).map((row: { personId: number }) => row.personId)).toEqual(expected("LAL").map(row => row[0]));
    const historic = await searchCompare(new Request("https://example.test/?id=201939-2015&context=1"));
    expect((await historic.json()).data).toMatchObject({ personId: 201939, iconicId: "201939-2015", season: "2015-16" });
  });
});
