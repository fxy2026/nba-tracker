"use client";

import { useState, useEffect, useLayoutEffect, useRef, useCallback, useId } from "react";
import { useSearchParams } from "next/navigation";
import Image from "next/image";
import { GitCompareArrows, ArrowLeftRight, Users, Award, TrendingUp, Crown, Activity, Share2, ThumbsUp } from "lucide-react";
import { useLocale } from "@/components/LocaleProvider";
import { useToast } from "@/components/ToastProvider";
import { playerHeadshotUrl } from "@/lib/teamUrls";
import Breadcrumbs from "@/components/Breadcrumbs";
import RelatedPages from "@/components/RelatedPages";
import RadarChart from "@/components/RadarChart";
import type { PlayerAccolades } from "@/lib/playerAccolades";
import type { PlayStyle } from "@/lib/iconicSeasons";
import { canonicalIconicSeasonId } from "@/lib/iconic-season-id";
import { PLAY_STYLE_LABEL } from "@/lib/iconicSeasons";
import { getLeagueEra } from "@/lib/leagueEra";
import { playerIndexLabel, type PlayerIndexProvenance } from "@/lib/player-index-provenance";
import { compareStatPair, displayCompareStat, isCompareStat, productionScore, productionShares, uniqueStatLeader, type CompareStat } from "@/lib/compare-stat-values";

export interface PlayerData {
  personId: number;
  firstName: string;
  lastName: string;
  teamAbbr: string | null;
  teamName: string | null;
  teamCity: string | null;
  jersey: string | null;
  position: string;
  pts: CompareStat;
  reb: CompareStat;
  ast: CompareStat;
  // Set by /api/search for retired legends — used to badge them in results
  // and skip jersey/position display (which we don't carry for legends).
  isLegend?: boolean;
  // Iconic-season snapshot (e.g., 2016 LeBron, 2018 Harden). Differs from
  // legend in that the stats are SINGLE-season, not career, and there are
  // trophy flags + a narrative line to surface in the comparison panel.
  isIconicSeason?: boolean;
  iconicId?: string;
  season?: string;
  seasonYear?: number;
  story?: string;
  storyZh?: string;
  styles?: PlayStyle[];
  // Shooting splits (decimals 0-1)
  fgPct?: CompareStat;
  tpPct?: CompareStat;
  ftPct?: CompareStat;
  // Single-season defensive stats — only iconic-season + legends carry these
  spg?: CompareStat;
  bpg?: CompareStat;
  // Playoff per-game for the same season
  playoffPpg?: CompareStat;
  playoffRpg?: CompareStat;
  playoffApg?: CompareStat;
  playoffGp?: CompareStat;
  mvp?: boolean;
  champion?: boolean;
  finalsMvp?: boolean;
  dpoy?: boolean;
  scoringTitle?: boolean;
  // Career-level accolade counts — populated for any player our static
  // table knows (most legends + ~20 superstars). Drives the trophy strip
  // and the "MVPs/rings/All-Stars" tiles below the radar chart.
  accolades?: Partial<PlayerAccolades> | null;
  indexProvenance?: PlayerIndexProvenance;
}

type PlayerSlots = [PlayerData | null, PlayerData | null, PlayerData | null];
type PlayerIds = [string | null, string | null, string | null];
type LinkPhase = "idle" | "loading" | "slow" | "error";
const LINK_LOOKUP_WAIT_MS = 30_000;
type PlayerLookup = {
  controller: AbortController;
  promise: Promise<PlayerData | null>;
  timer?: ReturnType<typeof setTimeout>;
  slow?: boolean;
};
const comparisonPlayerId = (player: PlayerData) => player.iconicId ?? String(player.personId);
const matchesComparisonPlayerId = (player: PlayerData, id: string) => {
  const { personId, isIconicSeason, seasonYear, season } = player;
  if (!Number.isSafeInteger(personId) || comparisonPlayerId(player) !== id) return false;
  if (!id.includes("-")) return !isIconicSeason && String(personId) === id;
  // The composite key, player, and actual stats period must all agree.
  return isIconicSeason === true && typeof seasonYear === "number"
    && `${personId}-${seasonYear}` === id
    && season === `${seasonYear}-${String((seasonYear + 1) % 100).padStart(2, "0")}`;
};
const comparisonIds = (query: string): PlayerIds => {
  const params = new URLSearchParams(query);
  return [params.get("p1"), params.get("p2"), params.get("p3")];
};
const comparisonQuery = (ids: PlayerIds) => {
  const params = new URLSearchParams();
  ids.forEach((id, index) => { if (id) params.set(`p${index + 1}`, id); });
  return params.toString();
};

const COMPARE_STATS = [
  { key: "pts", label: "PPG", color: "text-accent", barColor: "var(--accent)" },
  { key: "reb", label: "RPG", color: "text-success", barColor: "var(--success)" },
  { key: "ast", label: "APG", color: "text-accent", barColor: "#60a5fa" },
] as const;

export function comparisonSourceLabel(player: PlayerData, isZh: boolean): string {
  if (player.isIconicSeason) return isZh ? `${player.season ?? "赛季未注明"} · 人工整理的单赛季数据` : `${player.season ?? "season unspecified"} · curated single-season stats`;
  if (player.isLegend) return isZh ? "人工整理的生涯场均" : "Curated career averages";
  return player.indexProvenance
    ? playerIndexLabel(player.indexProvenance, isZh ? "zh" : "en")
    : (isZh ? "来源信息暂不可用" : "Source information unavailable");
}

/** Career averages compare with career averages; season stats need the same declared season. */
export function comparisonPeriodsCompatible(players: readonly PlayerData[]): boolean {
  if (players.length < 2) return false;
  const periods = players.map(player => player.isIconicSeason
    ? (player.season ? `season:${player.season}` : null)
    : player.isLegend ? "career"
    : (player.indexProvenance?.season ? `season:${player.indexProvenance.season}` : null));
  return periods[0] !== null && periods.every(period => period === periods[0]);
}

function SourceLabel({ player, isZh }: { player: PlayerData; isZh: boolean }) {
  return <p className="text-[10px] text-text-secondary mt-1">{comparisonSourceLabel(player, isZh)}</p>;
}

function honorsSourceLabel(isZh: boolean): string {
  return isZh ? "人工整理 · 截至 2025-26 赛季开始 · — 表示未知" : "Curated · as of the start of 2025-26 · — means unknown";
}

// Only complete pairs become radar axes. Real zero remains a known value.
export function buildRadarStats(p1: PlayerData, p2: PlayerData, mode: "RS" | "PO") {
  const axes: { label: string; home: number; away: number; max: number }[] = [];
  const push = (label: string, a: CompareStat, b: CompareStat) => {
    const pair = compareStatPair(a, b);
    if (pair) axes.push({ label, home: pair.a, away: pair.b, max: pair.max });
  };
  if (mode === "PO") {
    push("PPG", p1.playoffPpg, p2.playoffPpg);
    push("RPG", p1.playoffRpg, p2.playoffRpg);
    push("APG", p1.playoffApg, p2.playoffApg);
  } else {
    push("PPG", p1.pts, p2.pts);
    push("RPG", p1.reb, p2.reb);
    push("APG", p1.ast, p2.ast);
    push("SPG", p1.spg, p2.spg);
    push("BPG", p1.bpg, p2.bpg);
  }
  return axes;
}

// 3-way compact comparison block — three player cards stacked horizontally,
// each with headshot + name + key stats. Highlight columns where a player
// has the highest value across all three.
type CompareTranslations = {
  comparePage: { samePosition: string; statsComparison: string };
  common: { vs: string };
};
export function ThreeWayCompare({ p1, p2, p3, isZh, t }: { p1: PlayerData; p2: PlayerData; p3: PlayerData; isZh: boolean; t: CompareTranslations }) {
  void t;
  const playersArr = [p1, p2, p3];
  const leaderIdx = uniqueStatLeader;
  const statRows: { label: string; values: CompareStat[]; fmt?: (v: number) => string }[] = [
    { label: "PPG", values: [p1.pts, p2.pts, p3.pts], fmt: (v) => v.toFixed(1) },
    { label: "RPG", values: [p1.reb, p2.reb, p3.reb], fmt: (v) => v.toFixed(1) },
    { label: "APG", values: [p1.ast, p2.ast, p3.ast], fmt: (v) => v.toFixed(1) },
  ];
  const optionalRows = [
    { key: "spg", label: "SPG", percent: false },
    { key: "bpg", label: "BPG", percent: false },
    { key: "fgPct", label: "FG%", percent: true },
    { key: "tpPct", label: "3P%", percent: true },
    { key: "ftPct", label: "FT%", percent: true },
  ] as const;
  for (const { key, label, percent } of optionalRows) {
    const values = playersArr.map(player => player[key]);
    if (values.some(value => value !== undefined)) {
      statRows.push({ label, values, fmt: value => percent ? `${(value * 100).toFixed(1)}%` : value.toFixed(1) });
    }
  }

  // Tally categorical wins (highlight whoever leads the most rows)
  const wins = [0, 0, 0];
  for (const row of statRows) {
    const idx = leaderIdx(row.values);
    if (idx >= 0) wins[idx]++;
  }
  const completeComparison = statRows.every(row => row.values.every(isCompareStat));
  const samePeriod = comparisonPeriodsCompatible(playersArr);
  const overallLeader = completeComparison && samePeriod ? leaderIdx(wins) : -1;

  const accRows: { label: string; key: keyof PlayerAccolades }[] = [
    { label: isZh ? "总冠军" : "Rings", key: "championships" },
    { label: "MVP", key: "mvps" },
    { label: "FMVP", key: "finalsMvps" },
    { label: isZh ? "全明星" : "All-Star", key: "allStars" },
    { label: "All-NBA", key: "allNba" },
  ];

  return (
    <div className="glass-tile overflow-hidden">
      <div className="grid grid-cols-3 gap-px bg-border">
        {playersArr.map((p, i) => (
          <div key={i} className={`bg-bg-card p-4 flex flex-col items-center text-center ${overallLeader === i ? "ring-1 ring-accent-amber/40" : ""}`}>
            <div className="w-16 h-16 rounded-full overflow-hidden bg-bg-secondary mb-2">
              <Image src={playerHeadshotUrl(p.personId, "260x190")} alt={`${p.firstName} ${p.lastName}`} width={64} height={64} unoptimized className="w-full h-full object-cover object-top" />
            </div>
            <p className="font-bold text-text-primary text-sm truncate w-full">{p.firstName} {p.lastName}</p>
            {p.isIconicSeason ? (
              <span className="text-[9px] font-mono tabular-nums px-1.5 py-0.5 rounded mt-1 bg-accent/15 text-accent">{p.season}</span>
            ) : p.isLegend ? (
              <span className="text-[9px] font-mono uppercase tracking-[0.15em] px-1.5 py-0.5 rounded-full mt-1 bg-accent-amber/15 text-accent-amber">{isZh ? "传奇" : "Legend"}</span>
            ) : null}
            <p className="text-[10px] text-text-secondary mt-1">{p.teamAbbr}</p>
            <SourceLabel player={p} isZh={isZh} />
          </div>
        ))}
      </div>

      {/* Stat rows */}
      <div className="divide-y divide-border/40">
        {statRows.map((row) => {
          const idx = samePeriod ? leaderIdx(row.values) : -1;
          return (
            <div key={row.label} className="grid grid-cols-[auto_1fr_1fr_1fr] items-center gap-2 px-4 py-2.5">
              <span className="text-[10px] font-mono uppercase tracking-[0.15em] text-text-secondary w-12">{row.label}</span>
              {row.values.map((v, i) => {
                const fmt = row.fmt ?? ((x: number) => String(x));
                const isLeader = idx === i;
                return (
                  <span key={i} className={`text-center text-sm font-mono tabular-nums ${isLeader ? "text-accent-amber font-bold" : "text-text-primary"}`}>
                    {isCompareStat(v) ? fmt(v) : "—"}
                  </span>
                );
              })}
            </div>
          );
        })}
      </div>

      {/* Accolades row */}
      {(p1.accolades || p2.accolades || p3.accolades) && (
        <div className="border-t border-border bg-bg-secondary/20">
          <p className="text-[9px] font-mono uppercase tracking-[0.25em] text-text-secondary/60 px-4 pt-3">
            / {isZh ? "生涯成就" : "Career Accolades"}
          </p>
          <p className="text-[9px] text-text-secondary px-4 mt-1">{honorsSourceLabel(isZh)}</p>
          <div className="divide-y divide-border/40 mt-1">
            {accRows.map((acc) => {
              const vals = [p1.accolades?.[acc.key], p2.accolades?.[acc.key], p3.accolades?.[acc.key]];
              const idx = leaderIdx(vals);
              return (
                <div key={acc.key} className="grid grid-cols-[auto_1fr_1fr_1fr] items-center gap-2 px-4 py-2">
                  <span className="text-[10px] font-mono uppercase tracking-[0.15em] text-text-secondary w-16">{acc.label}</span>
                  {vals.map((v, i) => (
                    <span key={i} className={`text-center text-sm font-light font-mono tabular-nums ${idx === i ? "text-accent-amber font-bold" : "text-text-primary"}`}>
                      {displayCompareStat(v)}
                    </span>
                  ))}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Overall verdict */}
      <div className="px-4 py-3 bg-bg-secondary/40 border-t border-border text-center">
        {overallLeader >= 0 ? (
          <p className="text-sm">
            <span className="text-accent-amber font-bold">
              {playersArr[overallLeader].firstName} {playersArr[overallLeader].lastName}
            </span>
            <span className="text-text-secondary"> {isZh ? `统治 ${wins[overallLeader]}/${statRows.length} 项数据` : `leads ${wins[overallLeader]}/${statRows.length} categories`}</span>
          </p>
        ) : (
          <p className="text-sm text-text-secondary">
            {!completeComparison
              ? (isZh ? "数据不完整，无法判定整体领先者" : "Incomplete stats: overall comparison unavailable")
              : !samePeriod
                ? (isZh ? "数据时期不同或未知，无法判定整体领先者" : "Different or unknown periods: overall comparison unavailable")
                : (isZh ? "数据各有千秋——平分秋色" : "Each holds their own")}
          </p>
        )}
      </div>
    </div>
  );
}

// FG% / 3P% / FT% row triplet. Each line shows the two raw percentages
// flanking a small bar where the winner side is amber.
export function ShootingSplits({ p1, p2, isZh }: { p1: PlayerData; p2: PlayerData; isZh: boolean }) {
  const samePeriod = comparisonPeriodsCompatible([p1, p2]);
  const rows: { label: string; v1: CompareStat; v2: CompareStat }[] = [
    { label: "FG%", v1: p1.fgPct, v2: p2.fgPct },
    { label: "3P%", v1: p1.tpPct, v2: p2.tpPct },
    { label: "FT%", v1: p1.ftPct, v2: p2.ftPct },
  ].filter((r) => r.v1 !== undefined || r.v2 !== undefined);
  if (rows.length === 0) return null;

  return (
    <div className="pt-4 mt-2 border-t border-border space-y-2.5">
      <p className="text-[9px] font-mono uppercase tracking-[0.25em] text-text-secondary/60">
        / {isZh ? "投篮分布" : "Shooting splits"}
      </p>
      {rows.map((r) => {
        const pair = compareStatPair(r.v1, r.v2);
        const fmt = (v: CompareStat) => isCompareStat(v) ? `${(v * 100).toFixed(1)}%` : "—";
        return (
          <div key={r.label}>
            <div className="flex items-center justify-between mb-1 text-xs font-mono tabular-nums">
              <span className={samePeriod && pair?.winner === 0 ? "text-accent-amber font-semibold" : "text-text-secondary"}>{fmt(r.v1)}</span>
              <span className="text-text-secondary uppercase tracking-[0.15em]">{r.label}</span>
              <span className={samePeriod && pair?.winner === 1 ? "text-accent-amber font-semibold" : "text-text-secondary"}>{fmt(r.v2)}</span>
            </div>
            {pair && (
              <div className="flex gap-1 h-1.5">
                <div className="flex-1 flex justify-end">
                  <div className={`h-full rounded-l-full ${samePeriod && pair.winner === 0 ? "bg-accent-amber/70" : "bg-accent/30"}`} style={{ width: `${pair.ratioA * 100}%` }} />
                </div>
                <div className="flex-1">
                  <div className={`h-full rounded-r-full ${samePeriod && pair.winner === 1 ? "bg-accent-amber/70" : "bg-success/30"}`} style={{ width: `${pair.ratioB * 100}%` }} />
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// Vertical column rendering 1-3 style chips. Empty when the entry has none.
function StyleTagsCol({ styles, isZh }: { styles?: PlayStyle[]; isZh: boolean }) {
  if (!styles || styles.length === 0) {
    return <div className="bg-bg-card p-3" />;
  }
  return (
    <div className="bg-bg-card p-3 flex flex-wrap gap-1.5 items-center justify-center">
      {styles.map((s) => {
        const label = PLAY_STYLE_LABEL[s];
        return (
          <span
            key={s}
            className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-accent/10 text-accent border border-accent/20"
          >
            {isZh ? label.zh : label.en}
          </span>
        );
      })}
    </div>
  );
}

// Era-context strip: player PPG alongside the exact-season league team benchmark.
// Shows for each iconic-season player on their own side; falls back to
// no benchmark when league data is not available for that exact year.
export function EraContext({ p1, p2, isZh }: { p1: PlayerData; p2: PlayerData; isZh: boolean }) {
  const renderSide = (p: PlayerData) => {
    if (p.seasonYear === undefined) return null;
    const era = getLeagueEra(p.seasonYear);
    // The shared lookup may return a nearby year; do not silently substitute it.
    if (!era || era.year !== p.seasonYear) return null;
    return (
      <div className="bg-bg-card p-3 text-[11px] text-text-secondary leading-relaxed">
        <div className="font-mono tabular-nums">
          <span className="text-accent-amber">{displayCompareStat(p.pts, 1)}</span>
          <span className="text-text-secondary/60"> PPG</span>
          <span className="text-text-secondary/40 mx-1.5">·</span>
          <span className="text-text-secondary">
            {isZh ? "联盟球队场均得分" : "League team PPG"}: {era.ppg.toFixed(1)}
          </span>
        </div>
        <div className="text-[10px] mt-1">
          {isZh
            ? `人工整理的联盟基准 · ${era.season} · 节奏 ${era.pace.toFixed(1)} 回合/48分钟`
            : `Curated league benchmark · ${era.season} · pace ${era.pace.toFixed(1)} poss/48 min`}
        </div>
      </div>
    );
  };
  const side1 = renderSide(p1);
  const side2 = renderSide(p2);
  if (!side1 && !side2) return null;
  return (
    <div className="grid grid-cols-2 gap-px bg-border/40 border-b border-border">
      {side1 ?? <div className="bg-bg-card p-3" />}
      {side2 ?? <div className="bg-bg-card p-3" />}
    </div>
  );
}

// One accolade tile: label, both values, mini comparison bar. Winner side
// gets the accent-amber treatment; ties show in neutral text.
export function AccoladeTile({ label, v1, v2 }: { label: string; v1: CompareStat; v2: CompareStat }) {
  const pair = compareStatPair(v1, v2);
  const winner1 = pair?.winner === 0;
  const winner2 = pair?.winner === 1;
  return (
    <div className="glass-tile p-3 text-center">
      <p className="text-[9px] font-mono uppercase tracking-[0.25em] text-text-secondary/60">{label}</p>
      <div className="flex items-baseline justify-center gap-2 mt-1">
        <span className={`text-lg font-light font-mono tabular-nums ${winner1 ? "text-accent-amber" : "text-text-primary"}`}>
          {displayCompareStat(v1)}
        </span>
        <span className="text-[9px] text-text-secondary/40">vs</span>
        <span className={`text-lg font-light font-mono tabular-nums ${winner2 ? "text-accent-amber" : "text-text-primary"}`}>
          {displayCompareStat(v2)}
        </span>
      </div>
      {pair && (
        <div className="flex gap-0.5 mt-1.5 h-1">
          <div className="flex-1 flex justify-end">
            <div className={`h-full rounded-l-full ${winner1 ? "bg-accent-amber" : "bg-accent/40"}`} style={{ width: `${pair.ratioA * 100}%` }} />
          </div>
          <div className="flex-1">
            <div className={`h-full rounded-r-full ${winner2 ? "bg-accent-amber" : "bg-success/40"}`} style={{ width: `${pair.ratioB * 100}%` }} />
          </div>
        </div>
      )}
    </div>
  );
}

// Trophy strip for iconic-season cards. Only the flags set on the entry
// render — the dataset already filters this per season (e.g. 2018 Harden
// gets MVP + ScoringTitle, no champion).
function TrophyRow({ p }: { p: PlayerData }) {
  const items: { label: string; tone: string }[] = [];
  if (p.mvp) items.push({ label: "MVP", tone: "bg-accent-amber/15 text-accent-amber border-accent-amber/30" });
  if (p.finalsMvp) items.push({ label: "FMVP", tone: "bg-accent-amber/15 text-accent-amber border-accent-amber/30" });
  if (p.champion) items.push({ label: "🏆", tone: "bg-success/15 text-success border-success/30" });
  if (p.dpoy) items.push({ label: "DPOY", tone: "bg-accent/15 text-accent border-accent/30" });
  if (p.scoringTitle) items.push({ label: "Scoring", tone: "bg-danger/10 text-danger border-danger/30" });
  if (items.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center justify-center gap-1 mt-2">
      {items.map((it) => (
        <span
          key={it.label}
          className={`text-[9px] font-mono uppercase tracking-[0.15em] px-1.5 py-0.5 rounded border ${it.tone}`}
        >
          {it.label}
        </span>
      ))}
    </div>
  );
}

function isPickerRow(value: unknown): value is PlayerData {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (!Number.isSafeInteger(row.personId) || (row.personId as number) <= 0 ||
      typeof row.firstName !== "string" || !row.firstName.trim() || typeof row.lastName !== "string") return false;
  const strings = ["position", "story", "storyZh", "season"];
  const nullableStrings = ["teamAbbr", "teamName", "teamCity", "jersey"];
  if (nullableStrings.some(key => row[key] != null && typeof row[key] !== "string")) return false;
  if (strings.some(key => row[key] !== undefined && typeof row[key] !== "string")) return false;
  const flags = ["isLegend", "isIconicSeason", "mvp", "champion", "finalsMvp", "dpoy", "scoringTitle"];
  if (flags.some(key => row[key] !== undefined && typeof row[key] !== "boolean")) return false;
  const stats = ["pts", "reb", "ast", "spg", "bpg", "fgPct", "tpPct", "ftPct", "playoffPpg", "playoffRpg", "playoffApg", "playoffGp"];
  if (stats.some(key => row[key] != null && !isCompareStat(row[key]))) return false;
  if (row.seasonYear !== undefined && !Number.isSafeInteger(row.seasonYear)) return false;
  if (row.styles !== undefined && (!Array.isArray(row.styles) ||
      !row.styles.every(style => typeof style === "string" && Object.hasOwn(PLAY_STYLE_LABEL, style)))) return false;
  if (row.accolades != null && (typeof row.accolades !== "object" || Array.isArray(row.accolades) ||
      !Object.values(row.accolades).every(stat => stat == null || isCompareStat(stat)))) return false;
  if (row.indexProvenance !== undefined) {
    if (!row.indexProvenance || typeof row.indexProvenance !== "object" || Array.isArray(row.indexProvenance)) return false;
    const index = row.indexProvenance as Record<string, unknown>;
    if ((index.source !== "nba-cdn" && index.source !== "bundled-archive") || typeof index.stale !== "boolean" ||
        (index.season !== null && typeof index.season !== "string") ||
        (index.retrievedAt !== null && typeof index.retrievedAt !== "string")) return false;
  }
  if (row.isIconicSeason === true) {
    const year = row.seasonYear;
    return typeof year === "number" && row.iconicId === `${row.personId}-${year}` &&
      row.season === `${year}-${String((year + 1) % 100).padStart(2, "0")}`;
  }
  return row.iconicId === undefined;
}

type PickerSearchPhase = "idle" | "loading" | "ready" | "empty" | "error";

function useDebouncedSearch(query: string, setResults: (r: PlayerData[]) => void, enabled = true) {
  const active = enabled && query.length >= 2;
  const [draft, setDraft] = useState({ query, active, attempt: 0 });
  const sameDraft = draft.query === query && draft.active === active;
  const attempt = sameDraft ? draft.attempt : draft.attempt + 1;
  if (!sameDraft) setDraft({ query, active, attempt });
  const [response, setResponse] = useState<{ query: string; attempt: number; phase: PickerSearchPhase } | null>(null);
  const retried = useRef<typeof response>(null);
  const phase = !active ? "idle" : response?.query === query && response.attempt === attempt ? response.phase : "loading";
  const retry = () => {
    if (phase !== "error" || !response || retried.current === response) return;
    retried.current = response;
    setResults([]);
    setDraft({ query, active, attempt: attempt + 1 });
  };
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(query)}&context=1`, { signal });
        if (!res.ok) throw new Error("Player search unavailable");
        const json = await res.json();
        if (!Array.isArray(json?.data) || !json.data.every(isPickerRow)) throw new Error("Invalid player search response");
        if (!signal.aborted) {
          setResults(json.data);
          setResponse({ query, attempt, phase: json.data.length ? "ready" : "empty" });
        }
      } catch {
        if (!signal.aborted) {
          setResults([]);
          setResponse({ query, attempt, phase: "error" });
        }
      }
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [active, query, setResults, attempt]);
  return { phase, retry };
}

// Search input + results dropdown shared by all three player slots.
// `compact` is the deliberate smaller styling for the optional 3rd slot;
// `onClear` renders the inline Remove button (3rd slot only).
const LINK_READING_KEYS = new Set(["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown"]);

// Only observe explicit reading input while the link action retains focus,
// not scroll events: Tab itself can make the browser scroll the document.
function watchLinkReading(target: HTMLElement, moved: () => void, blurred?: () => void) {
  const doc = target.ownerDocument;
  function note(event: Event) {
    if (!event.isTrusted || event.defaultPrevented || doc.activeElement !== target) return;
    if (event.type === "keydown") {
      const key = event as KeyboardEvent;
      if (key.isComposing || !LINK_READING_KEYS.has(key.key)) return;
    } else if (event.type === "wheel") {
      const wheel = event as WheelEvent;
      if (wheel.ctrlKey || (!wheel.deltaX && !wheel.deltaY)) return;
    }
    moved();
  }
  function stop() {
    doc.removeEventListener("wheel", note, true);
    doc.removeEventListener("touchmove", note, true);
    doc.removeEventListener("keydown", note);
    target.removeEventListener("blur", leave);
  }
  function leave() {
    stop();
    blurred?.();
  }
  doc.addEventListener("wheel", note, { capture: true, passive: true });
  doc.addEventListener("touchmove", note, { capture: true, passive: true });
  doc.addEventListener("keydown", note);
  target.addEventListener("blur", leave, { once: true });
  return stop;
}

type LinkReading = { button: HTMLButtonElement; moved: boolean; stop: () => void };

function revealFocusedRing(target: HTMLElement) {
  const doc = target.ownerDocument;
  const view = doc.defaultView;
  if (!view || doc.activeElement !== target || !target.matches(":focus-visible")) return;
  const viewport = view.visualViewport;
  let top = viewport?.offsetTop ?? 0;
  let bottom = top + (viewport?.height ?? view.innerHeight);
  const rect = target.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const center = rect.left + rect.width / 2;
  const header = doc.querySelector('nav[aria-label="Main navigation"]')?.getBoundingClientRect();
  const footer = doc.querySelector('nav[aria-label="Mobile navigation"]')?.getBoundingClientRect();
  if (header && header.left <= center && header.right >= center && header.top <= top && header.bottom > top) {
    top = header.bottom;
  }
  if (footer && footer.left <= center && footer.right >= center && footer.bottom >= bottom && footer.top < bottom) {
    bottom = footer.top;
  }
  const style = view.getComputedStyle(target);
  const ring = Math.max(0, (parseFloat(style.outlineWidth) || 0) + (parseFloat(style.outlineOffset) || 0));
  if (rect.height + 2 * ring > bottom - top) return;
  const delta = rect.top - ring < top ? Math.floor(rect.top - ring - top)
    : rect.bottom + ring > bottom ? Math.ceil(rect.bottom + ring - bottom) : 0;
  if (delta) view.scrollBy({ top: delta, behavior: "instant" });
}

// Native Tab can scroll just the border box into view. For the linked
// retry flow, reveal the complete focus ring without moving a clear target.
function revealLinkFocus(target: HTMLElement | null, cancelled?: () => boolean) {
  const doc = target?.ownerDocument;
  const view = doc?.defaultView;
  if (!target || !doc || !view) return;
  let movedOrBlurred = false;
  const cancelFrame = () => { movedOrBlurred = true; };
  const stop = cancelled ? undefined : watchLinkReading(target, cancelFrame, cancelFrame);
  view.requestAnimationFrame(() => {
    stop?.();
    if (movedOrBlurred || cancelled?.()) return;
    revealFocusedRing(target);
  });
}

// Restoration, event replay and IME commit signals are not fresh name edits.
const EARLY_PAIR_EDITS = new Set([
  "insertText", "insertFromPaste", "insertFromDrop", "deleteContentBackward",
  "deleteContentForward", "deleteByCut", "deleteWordBackward", "deleteWordForward",
  "deleteSoftLineBackward", "deleteSoftLineForward", "historyUndo", "historyRedo",
]);

function compareEnterKey(event: { key: string; code: string }) {
  return event.key === "Enter" || event.code === "Enter" || event.code === "NumpadEnter";
}

function compareImeSelectionKey(event: { key: string; code: string }) {
  if (event.code && event.code !== "Unidentified" && event.code !== "Process") return event.code;
  return event.key.length === 1 ? event.key : null;
}

function compareImeCandidateKey(event: Pick<KeyboardEvent, "key" | "code" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
  const { key, code } = event;
  if (code === "Space") return key === " " || key === "Spacebar" || key === "Process";
  const digit = /^(?:Digit|Numpad)([0-9])$/.exec(code)?.[1];
  return digit !== undefined && (key === digit || key === "Process");
}

function PlayerSearchBox({ player, query, results, preferredPlayerId, placeholder, isZh, compact, onQuery, onPick, onClear, earlyDraft = null, onEarlyDraft, acceptEarlyDraft, earlyLinkLocked, searchPhase = "idle", onRetry, linkPhase = "idle", linkSlot, onLinkRetry }: {
  player: PlayerData | null;
  query: string;
  results: PlayerData[];
  preferredPlayerId?: number | null;
  placeholder: string;
  isZh: boolean;
  compact?: boolean;
  earlyDraft?: string | null;
  onEarlyDraft?: (value: string) => void;
  acceptEarlyDraft?: boolean;
  earlyLinkLocked?: boolean;
  searchPhase?: PickerSearchPhase;
  onRetry?: () => void;
  linkPhase?: LinkPhase;
  linkSlot?: number;
  onLinkRetry?: () => void;
  onQuery: (q: string) => void;
  onPick: (p: PlayerData) => void;
  onClear?: () => void;
}) {
  const listId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const attachment = useRef({
    since: null as number | null, rendered: null as string | null, observed: "",
    composing: false, composeRelease: false, enterDown: false,
    selectionKeys: new Map<string, boolean>(), selectionReleased: false, selectionUnknown: false,
  });
  const linkReadingRef = useRef<LinkReading | null>(null);
  const [dismissedQuery, setDismissedQuery] = useState<string | null>(null);
  const [highlight, setHighlight] = useState<{ query: string; results: PlayerData[]; preferredIndex: number; index: number } | null>(null);
  // Dismiss the draft, rather than its current result array: a response that
  // arrives after Escape/outside click must not reopen the same suggestions.
  // A new preset query still opens automatically, as it did before.
  const fieldText = player ? `${player.firstName} ${player.lastName}` : earlyDraft ?? query;
  const earlyReady = earlyDraft !== null && earlyDraft.length >= 2;
  const earlyNotice = isZh ? "还没搜索。按回车或点搜索草稿。" : "Not searched yet. Press Enter or choose Search draft.";
  const isOpen = earlyDraft === null && !player && query.length >= 2 && results.length > 0 && dismissedQuery !== query;
  const hasDraft = !player && query.length >= 2;
  const keepEarlySpace = acceptEarlyDraft || !!earlyDraft;
  const displayPhase = earlyDraft === null && hasDraft && !results.length && dismissedQuery !== query ? searchPhase : "idle";
  const retryVisible = displayPhase === "error" && !!onRetry;
  const linked = !player && !query && earlyDraft === null && (earlyLinkLocked || linkPhase !== "idle");
  const linkFailed = linkPhase === "error";
  const linkSlow = linkPhase === "slow";
  const linkRetryVisible = linked && (linkFailed || linkSlow) && !!onLinkRetry;
  // Leave the right side of the third slot for its separate Remove action.
  // A repeat tap as a link resolves should never land on that action.
  const retryOnLeft = !!onClear;
  const linkNotice = !linked ? "" : isZh
    ? (linkFailed ? `第 ${linkSlot} 位球员暂未载入。` : linkSlow ? `仍在载入第 ${linkSlot} 位球员…` : `正在载入第 ${linkSlot} 位球员…`)
    : (linkFailed ? `Player ${linkSlot} has not loaded yet.` : linkSlow ? `Still loading player ${linkSlot}…` : `Loading player ${linkSlot}…`);
  const endLinkReading = useCallback((button: HTMLButtonElement) => {
    const reading = linkReadingRef.current;
    if (reading?.button !== button) return false;
    linkReadingRef.current = null;
    reading.stop();
    return reading.moved;
  }, []);
  function beginLinkReading(button: HTMLButtonElement) {
    if (!button.matches(":focus-visible")) return;
    const reading: LinkReading = {
      button, moved: false, stop: watchLinkReading(button, () => { reading.moved = true; }),
    };
    linkReadingRef.current?.stop();
    linkReadingRef.current = reading;
    revealLinkFocus(button, () => reading.moved || linkReadingRef.current !== reading);
  }

  // If a response removes the focused action, keep focus in that picker.
  // Neither an unmounted picker nor a user who moved on should regain focus.
  const linkRetryRef = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => {
      const doc = button.ownerDocument;
      const moved = endLinkReading(button);
      if (doc.activeElement !== button) return;
      const keyboard = button.matches(":focus-visible");
      queueMicrotask(() => {
        if (inputRef.current?.isConnected && doc.activeElement === doc.body) {
          const input = inputRef.current;
          input.focus({ preventScroll: true });
          if (keyboard && !moved) revealLinkFocus(input);
        }
      });
    };
  }, [endLinkReading]);
  function retryLink(keyboard: boolean) {
    if (!linkRetryVisible) return;
    const moved = linkReadingRef.current?.moved;
    inputRef.current?.focus({ preventScroll: true });
    if (keyboard && !moved) revealLinkFocus(inputRef.current);
    onLinkRetry?.();
  }
  const messages = {
    loading: isZh ? "正在搜索球员…" : "Searching for players…",
    empty: isZh ? "没有匹配的球员，请尝试其他姓名。" : "No players found. Try another name.",
    error: isZh ? "暂时无法搜索，姓名已保留。" : "Could not search. Your input was kept.",
  };
  const notice = displayPhase === "loading" || displayPhase === "empty" || displayPhase === "error" ? messages[displayPhase] : "";

  useLayoutEffect(() => {
    const field = inputRef.current;
    if (!onEarlyDraft || !field) return;
    const state = attachment.current;
    if (state.since === null) {
      state.since = new Event("input").timeStamp;
      state.rendered = fieldText;
      if (acceptEarlyDraft && field.value !== fieldText) {
        state.observed = field.value;
        onEarlyDraft(field.value);
        return;
      }
    } else if (state.rendered === fieldText) {
      return;
    }
    // Sync only model changes, not the native value/selection we just adopted.
    state.rendered = fieldText;
    state.observed = fieldText;
    if (field.value !== fieldText) field.value = fieldText;
    if (earlyDraft === null) {
      state.composing = false;
      state.composeRelease = false;
      state.enterDown = false;
      state.selectionKeys.clear();
      state.selectionReleased = false;
      state.selectionUnknown = false;
    }
  }, [acceptEarlyDraft, earlyDraft, fieldText, onEarlyDraft]);

  function currentEdit(event: Event) {
    const since = attachment.current.since;
    return event.isTrusted && since !== null && event.timeStamp >= since;
  }
  function confirmEarly(event: Event) {
    const field = inputRef.current;
    const state = attachment.current;
    if (!onEarlyDraft || !currentEdit(event) || state.composing ||
        earlyDraft === null || !earlyReady || !field) return;
    if (field.value !== earlyDraft) {
      // A late native replacement is another draft, not the one announced.
      state.observed = field.value;
      onEarlyDraft(field.value);
      return;
    }
    state.composeRelease = false;
    field.focus({ preventScroll: true });
    onQuery(earlyDraft);
  }
  function retrySearch() {
    if (!retryVisible) return;
    inputRef.current?.focus();
    onRetry?.();
  }
  // Raise only the plain ID explicitly requested by this preset. Keep the
  // returned record (including its provenance) and every other row in order.
  const preferredIndex = preferredPlayerId == null ? -1 : results.findIndex(
    row => row.personId === preferredPlayerId && !row.iconicId && !row.isIconicSeason,
  );
  const options = preferredIndex > 0
    ? [results[preferredIndex], ...results.slice(0, preferredIndex), ...results.slice(preferredIndex + 1)]
    : results;
  const activeIndex = isOpen && highlight?.query === query && highlight.results === results &&
    highlight.preferredIndex === preferredIndex ? highlight.index : -1;
  const optionId = (index: number) => `${listId}-${comparisonPlayerId(options[index])}`;
  const dismiss = useCallback(() => {
    setDismissedQuery(query);
    setHighlight(null);
  }, [query]);
  const pickPlayer = (selected: PlayerData) => {
    const native = inputRef.current?.value;
    if (onEarlyDraft && typeof native === "string" && native !== fieldText) return;
    dismiss();
    onPick(selected);
  };

  useEffect(() => {
    const outsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) dismiss();
    };
    document.addEventListener("pointerdown", outsidePointer);
    return () => document.removeEventListener("pointerdown", outsidePointer);
  }, [dismiss]);

  useEffect(() => {
    if (activeIndex >= 0) {
      listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex]);

  return (
    <div ref={rootRef}
      className={acceptEarlyDraft || earlyDraft
        ? "relative grid grid-cols-[minmax(0,1fr)_auto]" : "relative grid grid-cols-1"}
      onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) dismiss();
    }}>
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-label={placeholder}
        aria-autocomplete="list"
        aria-describedby={earlyReady ? `${listId}-early-status` : notice ? `${listId}-status` : linkNotice ? `${listId}-link-status` : undefined}
        aria-expanded={isOpen}
        aria-controls={isOpen ? listId : undefined}
        aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
        autoComplete="off"
        {...onEarlyDraft ? { defaultValue: fieldText } : { value: fieldText }}
        readOnly={earlyLinkLocked}
        onCompositionStart={event => {
          if (!onEarlyDraft || !currentEdit(event.nativeEvent)) return;
          const state = attachment.current;
          state.composing = true;
          state.selectionReleased = false;
        }}
        onCompositionEnd={event => {
          if (!onEarlyDraft || !currentEdit(event.nativeEvent)) return;
          const state = attachment.current;
          state.composing = false;
          state.composeRelease = state.enterDown || !!state.selectionKeys.size || state.selectionUnknown || !state.selectionReleased;
        }}
        onKeyUp={event => {
          if (!onEarlyDraft || !currentEdit(event.nativeEvent)) return;
          const state = attachment.current;
          const stillComposing = event.nativeEvent.isComposing || event.keyCode === 229 || event.key === "Process";
          if (compareEnterKey(event)) {
            if (!state.enterDown) return;
            state.enterDown = false;
            if (stillComposing || state.selectionKeys.size) return;
            // A new non-composing Enter cycle can release an uncertain end
            // even if Chromium did not dispatch a trusted compositionend.
            state.composing = false;
            state.composeRelease = false;
            state.selectionUnknown = false;
          } else {
            const selection = compareImeSelectionKey(event);
            if (!selection) return;
            const candidate = state.selectionKeys.get(selection);
            state.selectionKeys.delete(selection);
            if (!candidate || !compareImeCandidateKey(event)) return;
            state.selectionReleased = true;
            // Some input methods release the selection key before sending
            // compositionend. Remember the release, not permission to send.
            if (stillComposing) {
              state.composing = true;
              return;
            }
            if (!state.composing && !state.enterDown && !state.selectionKeys.size && !state.selectionUnknown) state.composeRelease = false;
          }
        }}
        onBlur={event => {
          if (!onEarlyDraft || !currentEdit(event.nativeEvent)) return;
          const state = attachment.current;
          // Leaving this input ends its editing scope. A held key still
          // cannot activate after re-entry because native repeats are rejected.
          state.composing = false;
          state.composeRelease = false;
          state.enterDown = false;
          state.selectionKeys.clear();
          state.selectionReleased = false;
          state.selectionUnknown = false;
        }}
        onFocus={() => setDismissedQuery(null)}
        onClick={() => setDismissedQuery(null)}
        onChange={(event) => {
          const field = event.target;
          const state = attachment.current;
          if (onEarlyDraft && (earlyLinkLocked || !currentEdit(event.nativeEvent))) {
            if (state.since !== null && field.value !== state.observed) field.value = state.observed;
            return;
          }
          setDismissedQuery(null);
          setHighlight(null);
          if (onEarlyDraft) {
            state.observed = field.value;
            if (acceptEarlyDraft) {
              onEarlyDraft(field.value);
              return;
            }
            const native = event.nativeEvent as InputEvent;
            const direct = field.ownerDocument.activeElement === field && EARLY_PAIR_EDITS.has(native.inputType);
            const nativeComposition = native.isComposing || native.inputType === "insertCompositionText" ||
              native.inputType === "insertFromComposition" || native.inputType === "deleteCompositionText";
            if (earlyDraft !== null && (state.composing || state.composeRelease || nativeComposition || !direct)) {
              onEarlyDraft(field.value);
              return;
            }
            if (nativeComposition && field.ownerDocument.activeElement === field) {
              onQuery(field.value);
              return;
            }
            if (!direct && !player && !linked) {
              onEarlyDraft(field.value);
              return;
            }
            if (!direct) {
              field.value = state.observed = fieldText;
              return;
            }
          }
          onQuery(field.value);
        }}
        onKeyDown={(event) => {
          const ime = event.nativeEvent.isComposing || event.keyCode === 229 || event.key === "Process";
          if (earlyDraft !== null && onEarlyDraft && currentEdit(event.nativeEvent)) {
            const state = attachment.current;
            if (compareEnterKey(event)) {
              const alreadyDown = state.enterDown;
              state.enterDown = true;
              if (ime || state.composing) state.composeRelease = true;
              if (ime || state.composing || state.composeRelease || alreadyDown || event.repeat || !earlyReady) return;
              event.preventDefault();
              confirmEarly(event.nativeEvent);
              return;
            }
            if (ime || state.composing) {
              state.composeRelease = true;
              state.selectionReleased = false;
              const selection = compareImeSelectionKey(event);
              if (selection) {
                if (!state.selectionKeys.has(selection)) state.selectionKeys.set(selection, compareImeCandidateKey(event));
              } else state.selectionUnknown = true;
            } else if (!state.enterDown && !state.selectionKeys.size && !state.selectionUnknown &&
                       (event.key.length === 1 || event.key === "Backspace" || event.key === "Delete")) {
              state.composeRelease = false;
            }
          }
          if (ime) return;
          if (event.key === "Escape") {
            if (isOpen || notice) { event.preventDefault(); event.stopPropagation(); }
            dismiss();
          } else if (event.key === "Tab") {
            if (!retryVisible || event.shiftKey) dismiss();
          } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !player && query.length >= 2 && results.length > 0) {
            event.preventDefault();
            setDismissedQuery(null);
            const index = event.key === "ArrowDown"
              ? (activeIndex + 1) % results.length
              : (activeIndex < 0 ? results.length - 1 : (activeIndex - 1 + results.length) % results.length);
            setHighlight({ query, results, preferredIndex, index });
          } else if (event.key === "Enter" && activeIndex >= 0) {
            event.preventDefault();
            pickPlayer(options[activeIndex]);
          } else if (event.key === "Enter" && retryVisible && !event.repeat) {
            event.preventDefault();
            retrySearch();
          } else if (event.key === "Enter" && linkRetryVisible && !event.repeat) {
            event.preventDefault();
            retryLink(true);
          }
        }}
        placeholder={linkNotice ? undefined : placeholder}
        className={compact
          ? `peer w-full min-h-11 glass-tile px-4 py-2.5 text-sm text-text-primary placeholder:text-text-secondary/70 focus:outline-none focus:border-accent ${player && onClear ? "pr-24" : ""}`
          : "peer w-full min-h-11 glass-tile px-4 py-3 text-text-primary placeholder:text-text-secondary focus:outline-none focus:border-accent"}
      />
      {/* Reserve this spot in the native input grid before hydration, not in
          the subsequent suggestions area where a fast second tap could pick. */}
      {!earlyReady && (acceptEarlyDraft || earlyDraft) && <span aria-hidden="true"
        className={`col-start-2 row-start-1 ml-1 w-[5.5rem] ${acceptEarlyDraft ? "hidden peer-[:not(:placeholder-shown)]:block" : ""}`} />}
      {earlyReady && <button type="button"
        aria-label={isZh ? `搜索草稿（第 ${linkSlot} 栏）` : `Search draft for player ${linkSlot}`}
        onClick={event => confirmEarly(event.nativeEvent)}
        onKeyDown={event => {
          if ((event.key === "Enter" || event.key === " ") &&
              (event.repeat || event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
        }}
        className="col-start-2 row-start-1 ml-1 min-h-11 w-[5.5rem] rounded-lg px-1 text-sm leading-tight font-semibold text-accent underline underline-offset-4">
        {isZh ? "搜索草稿" : "Search draft"}
      </button>}
      {earlyReady && <span id={`${listId}-early-status`} role="status" className="sr-only">{earlyNotice}</span>}
      {/* Keep the desktop popup's height reserved as soon as a draft starts,
          before results can cover the presets or move their click targets. */}
      {(hasDraft || keepEarlySpace) && <div
        className={`col-span-full mt-2 text-sm text-text-secondary md:min-h-48${acceptEarlyDraft && !earlyDraft && !hasDraft
          ? " hidden peer-[:not(:placeholder-shown)]:block" : ""}`}
        data-compare-draft-feedback>
        <div className="grid grid-cols-1">
          {Object.values(messages).map(message =>
            <span key={message} aria-hidden="true" className="invisible col-start-1 row-start-1">{message}</span>)}
          <p id={`${listId}-status`} role="status" className="col-start-1 row-start-1">{notice}</p>
        </div>
        <div className="mt-1 min-h-11">
          {retryVisible && <button type="button" onClick={retrySearch}
            onKeyDown={event => {
              if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.stopPropagation();
              inputRef.current?.focus();
              dismiss();
            }}
            className="min-h-11 rounded-lg px-2 text-sm font-semibold text-accent underline underline-offset-4">
            {isZh ? "重试搜索" : "Retry search"}
          </button>}
        </div>
      </div>}
      {/* Link status occupies the input row, not a new row. A lookup
          completing between touchstart and touchend must not move other slots. */}
      <p id={`${listId}-link-status`} role="status"
        className={`pointer-events-none absolute inset-y-0 ${linkRetryVisible ? (retryOnLeft ? "left-16 right-4" : "left-4 right-20") : "left-4 right-4"} flex items-center text-sm text-text-secondary`}
        style={{ gridArea: "1 / 1 / 2 / 2" }}>
        {linkNotice}
      </p>
      {linkRetryVisible && <button ref={linkRetryRef} type="button" onClick={event => retryLink(event.detail === 0 && event.currentTarget.matches(":focus-visible"))}
        onFocus={event => beginLinkReading(event.currentTarget)}
        onBlur={event => endLinkReading(event.currentTarget)}
        onKeyDown={event => {
          if (event.key === "Tab" && event.shiftKey) revealLinkFocus(inputRef.current);
          if ((event.key === "Enter" || event.key === " ") &&
              (event.repeat || event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
        }}
        aria-label={isZh ? `重试载入第 ${linkSlot} 位球员` : `Retry loading player ${linkSlot}`}
        className={`absolute ${retryOnLeft ? "left-1" : "right-1"} top-1/2 min-h-11 min-w-11 -translate-y-1/2 rounded-lg px-2 text-sm font-semibold text-accent underline underline-offset-4`}
        style={{ gridArea: "1 / 1 / 2 / 2" }}>
        {isZh ? "重试" : "Retry"}
      </button>}
      {player && onClear && (
        <button
          onClick={onClear}
          aria-label={isZh ? "移除第三人" : "Remove third player"}
          className="absolute right-2 top-1/2 -translate-y-1/2 min-h-11 min-w-11 text-[10px] font-mono uppercase tracking-[0.15em] text-text-secondary hover:text-accent px-2 py-1 cursor-pointer"
        >
          {isZh ? "移除" : "Remove"}
        </button>
      )}
      {isOpen && (
        <div
          id={listId}
          ref={listRef}
          role="listbox"
          aria-label={placeholder}
          className="z-50 top-full mt-1 w-full glass-tile shadow-xl max-h-20 md:max-h-48"
          // Stack into the space already reserved for draft feedback and the
          // start of the gap, so a late list can't cover the next control.
          // Keep the taller list when the first two pickers sit side by side.
          // Position against row one (the input), not the reserved feedback row.
          // Unlayered glass-tile relative/hidden rules override Tailwind utilities.
          style={{ position: "absolute", gridRow: "1 / 2", gridColumn: "1 / 2", insetInline: 0, overflowY: "auto" }}
        >
          {options.map((p, index) => (
            <button key={comparisonPlayerId(p)} id={optionId(index)} type="button" role="option"
              aria-selected={index === activeIndex} tabIndex={-1}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => pickPlayer(p)}
              className={`w-full flex items-center gap-2 px-3 py-2 hover:bg-bg-hover text-left text-sm ${index === activeIndex ? "bg-bg-hover" : ""}`}>
              <span className="font-medium max-md:min-w-0 max-md:[overflow-wrap:anywhere]">{p.firstName} {p.lastName}</span>
              {p.isIconicSeason ? (
                <span className="text-[9px] font-mono tabular-nums px-1.5 py-0.5 rounded-full bg-accent/15 text-accent">
                  {p.season}
                </span>
              ) : p.isLegend ? (
                <span className="text-[9px] font-mono uppercase tracking-[0.15em] px-1.5 py-0.5 rounded-full bg-accent-amber/15 text-accent-amber">
                  {isZh ? "传奇" : "Legend"}
                </span>
              ) : null}
              <span className="text-text-secondary text-xs ml-auto">{p.teamAbbr}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default function ComparePage() {
  const { t, locale } = useLocale();
  const isZh = locale === "zh";
  const [query1, setQuery1] = useState("");
  const [query2, setQuery2] = useState("");
  const [results1, setResults1] = useState<PlayerData[]>([]);
  const [results2, setResults2] = useState<PlayerData[]>([]);
  const [player1, setPlayer1] = useState<PlayerData | null>(null);
  const [player2, setPlayer2] = useState<PlayerData | null>(null);
  // Optional 3rd slot — when set, the page collapses the rich radar/era/
  // story sections (designed for pairwise debate) and switches to a
  // compact 3-column tile grid for headline numbers + accolades + pick.
  const [player3, setPlayer3] = useState<PlayerData | null>(null);
  const [query3, setQuery3] = useState("");
  const [editingLinkedThird, setEditingLinkedThird] = useState(false);
  const [results3, setResults3] = useState<PlayerData[]>([]);
  // Toggle the radar chart between regular-season per-game and playoff
  // per-game (only when both selected players carry playoff stats).
  const [radarMode, setRadarMode] = useState<"RS" | "PO">("RS");
  // Reapplying a preset is a fresh search intent, even if its text is unchanged.
  const [presetRevision, setPresetRevision] = useState(0);
  const [preferredPlayers, setPreferredPlayers] = useState<readonly [number | null, number | null]>([null, null]);
  const clearPreferredPlayer = (slot: 0 | 1) => setPreferredPlayers(current =>
    current[slot] === null ? current : slot === 0 ? [null, current[1]] : [current[0], null],
  );
  const activatedPresetRef = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const button = activatedPresetRef.current;
    activatedPresetRef.current = null;
    // The feedback space is committed now, before a reply or later Tab.
    if (button) revealFocusedRing(button);
  }, [presetRevision]);

  const searchParams = useSearchParams();
  const incomingQuery = searchParams.toString();
  const incomingIds = comparisonIds(incomingQuery);
  const attachedQueryRef = useRef<string | null>(null);
  const selectedRef = useRef<PlayerSlots>([player1, player2, player3]);
  const requestedIdsRef = useRef<PlayerIds>([null, null, null]);
  const [linkSlots, setLinkSlots] = useState<{ ids: PlayerIds; failed: ReadonlyMap<string, PlayerLookup> }>(
    { ids: [null, null, null], failed: new Map() },
  );
  const knownPlayersRef = useRef(new Map<string, PlayerData>());
  const lookupsRef = useRef(new Map<string, PlayerLookup>());
  const attemptedIdsRef = useRef(new Map<string, PlayerLookup>());
  const [slowLookups, setSlowLookups] = useState<ReadonlyMap<string, PlayerLookup>>(() => new Map());
  const generationRef = useRef(0);
  const writtenQueryRef = useRef<string | null>(null);
  const { toast } = useToast();
  // Local "who would win" pick — keyed by the comparison pair so swapping
  // players resets the badge. localStorage only; no backend tally.
  const [pick, setPick] = useState<"p1" | "p2" | null>(null);
  const [pickSaved, setPickSaved] = useState(false);
  const [earlyDrafts, setEarlyDrafts] = useState<[string | null, string | null]>([null, null]);
  const [attachmentReady, setAttachmentReady] = useState(false);

  const applyPlayers = useCallback((players: PlayerSlots) => {
    selectedRef.current = players;
    setPlayer1(players[0]); setPlayer2(players[1]); setPlayer3(players[2]);
  }, []);

  const forgetLookup = useCallback((id: string, lookup: PlayerLookup) => {
    clearTimeout(lookup.timer);
    lookupsRef.current.delete(id);
    if (lookup.slow) setSlowLookups(previous => {
      if (previous.get(id) !== lookup) return previous;
      const next = new Map(previous);
      next.delete(id);
      return next;
    });
  }, []);

  // Keep unresolved IDs as well as displayed records. Editing one slot while
  // another loads must not silently remove the other player from the URL.
  const resolvePlayers = useCallback((ids: PlayerIds, available: PlayerSlots) => {
    const generation = ++generationRef.current;
    requestedIdsRef.current = ids;
    applyPlayers(available);
    // Preserve the original URLs for history, but use one lookup for both
    // spellings of each verified historical season.
    const lookupIds = ids.map(id => id && canonicalIconicSeasonId(id));
    for (const [id, lookup] of lookupsRef.current) {
      if (!lookupIds.includes(id)) {
        forgetLookup(id, lookup);
        lookup.controller.abort();
      }
    }
    const resolve = (id: string | null): Promise<PlayerData | null> => {
      if (!id) return Promise.resolve(null);
      const known = knownPlayersRef.current.get(id);
      if (known) return Promise.resolve(known);
      const pending = lookupsRef.current.get(id);
      if (pending) {
        attemptedIdsRef.current.set(id, pending);
        return pending.promise;
      }
      // A failed unchanged slot must not retry on each keystroke in another.
      if (attemptedIdsRef.current.has(id)) return Promise.resolve(null);
      const controller = new AbortController();
      const lookup: PlayerLookup = { controller, promise: Promise.resolve(null) };
      lookupsRef.current.set(id, lookup);
      attemptedIdsRef.current.set(id, lookup);
      lookup.timer = setTimeout(() => {
        if (lookupsRef.current.get(id) !== lookup || controller.signal.aborted) return;
        lookup.slow = true;
        setSlowLookups(previous => new Map(previous).set(id, lookup));
      }, LINK_LOOKUP_WAIT_MS);
      lookup.promise = (async () => {
        try {
          const res = await fetch(`/api/search?id=${encodeURIComponent(id)}&context=1`, { signal: controller.signal });
          if (!res.ok || controller.signal.aborted) return null;
          const json = await res.json();
          if (controller.signal.aborted || !isPickerRow(json?.data) || !matchesComparisonPlayerId(json.data, id)) return null;
          knownPlayersRef.current.set(id, json.data);
          return json.data;
        } catch { return null; }
        finally {
          if (lookupsRef.current.get(id) === lookup) forgetLookup(id, lookup);
        }
      })();
      return lookup.promise;
    };
    const jobs = lookupIds.map(resolve);
    const failed = new Map<string, PlayerLookup>();
    for (const id of lookupIds) {
      if (!id || lookupsRef.current.has(id) || knownPlayersRef.current.has(id)) continue;
      const attempt = attemptedIdsRef.current.get(id);
      if (attempt) failed.set(id, attempt);
    }
    setLinkSlots({ ids, failed });
    jobs.forEach((job, index) => void job.then(player => {
      if (generation !== generationRef.current || !ids[index]) return;
      if (comparisonQuery(ids) !== comparisonQuery(comparisonIds(window.location.search))) return;
      if (player) {
        if (selectedRef.current[index] === player) return;
        const next: PlayerSlots = [...selectedRef.current];
        next[index] = player;
        applyPlayers(next);
      } else {
        const id = lookupIds[index];
        const attempt = id && attemptedIdsRef.current.get(id);
        if (id && attempt) setLinkSlots(previous => previous.ids === ids && !previous.failed.has(id)
          ? { ids, failed: new Map(previous.failed).set(id, attempt) } : previous);
      }
    }));
  }, [applyPlayers, forgetLookup]);

  // Incoming navigation owns the slots. Only explicit edits write history;
  // an old selection can never reflect over a Back/Forward destination.
  useEffect(() => {
    // Ignore an obsolete Next acknowledgement after rapid local replacements.
    if (incomingQuery !== new URLSearchParams(window.location.search).toString()) return;
    const prior = attachedQueryRef.current;
    attachedQueryRef.current = incomingQuery;
    if (writtenQueryRef.current === incomingQuery) {
      writtenQueryRef.current = null;
      return;
    }
    if (prior !== null && prior !== incomingQuery) setEarlyDrafts([null, null]);
    setAttachmentReady(true);
    writtenQueryRef.current = null;
    attemptedIdsRef.current.clear();
    const ids = comparisonIds(incomingQuery);
    const available: PlayerSlots = ids.map(id => id ? knownPlayersRef.current.get(canonicalIconicSeasonId(id)) ?? null : null) as PlayerSlots;
    // A new URL replaces the old comparison and its autocomplete drafts.
    setQuery1(""); setQuery2(""); setQuery3(""); setEditingLinkedThird(false);
    setPreferredPlayers([null, null]);
    setResults1([]); setResults2([]); setResults3([]);
    resolvePlayers(ids, available);
  }, [incomingQuery, resolvePlayers]);

  useEffect(() => () => {
    ++generationRef.current;
    for (const lookup of lookupsRef.current.values()) {
      clearTimeout(lookup.timer);
      lookup.controller.abort();
    }
    lookupsRef.current.clear();
  }, []);

  const commitPlayers = (players: PlayerSlots, ids: PlayerIds) => {
    players.forEach(player => {
      if (player) knownPlayersRef.current.set(comparisonPlayerId(player), player);
    });
    const next = comparisonQuery(ids);
    if (typeof window !== "undefined") {
      if (next !== new URLSearchParams(window.location.search).toString()) {
        writtenQueryRef.current = next;
        window.history.replaceState(null, "", next ? `?${next}` : window.location.pathname);
      }
      resolvePlayers(ids, players);
    } else {
      applyPlayers(players);
    }
  };
  const selectPlayer = (slot: 0 | 1 | 2, player: PlayerData | null) => {
    const players: PlayerSlots = [...selectedRef.current];
    const ids: PlayerIds = [...requestedIdsRef.current];
    players[slot] = player;
    ids[slot] = player ? comparisonPlayerId(player) : null;
    commitPlayers(players, ids);
  };

  function linkPhase(slot: 0 | 1 | 2, selected: PlayerData | null): LinkPhase {
    const id = linkSlots.ids[slot];
    if (!id || selected) return "idle";
    const canonicalId = canonicalIconicSeasonId(id);
    if (linkSlots.failed.has(canonicalId)) return "error";
    return slowLookups.has(canonicalId) ? "slow" : "loading";
  }
  function retryLinkedSlot(slot: 0 | 1 | 2) {
    const ids = requestedIdsRef.current, rawId = ids[slot];
    if (!rawId || rawId !== linkSlots.ids[slot] || selectedRef.current[slot] ||
        comparisonQuery(ids) !== comparisonQuery(comparisonIds(window.location.search))) return;
    const id = canonicalIconicSeasonId(rawId);
    const awaiting = lookupsRef.current.get(id);
    const failed = linkSlots.failed.get(id);
    if (knownPlayersRef.current.has(id)) return;
    if (awaiting) {
      if (slowLookups.get(id) !== awaiting || !awaiting.slow) return;
      forgetLookup(id, awaiting);
      awaiting.controller.abort();
    } else if (!failed || attemptedIdsRef.current.get(id) !== failed) return;
    attemptedIdsRef.current.delete(id);
    resolvePlayers(ids, selectedRef.current);
  }

  function holdEarlyDraft(slot: 0 | 1, value: string | null) {
    setEarlyDrafts(previous => {
      if (previous[slot] === value) return previous;
      const next: typeof previous = [...previous];
      next[slot] = value;
      return next;
    });
  }

  // Restore the user's previous pick for this exact pair, if any. Setting
  // back to null is fine here — React 19's "setState in effect" rule is a
  // perf hint; the alternative (deriving from render) would need synchronous
  // localStorage access during SSR which crashes.
  useEffect(() => {
    let restored: "p1" | "p2" | null = null;
    if (player1 && player2) {
      try {
        const key = `compare-pick:${player1.iconicId ?? player1.personId}:${player2.iconicId ?? player2.personId}`;
        const stored = localStorage.getItem(key);
        if (stored === "p1" || stored === "p2") restored = stored;
      } catch { /* localStorage disabled */ }
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPick(restored);
    setPickSaved(restored !== null);
  }, [player1, player2]);

  const recordPick = (side: "p1" | "p2") => {
    if (!player1 || !player2) return;
    let saved = false;
    try {
      const key = `compare-pick:${player1.iconicId ?? player1.personId}:${player2.iconicId ?? player2.personId}`;
      localStorage.setItem(key, side);
      saved = true;
    } catch { /* Keep the current choice even when persistence is unavailable. */ }
    setPick(side);
    setPickSaved(saved);
    const winner = side === "p1" ? player1 : player2;
    const name = `${winner.firstName} ${winner.lastName}`;
    toast(saved
      ? (isZh ? `已记录: ${name}` : `Saved pick: ${name}`)
      : (isZh ? `已选择 ${name}，但无法保存到本设备。` : `Selected ${name}, but could not save on this device.`),
    saved ? "success" : "warning");
  };

  const sharePair = async () => {
    if (!player1 || !player2) return;
    const url = `${window.location.origin}${window.location.pathname}${window.location.search}`;
    const text = `${player1.firstName} ${player1.lastName} ${isZh ? "对比" : "vs"} ${player2.firstName} ${player2.lastName}`;
    type NavWithShare = Navigator & { share?: (data: { title: string; text: string; url: string }) => Promise<void> };
    const nav = typeof navigator !== "undefined" ? (navigator as NavWithShare) : null;
    if (nav?.share) {
      try {
        await nav.share({ title: "NBA Tracker — Player Compare", text, url });
        return;
      } catch { /* user cancelled — fall through to clipboard */ }
    }
    try {
      await navigator.clipboard.writeText(url);
      toast(isZh ? "链接已复制" : "Link copied", "success");
    } catch {
      toast(isZh ? "无法访问剪贴板" : "Clipboard unavailable", "warning");
    }
  };

  const search1 = useDebouncedSearch(query1, setResults1);
  const search2 = useDebouncedSearch(query2, setResults2);
  const thirdAvailable = !!(player1 || player2 || linkSlots.ids[2] || (editingLinkedThird && query3));
  // A hidden name draft is not part of the URL identity contract. Clear it
  // so remounting slot three cannot reopen a stale query or retry.
  if (!thirdAvailable && (query3 || results3.length)) {
    if (query3) setQuery3("");
    if (results3.length) setResults3([]);
  }
  const search3 = useDebouncedSearch(query3, setResults3, thirdAvailable);

  const headshotUrl = (id: number) => playerHeadshotUrl(id, "260x190");

  return (
    <div className="max-w-5xl mx-auto px-4 py-6">
      <Breadcrumbs
        items={[
          { label: isZh ? "工具" : "Tools", href: "/explore" },
          { label: t.comparePage.title },
        ]}
      />

      {/* Editorial page header */}
      <div className="mb-4">
        <p className="text-[9px] font-mono uppercase tracking-[0.3em] text-text-secondary/60">/ Tool</p>
        <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight flex items-center gap-2 mt-1 text-balance">
          <GitCompareArrows size={20} className="text-accent-amber" />
          {t.comparePage.title}
        </h1>
        <p className="text-xs text-text-secondary mt-2">
          {isZh ? "各球员分别标注数据来源与赛季；生涯场均与单赛季数据口径不同。— 表示未知。" : "Each player is labeled with their source and season; career averages and single-season stats cover different periods. — means unknown."}
        </p>
      </div>

      {/* Player selection */}
      <div className="grid grid-cols-1 md:grid-cols-[1fr_auto_1fr] gap-4 mb-8 items-start">
        {/* Player 1 */}
        <div className="relative">
          <PlayerSearchBox
            key={presetRevision}
            player={player1}
            query={query1}
            results={results1}
            preferredPlayerId={preferredPlayers[0]}
            searchPhase={search1.phase}
            onRetry={search1.retry}
            earlyDraft={earlyDrafts[0]}
            acceptEarlyDraft={!attachmentReady && !incomingIds[0]}
            earlyLinkLocked={!attachmentReady && !!incomingIds[0]}
            onEarlyDraft={value => { clearPreferredPlayer(0); holdEarlyDraft(0, value); setQuery1(""); setResults1([]); }}
            linkSlot={1}
            linkPhase={linkPhase(0, player1)}
            onLinkRetry={() => retryLinkedSlot(0)}
            placeholder={t.comparePage.searchPlayer1}
            isZh={isZh}
            onQuery={(q) => { clearPreferredPlayer(0); holdEarlyDraft(0, null); setQuery1(q); setResults1([]); selectPlayer(0, null); }}
            onPick={(p) => { clearPreferredPlayer(0); selectPlayer(0, p); setResults1([]); setQuery1(""); }}
          />
        </div>

        {/* Swap button */}
        <div className="flex items-center justify-center md:pt-3">
          <button
            onClick={() => {
              const tempQ = query1;
              setEarlyDrafts(([first, second]) => [second, first]);
              setPreferredPlayers(([first, second]) => [second, first]);
              const [first, second, third] = selectedRef.current;
              const [firstId, secondId, thirdId] = requestedIdsRef.current;
              commitPlayers([second, first, third], [secondId, firstId, thirdId]);
              setQuery1(query2);
              setQuery2(tempQ);
              setResults1(results2);
              setResults2(results1);
            }}
            className="p-2.5 rounded-xl glass-tile hover:border-accent/50 transition-colors text-text-secondary hover:text-accent cursor-pointer"
            title={t.comparePage.swapPlayers}
          >
            <ArrowLeftRight size={18} />
          </button>
        </div>

        {/* Player 2 */}
        <div className="relative">
          <PlayerSearchBox
            key={presetRevision}
            player={player2}
            query={query2}
            results={results2}
            preferredPlayerId={preferredPlayers[1]}
            searchPhase={search2.phase}
            onRetry={search2.retry}
            earlyDraft={earlyDrafts[1]}
            acceptEarlyDraft={!attachmentReady && !incomingIds[1]}
            earlyLinkLocked={!attachmentReady && !!incomingIds[1]}
            onEarlyDraft={value => { clearPreferredPlayer(1); holdEarlyDraft(1, value); setQuery2(""); setResults2([]); }}
            linkSlot={2}
            linkPhase={linkPhase(1, player2)}
            onLinkRetry={() => retryLinkedSlot(1)}
            placeholder={t.comparePage.searchPlayer2}
            isZh={isZh}
            onQuery={(q) => { clearPreferredPlayer(1); holdEarlyDraft(1, null); setQuery2(q); setResults2([]); selectPlayer(1, null); }}
            onPick={(p) => { clearPreferredPlayer(1); selectPlayer(1, p); setResults2([]); setQuery2(""); }}
          />
        </div>
      </div>

      {/* Optional 3rd slot — only surfaced once the user has at least one
          of the first two picked. Adding a 3rd switches the comparison
          view into a compact 3-column tile layout. */}
      {thirdAvailable && (
        <div className="mb-6 -mt-2">
          <div className="relative max-w-md">
            <PlayerSearchBox
              player={player3}
              query={query3}
              results={results3}
              searchPhase={search3.phase}
              onRetry={search3.retry}
              linkSlot={3}
              linkPhase={linkPhase(2, player3)}
              onLinkRetry={() => retryLinkedSlot(2)}
              placeholder={isZh ? "（可选）加入第 3 个球员对比" : "(optional) add a 3rd player"}
              isZh={isZh}
              compact
              onQuery={(q) => {
                // Editing a linked third ID removes it from the URL; keep that
                // particular draft visible, even without a first or second player.
                const wasLinked = !!requestedIdsRef.current[2];
                setEditingLinkedThird(previous => !!q && (previous || wasLinked));
                setQuery3(q);
                setResults3([]);
                selectPlayer(2, null);
              }}
              onPick={(p) => { selectPlayer(2, p); setResults3([]); setQuery3(""); setEditingLinkedThird(false); }}
              onClear={() => { selectPlayer(2, null); setQuery3(""); setResults3([]); setEditingLinkedThird(false); }}
            />
          </div>
        </div>
      )}

      {/* Popular Matchups */}
      <div className="mb-6">
        <p className="text-xs text-text-secondary font-medium mb-2">{t.comparePage.popularMatchups}</p>
        <div className="flex flex-wrap gap-2">
          {[
            { label: "LeBron vs Curry", q1: "LeBron", q2: "Curry", preferred: [2544, 201939] as const },
            { label: "Jokic vs Embiid", q1: "Jokic", q2: "Embiid" },
            { label: "Luka vs SGA", q1: "Luka", q2: "Gilgeous" },
            { label: "'16 LeBron vs '18 Harden", q1: "2015 LeBron", q2: "2017 Harden" },
            { label: "'62 Wilt vs '96 Jordan", q1: "1961 Wilt", q2: "1995 Jordan" },
            { label: "'16 Curry vs '17 Westbrook", q1: "2015 Curry", q2: "2016 Westbrook" },
            { label: "'19 Kawhi vs '20 LeBron", q1: "2018 Kawhi", q2: "2019 LeBron" },
            { label: "Jordan vs Kobe", q1: "Jordan", q2: "Kobe", preferred: [893, 977] as const },
            { label: "MJ '88 vs Hakeem '94", q1: "1987 Jordan", q2: "1993 Hakeem" },
          ].map((preset) => (
            <button
              key={preset.label}
              onClick={(event) => {
                activatedPresetRef.current = event.isTrusted && event.detail === 0
                  ? event.currentTarget : null;
                setPresetRevision(revision => revision + 1);
                setPreferredPlayers(preset.preferred ?? [null, null]);
                setEarlyDrafts([null, null]);
                if (query1 !== preset.q1) setResults1([]);
                if (query2 !== preset.q2) setResults2([]);
                setQuery1(preset.q1); setQuery2(preset.q2);
                commitPlayers([null, null, null], [null, null, null]); setQuery3(""); setResults3([]); setEditingLinkedThird(false);
              }}
              className="px-3 py-1.5 glass-tile text-xs text-text-secondary hover:text-accent transition-colors cursor-pointer"
            >
              {preset.label}
            </button>
          ))}
        </div>
      </div>

      {/* Three-way compact view — replaces the rich pairwise comparison
          when a 3rd player is selected. The pairwise UI was designed for
          GOAT-style head-to-head debate; adding a third axis muddies the
          radar/era/story sections, so those collapse here in favor of a
          dense headline-stats + accolades + pick grid. */}
      {player1 && player2 && player3 && (
        <ThreeWayCompare p1={player1} p2={player2} p3={player3} isZh={isZh} t={t} />
      )}

      {/* Comparison display */}
      {player1 && player2 && !player3 && (
        <div className="glass-tile overflow-hidden">
          {/* Toolbar — Share + (eventual) more actions */}
          <div className="flex items-center justify-end gap-2 px-4 py-2 border-b border-border bg-bg-secondary/20">
            <button
              onClick={sharePair}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 text-[11px] font-mono uppercase tracking-[0.15em] px-2.5 py-1 rounded-md text-text-secondary hover:text-accent hover:bg-bg-hover transition-colors cursor-pointer"
              aria-label={isZh ? "分享对比" : "Share comparison"}
            >
              <Share2 size={13} />
              {isZh ? "分享" : "Share"}
            </button>
          </div>
          {/* Headers — stays side-by-side (the VS framing is the point), but
              tightens below sm: smaller headshot, less padding, narrower VS
              gutter, and the city/team subline hides so two-word names don't
              wrap. teamAbbr still conveys the team on mobile. */}
          <div className="grid grid-cols-[1fr_auto_1fr] p-4 sm:p-6 border-b border-border">
            <div className="flex flex-col items-center gap-3">
              <div className="w-14 h-14 sm:w-20 sm:h-20 rounded-full overflow-hidden bg-bg-secondary">
                <Image src={headshotUrl(player1.personId)} alt={`${player1.firstName} ${player1.lastName}`} width={80} height={80} unoptimized className="w-full h-full object-cover object-top" />
              </div>
              <div className="text-center">
                <p className="font-bold text-text-primary text-sm sm:text-base leading-tight">{player1.firstName} {player1.lastName}</p>
                {player1.isIconicSeason ? (
                  <span className="inline-block mt-1 px-2 py-0.5 rounded bg-accent/15 text-accent text-xs font-mono font-bold tabular-nums">{player1.season}</span>
                ) : player1.isLegend ? (
                  <span className="inline-block mt-1 px-2 py-0.5 rounded-full bg-accent-amber/15 text-accent-amber text-xs font-bold">{isZh ? "传奇" : "Legend"}</span>
                ) : player1.position ? (
                  <span className="inline-block mt-1 px-2 py-0.5 rounded-full bg-accent/15 text-accent text-xs font-bold">{player1.position}</span>
                ) : null}
                <p className="text-sm font-semibold text-text-primary mt-1">{player1.teamAbbr}</p>
                <p className="hidden sm:block text-[10px] text-text-secondary">
                  {player1.teamCity} {player1.teamName}
                  {player1.jersey && <> &middot; #{player1.jersey}</>}
                </p>
                <SourceLabel player={player1} isZh={isZh} />
                {player1.isIconicSeason && <TrophyRow p={player1} />}
              </div>
            </div>
            <div className="flex flex-col items-center justify-center gap-2 px-2 sm:px-4">
              <div className="w-px h-8 bg-border" />
              <span className="text-xl font-light font-mono uppercase tracking-[0.2em] text-accent-amber">{t.common.vs}</span>
              <div className="w-px h-8 bg-border" />
            </div>
            <div className="flex flex-col items-center gap-3">
              <div className="w-14 h-14 sm:w-20 sm:h-20 rounded-full overflow-hidden bg-bg-secondary">
                <Image src={headshotUrl(player2.personId)} alt={`${player2.firstName} ${player2.lastName}`} width={80} height={80} unoptimized className="w-full h-full object-cover object-top" />
              </div>
              <div className="text-center">
                <p className="font-bold text-text-primary text-sm sm:text-base leading-tight">{player2.firstName} {player2.lastName}</p>
                {player2.isIconicSeason ? (
                  <span className="inline-block mt-1 px-2 py-0.5 rounded bg-accent/15 text-accent text-xs font-mono font-bold tabular-nums">{player2.season}</span>
                ) : player2.isLegend ? (
                  <span className="inline-block mt-1 px-2 py-0.5 rounded-full bg-accent-amber/15 text-accent-amber text-xs font-bold">{isZh ? "传奇" : "Legend"}</span>
                ) : player2.position ? (
                  <span className="inline-block mt-1 px-2 py-0.5 rounded-full bg-accent/15 text-accent text-xs font-bold">{player2.position}</span>
                ) : null}
                <p className="text-sm font-semibold text-text-primary mt-1">{player2.teamAbbr}</p>
                <p className="hidden sm:block text-[10px] text-text-secondary">
                  {player2.teamCity} {player2.teamName}
                  {player2.jersey && <> &middot; #{player2.jersey}</>}
                </p>
                <SourceLabel player={player2} isZh={isZh} />
                {player2.isIconicSeason && <TrophyRow p={player2} />}
              </div>
            </div>
          </div>

          {/* Iconic-season story strip — narrative one-liners for both players */}
          {(player1.isIconicSeason || player2.isIconicSeason) && (
            <div className="grid grid-cols-2 gap-px bg-border/40 border-b border-border">
              <div className="bg-bg-card p-3 text-[11px] text-text-secondary leading-relaxed">
                {player1.isIconicSeason
                  ? (isZh && player1.storyZh ? player1.storyZh : player1.story)
                  : null}
              </div>
              <div className="bg-bg-card p-3 text-[11px] text-text-secondary leading-relaxed">
                {player2.isIconicSeason
                  ? (isZh && player2.storyZh ? player2.storyZh : player2.story)
                  : null}
              </div>
            </div>
          )}

          {/* Style-tag row — definitional qualifier ("how they won"). Only on
              iconic-season entries; the per-season tags are in iconicSeasons.ts. */}
          {(player1.styles?.length || player2.styles?.length) ? (
            <div className="grid grid-cols-2 gap-px bg-border/40 border-b border-border">
              <StyleTagsCol styles={player1.styles} isZh={isZh} />
              <StyleTagsCol styles={player2.styles} isZh={isZh} />
            </div>
          ) : null}

          {/* Era-context strip — "X scored Y in a league averaging Z (+/- N
              above era)". Only renders when both sides are iconic seasons
              (we have league averages keyed by seasonYear). */}
          {player1.seasonYear !== undefined && player2.seasonYear !== undefined && (
            <EraContext p1={player1} p2={player2} isZh={isZh} />
          )}

          {/* Radar — RS/PO toggle appears only when both players carry
              playoff per-game data (i.e. both are iconic seasons or legends
              with playoff fields curated). */}
          {(() => {
            const bothHavePlayoffs = buildRadarStats(player1, player2, "PO").length === 3;
            const mode = bothHavePlayoffs ? radarMode : "RS";
            const radarStats = buildRadarStats(player1, player2, mode);
            if (radarStats.length < 3) return null;
            return (
              <div className="px-3 py-4 sm:p-6 border-b border-border bg-bg-secondary/20">
                <div className="flex items-center justify-between mb-3 gap-3 flex-wrap">
                  <h3 className="text-[10px] font-mono uppercase tracking-[0.25em] text-text-secondary">
                    / {isZh ? "雷达对比" : "Stat Radar"}
                    {mode === "PO" && (
                      <span className="ml-2 text-accent-amber">· {isZh ? "季后赛" : "PLAYOFFS"}</span>
                    )}
                  </h3>
                  <div className="flex items-center gap-3">
                    {bothHavePlayoffs && (
                      <div className="flex items-center gap-0.5 text-[10px] font-mono uppercase tracking-[0.15em] glass-tile p-0.5">
                        {(["RS", "PO"] as const).map((m) => (
                          <button
                            key={m}
                            onClick={() => setRadarMode(m)}
                            aria-pressed={radarMode === m}
                            aria-label={m === "RS" ? (isZh ? "RS · 常规赛" : "RS · Regular season") : (isZh ? "PO · 季后赛" : "PO · Playoffs")}
                            className={`min-h-[44px] min-w-[44px] px-2 py-1 rounded transition-colors cursor-pointer ${
                              radarMode === m
                                ? "bg-accent text-white"
                                : "text-text-secondary hover:text-text-primary"
                            }`}
                          >
                            {m}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="hidden sm:flex items-center gap-3 text-[10px]">
                      <span className="flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-sm bg-accent" />
                        <span className="text-text-secondary">{player1.firstName} {player1.lastName}</span>
                      </span>
                      <span className="flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-sm bg-success" />
                        <span className="text-text-secondary">{player2.firstName} {player2.lastName}</span>
                      </span>
                    </div>
                  </div>
                </div>
                <div className="flex justify-center">
                  <RadarChart
                    mobileReadable
                    stats={radarStats}
                    homeLabel={`${player1.firstName} ${player1.lastName}`}
                    awayLabel={`${player2.firstName} ${player2.lastName}`}
                  />
                </div>
                <p className="text-[9px] text-text-secondary/60 text-center mt-2 font-mono uppercase tracking-[0.15em]">
                  {isZh
                    ? `仅含双方已知数据的轴 · 每轴按两人最大值归一 · ${mode === "PO" ? "季后赛场均" : "各球员标注时期的场均"}`
                    : `Complete axes only · Each axis normalized · ${mode === "PO" ? "Playoff per-game" : "Per-game for each labeled period"}`}
                </p>
              </div>
            );
          })()}

          {/* Career-accolades tile grid — only when at least one side has
              data in PLAYER_ACCOLADES. Unknown entries remain unavailable. */}
          {(player1.accolades || player2.accolades) && (
            <div className="p-6 border-b border-border">
              <h3 className="text-[10px] font-mono uppercase tracking-[0.25em] text-text-secondary mb-3">
                / {isZh ? "生涯成就" : "Career Accolades"}
              </h3>
              <p className="text-[10px] text-text-secondary mb-3">{honorsSourceLabel(isZh)}</p>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                <AccoladeTile
                  label={isZh ? "总冠军" : "Rings"}
                  v1={player1.accolades?.championships}
                  v2={player2.accolades?.championships}
                />
                <AccoladeTile
                  label="MVP"
                  v1={player1.accolades?.mvps}
                  v2={player2.accolades?.mvps}
                />
                <AccoladeTile
                  label="FMVP"
                  v1={player1.accolades?.finalsMvps}
                  v2={player2.accolades?.finalsMvps}
                />
                <AccoladeTile
                  label={isZh ? "全明星" : "All-Star"}
                  v1={player1.accolades?.allStars}
                  v2={player2.accolades?.allStars}
                />
                <AccoladeTile
                  label="All-NBA"
                  v1={player1.accolades?.allNba}
                  v2={player2.accolades?.allNba}
                />
              </div>
            </div>
          )}

          {/* "Who would win" — local pick stored per pair in localStorage.
              Two buttons, big amber highlight when picked. No backend tally. */}
          <div className="p-6 border-b border-border">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-[10px] font-mono uppercase tracking-[0.25em] text-text-secondary">
                / {isZh ? "你站谁" : "Your Pick"}
              </h3>
              {pick && (
                <span className="text-[10px] text-text-secondary">
                  {pickSaved
                    ? (isZh ? "已记录于本设备" : "Saved on this device")
                    : (isZh ? "无法保存到本设备" : "Could not save on this device")}
                </span>
              )}
            </div>
            <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3">
              <button
                onClick={() => recordPick("p1")}
                aria-pressed={pick === "p1"}
                className={`flex items-center justify-center gap-2 py-3 rounded-lg border transition-colors cursor-pointer ${
                  pick === "p1"
                    ? "bg-accent-amber/15 text-accent-amber border-accent-amber/40"
                    : "bg-bg-secondary/40 text-text-primary border-border hover:border-accent/50"
                }`}
              >
                <ThumbsUp size={14} />
                <span className="text-sm font-medium truncate">{player1.firstName} {player1.lastName}</span>
              </button>
              <span className="text-[10px] font-mono uppercase tracking-[0.2em] text-text-secondary/60">
                {isZh ? "或" : "or"}
              </span>
              <button
                onClick={() => recordPick("p2")}
                aria-pressed={pick === "p2"}
                className={`flex items-center justify-center gap-2 py-3 rounded-lg border transition-colors cursor-pointer ${
                  pick === "p2"
                    ? "bg-accent-amber/15 text-accent-amber border-accent-amber/40"
                    : "bg-bg-secondary/40 text-text-primary border-border hover:border-accent/50"
                }`}
              >
                <ThumbsUp size={14} />
                <span className="text-sm font-medium truncate">{player2.firstName} {player2.lastName}</span>
              </button>
            </div>
          </div>

          {/* Position comparison + separator */}
          <div className="flex items-center gap-3 px-6 py-2 bg-bg-secondary/30">
            <div className="flex-1 h-px bg-border" />
            <div className="flex items-center gap-2">
              <span className="text-[10px] text-text-secondary uppercase font-medium">{t.comparePage.statsComparison}</span>
              {player1.position && player2.position && (
                <span className={`text-[9px] px-1.5 py-0.5 rounded ${player1.position === player2.position ? "bg-accent/15 text-accent" : "bg-bg-hover text-text-secondary"}`}>
                  {player1.position === player2.position ? `${t.comparePage.samePosition}${player1.position}` : `${player1.position} ${t.common.vs} ${player2.position}`}
                </span>
              )}
            </div>
            <div className="flex-1 h-px bg-border" />
          </div>

          {/* Stats bars: unknown pairs have values, but no comparative bars. */}
          <div className="p-6 space-y-5">
            {COMPARE_STATS.map(({ key, label, color }) => {
              const v1 = player1[key];
              const v2 = player2[key];
              const pair = compareStatPair(v1, v2);
              const comparablePeriod = comparisonPeriodsCompatible([player1, player2]);
              return (
                <div key={key}>
                  <div className="flex items-center justify-between mb-1.5">
                    <span className={`text-lg font-bold ${comparablePeriod && pair?.winner === 0 ? color : "text-text-secondary"}`}>{displayCompareStat(v1)}</span>
                    <span className="text-xs text-text-secondary font-medium uppercase">{label}</span>
                    <span className={`text-lg font-bold ${comparablePeriod && pair?.winner === 1 ? color : "text-text-secondary"}`}>{displayCompareStat(v2)}</span>
                  </div>
                  {pair && (
                    <div className="flex gap-1 h-3">
                      <div className="flex-1 flex justify-end">
                        <div className={`h-full rounded-l-full ${comparablePeriod && pair.winner === 0 ? "bg-accent" : "bg-bg-hover"}`}
                          style={{ width: `${pair.ratioA * 100}%` }} />
                      </div>
                      <div className="flex-1">
                        <div className={`h-full rounded-r-full ${comparablePeriod && pair.winner === 1 ? "bg-accent" : "bg-bg-hover"}`}
                          style={{ width: `${pair.ratioB * 100}%` }} />
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
            <ShootingSplits p1={player1} p2={player2} isZh={isZh} />
          </div>

          {/* Winner Summary requires the full headline metric set and matching periods. */}
          <div className="px-6 py-3 bg-bg-secondary/50 border-t border-border">
            {(() => {
              const pairs = COMPARE_STATS.map(({ key }) => compareStatPair(player1[key], player2[key]));
              const complete = pairs.every(pair => pair !== null);
              const samePeriod = comparisonPeriodsCompatible([player1, player2]);
              const p1Wins = pairs.filter(pair => pair?.winner === 0).length;
              const p2Wins = pairs.filter(pair => pair?.winner === 1).length;
              const winner = complete && samePeriod ? (p1Wins > p2Wins ? player1 : p2Wins > p1Wins ? player2 : null) : null;
              return (
                <p className="text-center text-sm">
                  {!complete ? (
                    <span className="text-text-secondary">{isZh ? "数据不完整，无法判定整体领先者" : "Incomplete stats: overall comparison unavailable"}</span>
                  ) : !samePeriod ? (
                    <span className="text-text-secondary">{isZh ? "数据时期不同或未知，无法判定整体领先者" : "Different or unknown periods: overall comparison unavailable"}</span>
                  ) : winner ? (
                    <><span className="text-accent font-bold">{winner.firstName} {winner.lastName}</span> <span className="text-text-secondary">{t.comparePage.leads} {p1Wins > p2Wins ? p1Wins : p2Wins}-{p1Wins > p2Wins ? p2Wins : p1Wins} {t.comparePage.categories}</span></>
                  ) : (
                    <span className="text-text-secondary">{t.comparePage.tiedAll}</span>
                  )}
                </p>
              );
            })()}
            <div className="flex flex-wrap justify-center gap-2 mt-2">
              {COMPARE_STATS.map(({ key, label }) => {
                const pair = compareStatPair(player1[key], player2[key]);
                const comparable = pair && comparisonPeriodsCompatible([player1, player2]);
                const advantage = comparable ? (pair.winner === 0 ? player1 : pair.winner === 1 ? player2 : null) : null;
                return (
                  <span key={key} className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${
                    advantage === player1 ? "bg-accent/15 text-accent" :
                    advantage === player2 ? "bg-success/15 text-success" :
                    "bg-bg-hover text-text-secondary"
                  }`}>
                    {label}: {!comparable ? "—" : advantage ? `${advantage.lastName}` : t.common.tied}
                  </span>
                );
              })}
            </div>
          </div>

          {/* Radar Chart */}
          <div className="px-6 pb-4">
            <h3 className="text-xs text-text-secondary font-medium uppercase mb-2 text-center">{t.comparePage.radarComparison}</h3>
            {(() => {
              const stats = COMPARE_STATS.flatMap(({ key, label }) => {
                const pair = compareStatPair(player1[key], player2[key]);
                return pair ? [{ label, v1: pair.ratioA, v2: pair.ratioB }] : [];
              });
              if (stats.length < 3) return <p className="text-center text-xs text-text-secondary">{isZh ? "雷达图需要双方完整的数据" : "Radar unavailable: complete stats required"}</p>;
              const cx = 100, cy = 100, r = 70;
              const n = stats.length;
              const angleStep = (2 * Math.PI) / n;
              const getPoint = (ratio: number, i: number) => {
                const angle = -Math.PI / 2 + i * angleStep;
                return { x: cx + r * ratio * Math.cos(angle), y: cy + r * ratio * Math.sin(angle) };
              };
              const p1Points = stats.map((s, i) => getPoint(s.v1, i));
              const p2Points = stats.map((s, i) => getPoint(s.v2, i));
              const poly1 = p1Points.map(p => `${p.x},${p.y}`).join(" ");
              const poly2 = p2Points.map(p => `${p.x},${p.y}`).join(" ");
              // Grid rings
              const rings = [0.33, 0.66, 1.0];
              return (
                <svg viewBox="0 0 200 200" className="w-full max-w-[240px] mx-auto">
                  {rings.map((ring) => (
                    <polygon key={ring} points={Array.from({ length: n }, (_, i) => {
                      const pt = getPoint(ring, i);
                      return `${pt.x},${pt.y}`;
                    }).join(" ")} fill="none" stroke="var(--border)" strokeWidth="0.5" />
                  ))}
                  {stats.map((_, i) => {
                    const pt = getPoint(1, i);
                    return <line key={i} x1={cx} y1={cy} x2={pt.x} y2={pt.y} stroke="var(--border)" strokeWidth="0.3" />;
                  })}
                  <polygon points={poly1} fill="var(--accent)" fillOpacity="0.25" stroke="var(--accent)" strokeWidth="1.5" />
                  <polygon points={poly2} fill="var(--success)" fillOpacity="0.15" stroke="var(--success)" strokeWidth="1.5" strokeDasharray="4 2" />
                  {stats.map((s, i) => {
                    const pt = getPoint(1.18, i);
                    return <text key={i} x={pt.x} y={pt.y} textAnchor="middle" dominantBaseline="central" fill="var(--text-secondary)" fontSize="8" fontWeight="500">{s.label}</text>;
                  })}
                </svg>
              );
            })()}
            <div className="flex justify-center gap-4 mt-1 text-[10px] text-text-secondary">
              <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-accent" />{player1.lastName}</span>
              <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-success" />{player2.lastName}</span>
            </div>
          </div>

          {/* Visual Bar Chart */}
          <div className="px-6 pb-6">
            <svg viewBox="0 0 300 140" className="w-full max-w-md mx-auto">
              {COMPARE_STATS.map(({ key, label, barColor }, i) => {
                const v1 = player1[key];
                const v2 = player2[key];
                const pair = compareStatPair(v1, v2);
                const barW = 30;
                const gap = 100;
                const baseX = 50 + i * gap;
                const maxH = 90;
                return (
                  <g key={key}>
                    {pair && <>
                      <rect x={baseX - barW / 2 - 2} y={20 + maxH - pair.ratioA * maxH} width={barW} height={pair.ratioA * maxH}
                        rx={4} fill={barColor} opacity={0.7} />
                      <rect x={baseX + barW / 2 + 2} y={20 + maxH - pair.ratioB * maxH} width={barW} height={pair.ratioB * maxH}
                        rx={4} fill={barColor} opacity={0.35} />
                    </>}
                    <text x={baseX - 2} y={16} textAnchor="middle" fill="var(--text-secondary)" fontSize={9} fontWeight={600}>{displayCompareStat(v1)}</text>
                    <text x={baseX + barW + 2} y={16} textAnchor="middle" fill="var(--text-secondary)" fontSize={9}>{displayCompareStat(v2)}</text>
                    <text x={baseX + barW / 4} y={125} textAnchor="middle" fill="var(--text-secondary)" fontSize={10} fontWeight={500}>{label}</text>
                  </g>
                );
              })}
              <text x={10} y={135} fill="var(--text-secondary)" fontSize={8}>&#9632; {player1.lastName}</text>
              <text x={200} y={135} fill="var(--text-secondary)" fontSize={8} opacity={0.5}>&#9632; {player2.lastName}</text>
            </svg>
          </div>
        </div>
      )}

      {/* Overall Production Score */}
      {player1 && player2 && !player3 && (() => {
        // Simple production score: PTS + 1.2*REB + 1.5*AST
        const score1 = productionScore(player1);
        const score2 = productionScore(player2);
        const pair = compareStatPair(score1, score2);
        const samePeriod = comparisonPeriodsCompatible([player1, player2]);
        const shares = samePeriod ? productionShares(score1, score2) : null;
        return (
          <div className="glass-tile p-4 mt-4">
            <h3 className="text-[10px] font-mono uppercase tracking-[0.25em] text-text-secondary mb-3 text-center">{t.comparePage.overallScore}</h3>
            <p className="text-[9px] text-text-secondary text-center mb-3">{t.comparePage.scoreFormula}</p>
            <div className="flex items-center gap-4">
              <div className="flex-1 text-right">
                <span className={`text-lg font-bold ${samePeriod && pair?.winner === 0 ? "text-accent" : "text-text-secondary"}`}>{displayCompareStat(score1, 1)}</span>
                <p className="text-[10px] text-text-secondary">{player1.lastName}</p>
              </div>
              <div className="w-32 h-3 bg-bg-hover rounded-full overflow-hidden flex">
                {shares && <>
                  <div className="h-full bg-accent rounded-l-full" style={{ width: `${shares[0] * 100}%` }} />
                  <div className="h-full bg-success rounded-r-full" style={{ width: `${shares[1] * 100}%` }} />
                </>}
              </div>
              <div className="flex-1">
                <span className={`text-lg font-bold ${samePeriod && pair?.winner === 1 ? "text-success" : "text-text-secondary"}`}>{displayCompareStat(score2, 1)}</span>
                <p className="text-[10px] text-text-secondary">{player2.lastName}</p>
              </div>
            </div>
          </div>
        );
      })()}

      {!player1 && !player2 && (
        <div className="glass-tile p-12 text-center mt-6">
          <div className="w-16 h-16 rounded-2xl bg-accent-amber/10 flex items-center justify-center mx-auto mb-4">
            <GitCompareArrows size={28} className="text-accent-amber" />
          </div>
          <p className="text-base font-medium text-text-primary">{t.comparePage.selectHint}</p>
          <p className="text-[11px] font-mono uppercase tracking-[0.2em] text-text-secondary mt-2">{isZh ? "在上方输入两位球员的名字开始对比" : "Start by typing two player names above"}</p>
        </div>
      )}

      <RelatedPages
        eyebrow={isZh ? "继续探索" : "Keep exploring"}
        pages={[
          { href: "/h2h", label: isZh ? "球队历史交锋" : "Team head-to-head", description: isZh ? "对比两支球队的历史战绩" : "Compare two teams head-to-head", icon: Users },
          { href: "/awards-race", label: isZh ? "奖项竞争" : "Awards race", description: "MVP · DPOY · 6MOY · ROY", icon: Award },
          { href: "/by-position", label: isZh ? "同位置排行" : "Same position", description: isZh ? "按位置筛选的排名" : "Leaders grouped by G/F/C", icon: Activity },
          { href: "/milestones", label: isZh ? "生涯里程碑" : "Career milestones", description: isZh ? "现役球员冲击门槛" : "Active players chasing thresholds", icon: TrendingUp },
          { href: "/all-time-leaders", label: isZh ? "历史排行" : "All-time leaders", description: isZh ? "NBA 历史巨星" : "All-time NBA greats", icon: Crown },
        ]}
      />
    </div>
  );
}
