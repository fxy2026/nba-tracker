import { NextResponse } from "next/server";
import { getPlayerIndexSnapshot } from "@/lib/api";
import { expandQuery, PLAYER_ALIASES } from "@/lib/playerAliases";
import { normalizePlayerSearchText } from "@/lib/player-search-text";
import { TEAM_META } from "@/lib/teams";
import { teamCodeForChineseScoreName } from "@/lib/score-team-presentation";
import { ALL_TIME_LEADERS } from "@/lib/allTimeLeaders";
import { ICONIC_SEASONS, findIconicSeason, type IconicSeason } from "@/lib/iconicSeasons";
import { getAccolades } from "@/lib/playerAccolades";

const queryCacheHeaders = { "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300" };

function qualifiedSeasonQuery(q: string) {
  // Capture an entire numeric range, including a malformed one, before
  // validating it. Falling back to the ordinary search could return other players.
  const leading = q.match(/^(\d{4}[\d ‐‑‒–—−/-]*)(\p{L}.*)$/u);
  const trailing = q.match(/^(\p{L}.*?)(\d{4}[\d ‐‑‒–—−/-]*)$/u);
  const range = leading?.[1] ?? trailing?.[2];
  const name = leading?.[2] ?? trailing?.[1]?.trimEnd();
  if (!range || !name) return null;

  const normalizedRange = range.trim().replace(/ ?[‐‑‒–—−/-] ?/gu, "-");
  const parsed = normalizedRange.match(/^(\d{4})(?:-(\d{2}|\d{4}))?$/u);
  if (!parsed) return { name, startYear: 0, season: undefined };

  const startYear = Number(parsed[1]);
  const end = parsed[2];
  if (!end) return { name, startYear, season: null };
  const nextYear = String(startYear + 1).padStart(4, "0");
  const shortEnd = nextYear.slice(-2);
  const season = end === shortEnd || end === nextYear ? `${parsed[1]}-${shortEnd}` : undefined;
  return { name, startYear, season };
}

function matchesSeasonPlayer(name: string, full: string) {
  const [first, ...rest] = full.split(" ");
  if (name === `${rest.join(" ")} ${first}`) return true;
  // Match each word in the requested name, as one phrase. Alias expansions
  // only apply to the whole input, never to a token inside a different name.
  const words = ` ${full.replaceAll("-", " ")} `;
  const matches = (term: string) => words.includes(` ${term.replaceAll("-", " ")} `);
  const alias = Object.hasOwn(PLAYER_ALIASES, name) ? PLAYER_ALIASES[name] : undefined;
  return matches(name) || (alias !== undefined && matches(normalizePlayerSearchText(alias)));
}

function toSeasonResult(s: IconicSeason) {
  const [firstName, ...rest] = s.name.split(" ");
  const team = TEAM_META[s.team];
  return {
    // composite id so two seasons of the same player don't collide
    personId: s.personId,
    firstName,
    lastName: rest.join(" "),
    teamAbbr: s.team,
    teamId: team?.teamId ?? 0,
    teamName: team?.name ?? "",
    teamCity: team?.city ?? "",
    jersey: "",
    position: "",
    pts: s.ppg,
    reb: s.rpg,
    ast: s.apg,
    spg: s.spg,
    bpg: s.bpg,
    fgPct: s.fgPct,
    tpPct: s.tpPct,
    ftPct: s.ftPct,
    // Playoff per-game from the same season
    playoffPpg: s.playoffPpg,
    playoffRpg: s.playoffRpg,
    playoffApg: s.playoffApg,
    playoffGp: s.playoffGp,
    isIconicSeason: true as const,
    iconicId: s.id,
    season: s.season,
    seasonYear: s.seasonYear,
    styles: s.styles,
    story: s.story,
    storyZh: s.storyZh,
    mvp: s.mvp,
    champion: s.champion,
    finalsMvp: s.finalsMvp,
    dpoy: s.dpoy,
    scoringTitle: s.scoringTitle,
    accolades: getAccolades(s.personId) ?? undefined,
  };
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const q = normalizePlayerSearchText((searchParams.get("q") ?? "").slice(0, 100));
  const id = searchParams.get("id")?.trim().slice(0, 50);

  // Lookup-by-id path — used by /compare to rehydrate the two selected
  // players from URL state (?p1=&p2=). Returns a single PlayerData-shaped
  // entry or null. Format: "893" (legend/active personId) or "893-1995"
  // (iconic-season composite id).
  if (id) {
    if (id.includes("-")) {
      const season = findIconicSeason(id);
      if (season) {
        const [firstName, ...rest] = season.name.split(" ");
        const team = TEAM_META[season.team];
        return NextResponse.json({
          data: {
            personId: season.personId,
            firstName,
            lastName: rest.join(" "),
            teamAbbr: season.team,
            teamId: team?.teamId ?? 0,
            teamName: team?.name ?? "",
            teamCity: team?.city ?? "",
            jersey: "",
            position: "",
            pts: season.ppg,
            reb: season.rpg,
            ast: season.apg,
            spg: season.spg,
            bpg: season.bpg,
            fgPct: season.fgPct,
            tpPct: season.tpPct,
            ftPct: season.ftPct,
            playoffPpg: season.playoffPpg,
            playoffRpg: season.playoffRpg,
            playoffApg: season.playoffApg,
            playoffGp: season.playoffGp,
            isIconicSeason: true,
            iconicId: season.id,
            season: season.season,
            seasonYear: season.seasonYear,
            styles: season.styles,
            story: season.story,
            storyZh: season.storyZh,
            mvp: season.mvp,
            champion: season.champion,
            finalsMvp: season.finalsMvp,
            dpoy: season.dpoy,
            scoringTitle: season.scoringTitle,
            accolades: getAccolades(season.personId) ?? undefined,
          },
        }, { headers: { "Cache-Control": "public, s-maxage=3600, stale-while-revalidate=86400" } });
      }
    }
    const numId = parseInt(id, 10);
    if (!isNaN(numId)) {
      // Legend?
      const legend = ALL_TIME_LEADERS.find((p) => p.personId === numId && !p.active);
      if (legend) {
        const [firstName, ...rest] = legend.name.split(" ");
        const team = TEAM_META[legend.team];
        return NextResponse.json({
          data: {
            personId: legend.personId,
            firstName,
            lastName: rest.join(" "),
            teamAbbr: legend.team,
            teamId: team?.teamId ?? 0,
            teamName: team?.name ?? "",
            teamCity: team?.city ?? "",
            jersey: "",
            position: "",
            pts: legend.ppg,
            reb: legend.rpg,
            ast: legend.apg,
            isLegend: true,
            accolades: getAccolades(legend.personId) ?? undefined,
          },
        }, { headers: { "Cache-Control": "public, s-maxage=3600, stale-while-revalidate=86400" } });
      }
      // Active?
      try {
        const snapshot = await getPlayerIndexSnapshot();
        const players = snapshot.players;
        const active = players.find((p) => p.personId === numId);
        if (active) {
          return NextResponse.json({
            data: {
              personId: active.personId,
              firstName: active.firstName,
              lastName: active.lastName,
              teamAbbr: active.teamAbbr,
              teamId: active.teamId,
              teamName: active.teamName,
              teamCity: active.teamCity,
              jersey: active.jersey,
              position: active.position,
              indexProvenance: snapshot.provenance,
              pts: active.pts,
              reb: active.reb,
              ast: active.ast,
              accolades: getAccolades(active.personId) ?? undefined,
            },
          }, { headers: { "Cache-Control": "public, s-maxage=600, stale-while-revalidate=3600" } });
        }
      } catch { /* fall through */ }
    }
    return NextResponse.json({ data: null }, { headers: { "Cache-Control": "no-store" } });
  }

  if (!q || q.length < 2) {
    return NextResponse.json({ data: [] });
  }

  const qualified = qualifiedSeasonQuery(q);
  if (qualified) {
    const { name, season, startYear } = qualified;
    const records = season === undefined ? [] : ICONIC_SEASONS
      .filter((entry) => (season === null
        ? entry.seasonYear === startYear || entry.seasonYear === startYear - 1
        : entry.season === season)
        && matchesSeasonPlayer(name, normalizePlayerSearchText(entry.name)))
      .sort((a, b) => b.seasonYear - a.seasonYear)
      .slice(0, 10)
      .map(toSeasonResult);
    return NextResponse.json({ data: records }, { headers: queryCacheHeaders });
  }

  try {
    const snapshot = await Promise.race([
      getPlayerIndexSnapshot(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 6000)),
    ]);

    const players = snapshot.players;

    const exactTeam = teamCodeForChineseScoreName(q);
    // Only a complete known Chinese scoreboard label opts out of name aliases.
    const queries = exactTeam ? [] : expandQuery(q).map(normalizePlayerSearchText);

    // Preserve the legacy English/team-code search only for ordinary terms.
    // Chinese scoreboard labels must be complete, not combined with other words.
    const matchedTeams = new Set<string>();
    if (!exactTeam) {
      for (const [tri, meta] of Object.entries(TEAM_META)) {
        const haystack = normalizePlayerSearchText(`${meta.city} ${meta.name} ${tri}`);
        if (queries.some((qq) => haystack.includes(qq))) matchedTeams.add(tri);
      }
    }

    const results = players
      .filter((p) => {
        if (exactTeam) return p.teamAbbr === exactTeam;
        const full = normalizePlayerSearchText(`${p.firstName} ${p.lastName}`);
        const reversed = normalizePlayerSearchText(`${p.lastName} ${p.firstName}`);
        const last = normalizePlayerSearchText(p.lastName);
        if (queries.some((qq) => full.includes(qq) || reversed.includes(qq) || last.includes(qq))) return true;
        // Team-name path: include players from matched teams.
        if (matchedTeams.has(p.teamAbbr)) return true;
        return false;
      })
      .slice(0, 20)
      .map((p) => ({
        personId: p.personId,
        firstName: p.firstName,
        lastName: p.lastName,
        teamAbbr: p.teamAbbr,
        teamId: p.teamId,
        teamName: p.teamName,
        teamCity: p.teamCity,
        jersey: p.jersey,
        position: p.position,
        indexProvenance: snapshot.provenance,
        pts: p.pts,
        reb: p.reb,
        ast: p.ast,
        accolades: getAccolades(p.personId) ?? undefined,
      }));

    // Also search retired legends — lets queries like "Jordan" or "Kobe"
    // resolve. Only those with a verified personId (so they have a real
    // headshot + /legends/[id] page).
    const legendResults = exactTeam ? [] : ALL_TIME_LEADERS
      .filter((p) => !p.active && p.personId > 0)
      .filter((p) => {
        const full = normalizePlayerSearchText(p.name);
        const last = normalizePlayerSearchText(p.name.split(" ").slice(-1)[0]);
        return queries.some((qq) => full.includes(qq) || last.includes(qq));
      })
      .slice(0, 10)
      .map((p) => {
        const [firstName, ...rest] = p.name.split(" ");
        const team = TEAM_META[p.team];
        return {
          personId: p.personId,
          firstName,
          lastName: rest.join(" "),
          teamAbbr: p.team,
          teamId: team?.teamId ?? 0,
          teamName: team?.name ?? "",
          teamCity: team?.city ?? "",
          jersey: "",
          position: "",
          pts: p.ppg,
          reb: p.rpg,
          ast: p.apg,
          isLegend: true as const,
          accolades: getAccolades(p.personId) ?? undefined,
        };
      });

    // Preserve historic suggestions for an unqualified name or season alone.
    const lowerQ = q.toLowerCase();
    const queryNum = parseInt(q, 10);
    const seasonResults = exactTeam ? [] : ICONIC_SEASONS
      .filter((s) => {
        const full = normalizePlayerSearchText(s.name);
        const last = normalizePlayerSearchText(s.name.split(" ").slice(-1)[0]);
        const nameMatches = queries.some((qq) => full.includes(qq) || last.includes(qq));
        const yearMatches = !isNaN(queryNum) && (queryNum === s.seasonYear || queryNum === s.seasonYear + 1);
        const seasonStrMatches = s.season.includes(lowerQ);
        return nameMatches || yearMatches || seasonStrMatches;
      })
      .slice(0, 10)
      .map(toSeasonResult);

    return NextResponse.json({ data: [...results, ...legendResults, ...seasonResults] }, { headers: queryCacheHeaders });
  } catch {
    return NextResponse.json({ error: "Search failed" }, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
}
