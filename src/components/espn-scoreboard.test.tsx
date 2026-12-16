import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import type { EspnScoreboardView } from '@/lib/espn-scoreboard';
const state = vi.hoisted(() => ({ locale: 'zh' }));
vi.mock('./LocaleProvider', () => ({ useLocale: () => ({ locale: state.locale }) }));
vi.mock('./TeamLogo', () => ({ default: ({ tricode }: { tricode: string }) => <span>{tricode}</span> }));
// Keep Next's rendered anchor; expose the non-DOM prefetch setting to this test.
vi.mock('next/link', async original => {
  const { default: Link } = await original<typeof import('next/link')>();
  return { default: (props: ComponentProps<typeof Link>) => <Link {...props} data-prefetch={String(props.prefetch)} /> };
});
import EspnScoreboard from './EspnScoreboard';
const fixture = (): EspnScoreboardView => ({ source: 'espn', state: 'ready', date: '2026-10-05', timeZone: 'Asia/Shanghai', retrievedAtUTC: '2026-10-05T05:19:00Z', games: [{
  source: 'espn', eventId: '401914127', key: 'espn:401914127', tipoffUTC: '2026-10-04T23:00:00Z', seasonYear: 2027, seasonType: 1, status: 'final', statusText: 'Final',
  sourceUrl: 'https://www.espn.com/nba/game/_/gameId/401914127/jazz-nuggets',
  away: { id: '26', abbreviation: 'UTAH', name: 'Utah Jazz', tricode: 'UTA', score: 109 }, home: { id: '7', abbreviation: 'DEN', name: 'Denver Nuggets', tricode: 'DEN', score: 97 },
}] });
beforeEach(() => { state.locale = 'zh'; });
it.each(['zh', 'en'])('labels source, season type, correct timezone date and external details in %s', locale => {
  state.locale = locale; const html = renderToStaticMarkup(<EspnScoreboard view={fixture()} />);
  expect(html).toContain(locale === 'zh' ? '季前赛' : 'Preseason'); expect(html).toContain('ESPN'); expect(html).toContain('Asia/Shanghai'); expect(html).toContain('109'); expect(html).toContain('97');
  expect(html).toContain('href="https://www.espn.com/nba/game/_/gameId/401914127/jazz-nuggets"'); expect(html).toContain('rel="noopener noreferrer"');
  expect(html).not.toContain('href="/game/'); expect(html).not.toContain('/api/boxscore'); expect(html).not.toContain('/player/');
});
it('does not turn unplayed scores into 0–0 or display a final badge', () => {
  const view = fixture(); view.games[0].status = 'scheduled'; view.games[0].home.score = null; view.games[0].away.score = null;
  const html = renderToStaticMarkup(<EspnScoreboard view={view} />); expect(html).toContain('未开始'); expect(html).not.toContain('已结束'); expect(html.match(/>—</g)).toHaveLength(2);
});
it('renders unavailable distinctly from a validated empty day', () => {
  const view = fixture(); view.games = []; const empty = renderToStaticMarkup(<EspnScoreboard view={view} />); expect(empty).toContain('未列出比赛');
  view.state = 'unavailable'; const failed = renderToStaticMarkup(<EspnScoreboard view={view} />); expect(failed).toContain('无法确认'); expect(failed).not.toContain('未列出比赛');
});

it.each(['zh', 'en'])('offers accessible team links in away/home order without prefetching in %s', locale => {
  state.locale = locale;
  const view = fixture();
  const game = view.games[0];
  game.away.name = 'Utah Jazz ' + 'Long name '.repeat(8);
  const html = renderToStaticMarkup(<EspnScoreboard view={view} />);
  const links = html.match(/<a\b[^>]*>/g) ?? [];
  expect(links).toHaveLength(3);
  for (const [index, team] of [game.away, game.home].entries()) {
    expect(links[index]).toContain(`href="/team/${team.tricode}"`);
    expect(links[index]).toContain(`aria-label="${team.tricode} · ${team.name}`);
    expect(links[index]).toContain((locale === 'zh' ? ['客队', '主队'] : ['away team', 'home team'])[index]);
    expect(links[index]).toContain('data-prefetch="false"');
    expect(links[index]).toContain('min-h-[44px]');
    expect(links[index]).toContain('min-w-[44px]');
    expect(links[index]).not.toMatch(/target=|tabindex="-1"/i);
  }
  expect(links[2]).toContain(`href="${game.sourceUrl}"`);
  expect(links[2]).toContain('target="_blank"');
  expect(html).toContain(view.retrievedAtUTC);
});

it.each([
  ['9', 'GSW', 'GS'], ['3', 'NOP', 'NO'], ['18', 'NYK', 'NY'],
  ['24', 'SAS', 'SA'], ['26', 'UTA', 'UTAH'], ['27', 'WAS', 'WSH'],
])('recognizes verified ESPN alias %s / %s / %s independently of the game URL', (id, tricode, abbreviation) => {
  const view = fixture();
  view.games[0].sourceUrl = null;
  Object.assign(view.games[0].away, { id, tricode, abbreviation, name: 'Visiting team' });
  const html = renderToStaticMarkup(<EspnScoreboard view={view} />);
  expect(html).toContain(`href="/team/${tricode}"`);
  expect(html).not.toContain('target="_blank"');
});

it.each([
  ['999', null, 'INT'], ['999', 'UTA', 'UTAH'], ['26', null, 'UTAH'],
  ['26', 'GSW', 'GS'], ['26', 'UTA', 'GS'], ['26', 'UTA', 'DEN'],
  ['26', 'UTA', 'UNKNOWN'], ['26', 'XYZ', 'XYZ'], ['constructor', 'UTA', 'UTAH'],
])('keeps unresolved or conflicting identities as text: %s / %s / %s', (id, tricode, abbreviation) => {
  const view = fixture();
  Object.assign(view.games[0].away, { id, tricode, abbreviation });
  const html = renderToStaticMarkup(<EspnScoreboard view={view} />);
  expect(html).toContain(`title="Utah Jazz">${abbreviation}</span>`);
  expect(html.match(/href="\/team\/[^"]+"/g)).toEqual(['href="/team/DEN"']);
  expect(html).toContain(`href="${view.games[0].sourceUrl}"`);
});

it('clears the sticky date strip and adds an outline-only margin when the mobile bar is hidden', () => {
  const html = renderToStaticMarkup(<EspnScoreboard view={fixture()} />);
  const cardClasses = html.match(/<article\b[^>]*class="([^"]+)"/)?.[1].split(' ') ?? [];
  expect(cardClasses).toContain('[&amp;_a]:scroll-mt-[calc(5rem+env(safe-area-inset-top,0px))]');
  // Mobile scroll padding already covers the fixed navigation and outline.
  expect(cardClasses.filter(className => /scroll-m[by]-/.test(className)))
    .toEqual(['sm:[&amp;_a]:scroll-mb-[8px]']);
});

it.each([
  ['zh', true, true], ['en', true, false], ['zh', false, true], ['en', false, false],
] as const)('preserves the %s source panel with supplemental=%s and stale=%s', (locale, supplemental, stale) => {
  state.locale = locale;
  const view = fixture();
  view.games.push({
    ...view.games[0], eventId: '401914128', key: 'espn:401914128',
    seasonType: 2, status: 'final',
    sourceUrl: 'https://www.espn.com/nba/game/_/gameId/401914128',
  });
  view.games[0].status = 'live';
  view.games[0].statusText = 'Q2 08:03';
  const html = renderToStaticMarkup(<EspnScoreboard view={view} supplemental={supplemental} stale={stale} />);
  const zh = locale === 'zh';
  expect(html).toContain(supplemental ? (zh ? 'ESPN 备用比分' : 'ESPN supplemental scores') : (zh ? 'ESPN 当日比分' : 'ESPN daily scores'));
  expect(html).toContain(zh ? '在站内查看 NBA 官方终场比分' : 'View final scores from NBA.com');
  expect(html).toContain('aria-expanded="false"');
  if (stale) {
    expect(html).toContain(zh ? '上次状态：进行中' : 'Last known: in progress');
    expect(html).not.toContain('Q2 08:03');
  } else {
    expect(html).toContain('Q2 08:03');
  }
  expect(html.match(/href="\/team\/[^"]+"/g)).toEqual([
    'href="/team/UTA"', 'href="/team/DEN"', 'href="/team/UTA"', 'href="/team/DEN"',
  ]);
  expect(html.match(/target="_blank"/g)).toHaveLength(2);
  expect(html).toContain(view.retrievedAtUTC);
});

it.each(['zh', 'en'] as const)('does not add entries to a missing or empty supplement in %s', (locale) => {
  state.locale = locale;
  const view = fixture();
  view.games = [];
  expect(renderToStaticMarkup(<EspnScoreboard view={view} supplemental />)).toBe('');
  view.state = 'unavailable';
  const html = renderToStaticMarkup(<EspnScoreboard view={view} supplemental />);
  expect(html).toContain(locale === 'zh' ? '已确认的 NBA 记录仍可查看' : 'Confirmed NBA records remain visible');
  expect(html).not.toContain('href=');
});

it.each([
  ['zh', '森林狼', '凯尔特人', '客队', '主队'],
  ['en', 'Timberwolves', 'Celtics', 'away team', 'home team'],
])('shows verified short names and codes independently of provider labels (%s)', (locale, away, home, awaySide, homeSide) => {
  state.locale = locale;
  const view = fixture();
  Object.assign(view.games[0].away, {
    id: '16', abbreviation: 'MIN', tricode: 'MIN', name: 'Minnesota Timberwolves ' + 'LongSuffix'.repeat(6),
  });
  Object.assign(view.games[0].home, { id: '2', abbreviation: 'BOS', tricode: 'BOS', name: 'Los Angeles Lakers' });
  const html = renderToStaticMarkup(<EspnScoreboard view={view} />);
  const teams = Array.from(html.matchAll(/<a\b([^>]*)>(.*?)<\/a>/g))
    .filter(([, attributes]) => attributes.includes('href="/team/'));
  expect(teams).toHaveLength(2);
  for (const [i, [code, localized, side]] of [['MIN', away, awaySide], ['BOS', home, homeSide]].entries()) {
    const [, attributes, content] = teams[i];
    expect(attributes).toContain(`href="/team/${code}"`);
    expect(attributes).toMatch(new RegExp(`aria-label="[^"]*${localized}[^"]*${side}`));
    expect(content).toContain(`>${localized}<`);
    expect(content).toContain(`>${code}<`);
    const text = content.replace(/<[^>]*>/g, '');
    expect(text).not.toContain('LongSuffix');
    expect(text).not.toContain('Lakers');
    expect(attributes).not.toContain('Lakers');
  }
});

it.each(['zh', 'en'])('drops explicit other-team suffixes from the title and accessible name in %s', locale => {
  state.locale = locale;
  for (const suffix of ['Los Angeles Lakers', 'lAkErS!', '(ｌａｌ)', '联赛：湖人队', 'trail—blazers']) {
    const view = fixture();
    Object.assign(view.games[0].away, {
      id: '16', abbreviation: 'MIN', tricode: 'MIN', name: `Minnesota Timberwolves ${suffix}`,
    });
    Object.assign(view.games[0].home, { id: '13', abbreviation: 'LAL', tricode: 'LAL', name: 'Los Angeles Lakers' });
    const html = renderToStaticMarkup(<EspnScoreboard view={view} />);
    const away = Array.from(html.matchAll(/<a\b([^>]*)>(.*?)<\/a>/g))
      .find(([, attributes]) => attributes.includes('href="/team/MIN"'));
    expect(away, suffix).toBeDefined();
    const [, attributes, content] = away!;
    expect(attributes, suffix).toContain(locale === 'zh'
      ? 'aria-label="MIN · Minnesota Timberwolves · 森林狼 · 查看客队资料"'
      : 'aria-label="MIN · Minnesota Timberwolves · View away team"');
    expect(content, suffix).toContain('title="Minnesota Timberwolves"');
    expect(content, suffix).toContain(locale === 'zh' ? '>森林狼<' : '>Timberwolves<');
    expect(content, suffix).toContain('>MIN<');
    expect(html).toContain('href="/team/LAL"');
  }
});

it('keeps non-conflicting supplier context without interpreting team-code substrings as words', () => {
  const view = fixture();
  const context = 'Utah Jazz Touring Exhibit LALala PORtrait Long name';
  view.games[0].away.name = context;
  const html = renderToStaticMarkup(<EspnScoreboard view={view} />);
  expect(html).toContain(`aria-label="UTA · ${context} · 爵士 · 查看客队资料"`);
  expect(html).toContain(`title="${context}"`);
});
