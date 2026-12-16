import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
const state=vi.hoisted(()=>({items:[] as unknown[],locale:'en', pendingHref: null as string | null}));
vi.mock('react',async original=>({...await original<typeof import('react')>(),useState:()=>[state.items,vi.fn()],useEffect:()=>{}}));
vi.mock('@/components/LocaleProvider',()=>({useLocale:()=>({locale:state.locale})}));
// Link's prefetch option is router-only, so expose it on the actual rendered anchor in this test.
vi.mock("next/link", async original => {
  const { default: Link } = await original<typeof import("next/link")>();
  const { createContext, useContext } = await vi.importActual<typeof import("react")>("react");
  const Status = createContext(false);
  return {
    useLinkStatus: () => ({ pending: useContext(Status) }),
    default: (props: ComponentProps<typeof Link>) =>
      createElement(Link, { ...props, "data-prefetch": String(props.prefetch) } as ComponentProps<typeof Link>,
        createElement(Status.Provider, { value: props.href === state.pendingHref }, props.children)),
  };
});
import RecentlyViewed from '@/components/RecentlyViewed';
beforeEach(()=>{state.locale='en';state.pendingHref=null;state.items=[{kind:'game',id:'004250040',label:'Finals',ts:1},{kind:'game',id:'0042500405',label:'Game5',ts:2},{kind:'series',id:'004250011',label:'Round1',ts:3}];});
it.each(['en','zh'])('recent links route actual and legacy series safely in %s',locale=>{state.locale=locale;const html=renderToStaticMarkup(RecentlyViewed());expect(html).toContain('href="/series/004250040"');expect(html).toContain('href="/series/004250011"');expect(html).toContain('href="/game/0042500405"');expect(html).not.toContain('href="/game/004250040"');expect(html).toContain(locale==='zh'?'系列赛':'Series');});
it('series detail records the series kind',()=>{const source=readFileSync('src/app/series/[id]/page.tsx','utf8');expect(source).toMatch(/<RecentVisitTracker\s+kind="series"/);});
it('unknown persisted shapes cannot render unsafe hrefs',()=>{state.items=[{kind:'bad',id:'../../evil',label:'Bad',ts:1}];expect(renderToStaticMarkup(RecentlyViewed())).not.toContain('href=');});

it.each(["en", "zh"])("links all recent detail types without preparing their routes in %s", locale => {
  state.locale = locale;
  state.items = [
    { kind: "player", id: "201939", label: "Stephen Curry", ts: 4 },
    { kind: "team", id: "GSW", label: "Golden State", ts: 3 },
    { kind: "game", id: "0042500405", label: "Game 5", ts: 2 },
    { kind: "series", id: "004250040", label: "Finals", ts: 1 },
  ];
  const html = renderToStaticMarkup(RecentlyViewed());
  expect(html).toContain(locale === "zh" ? "最近浏览" : "Recently viewed");
  const links = [...html.matchAll(/<a\b[^>]*>/g)].map(([anchor]) => ({
    href: anchor.match(/\bhref="([^"]+)"/)?.[1],
    name: anchor.match(/\baria-label="([^"]+)"/)?.[1],
    prefetch: anchor.match(/\bdata-prefetch="([^"]+)"/)?.[1],
  }));
  const action = locale === "zh" ? "查看" : "View";
  expect(links).toEqual([
    { href: "/player/201939", name: `${action} Stephen Curry`, prefetch: "false" },
    { href: "/team/GSW", name: `${action} Golden State`, prefetch: "false" },
    { href: "/game/0042500405", name: `${action} Game 5`, prefetch: "false" },
    { href: "/series/004250040", name: `${action} Finals`, prefetch: "false" },
  ]);
});

it.each(["en", "zh"])("marks only the pending destination and clears it when navigation settles in %s", locale => {
  state.locale = locale;
  const opening = locale === "zh" ? "打开中…" : "Opening…";
  const render = () => renderToStaticMarkup(RecentlyViewed());
  const status = (html: string, label: string) => {
    const target = [...html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/g)].find(([link]) =>
      link.includes(`aria-label="${locale === "zh" ? "查看" : "View"} ${label}"`))?.[0];
    expect(target).toBeDefined();
    expect(target).toContain(`>${label}</p>`);
    return target;
  };

  expect(render()).not.toContain(opening);
  state.pendingHref = "/game/0042500405";
  let html = render();
  expect(status(html, "Game5")).toContain(opening);
  expect(status(html, "Finals")).not.toContain(opening);
  expect(html.match(new RegExp(opening, "g"))).toHaveLength(1);

  state.pendingHref = "/series/004250040";
  html = render();
  expect(status(html, "Finals")).toContain(opening);
  expect(status(html, "Game5")).not.toContain(opening);

  state.pendingHref = null;
  expect(render()).not.toContain(opening);
});
