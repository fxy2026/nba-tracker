import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '@/locales/en';
import zh from '@/locales/zh';

type Effect = { run: () => void | (() => void); deps?: readonly unknown[]; cleanup?: () => void };
type Hook =
  | { kind: 'state'; value: unknown; set: (value: unknown) => void }
  | { kind: 'ref'; value: { current: unknown } }
  | { kind: 'effect'; value: Effect }
  | { kind: 'callback'; fn: unknown; deps: readonly unknown[] };
const runtime = vi.hoisted(() => ({
  hooks: [] as Hook[], cursor: 0, effects: [] as { index: number; effect: Effect; old?: Effect }[],
  dirty: true, mounted: true, lateSetters: 0, query: '', autoAcknowledge: true,
  locale: 'en', toast: vi.fn(),
}));

// Execute the component's actual effects with React's commit ordering: all
// changed cleanups, then all setups, then a rerender. Refs and setters persist.
// This is an effect/handler fixture, not a substitute for the live browser repro.
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useId: () => 'compare-url-test-picker',
  useState: (initial: unknown) => {
    const index = runtime.cursor++;
    let slot = runtime.hooks[index];
    if (!slot) {
      const state: Extract<Hook, { kind: 'state' }> = {
        kind: 'state', value: typeof initial === 'function' ? initial() : initial,
        set(value) {
          if (!runtime.mounted) { runtime.lateSetters++; return; }
          const next = typeof value === 'function' ? value(state.value) : value;
          if (!Object.is(next, state.value)) { state.value = next; runtime.dirty = true; }
        },
      };
      runtime.hooks[index] = slot = state;
    }
    if (slot.kind !== 'state') throw new Error('Hook order changed');
    return [slot.value, slot.set];
  },
  useRef: (initial: unknown) => {
    const index = runtime.cursor++;
    runtime.hooks[index] ??= { kind: 'ref', value: { current: initial } };
    const slot = runtime.hooks[index];
    if (slot.kind !== 'ref') throw new Error('Hook order changed');
    return slot.value;
  },
  useCallback: (fn: unknown, deps: readonly unknown[]) => {
    const index = runtime.cursor++;
    const old = runtime.hooks[index];
    if (!old || old.kind !== 'callback' || deps.some((d, i) => !Object.is(d, old.deps[i]))) {
      runtime.hooks[index] = { kind: 'callback', fn, deps };
    }
    return (runtime.hooks[index] as Extract<Hook, { kind: 'callback' }>).fn;
  },
  useEffect: (run: Effect['run'], deps?: readonly unknown[]) => {
    const index = runtime.cursor++;
    const slot = runtime.hooks[index];
    const old = slot?.kind === 'effect' ? slot.value : undefined;
    if (!old || !deps || deps.length !== old.deps?.length || deps.some((d, i) => !Object.is(d, old.deps?.[i]))) {
      runtime.effects.push({ index, effect: { run, deps }, old });
    }
  },
  useLayoutEffect: (run: Effect['run'], deps?: readonly unknown[]) => {
    const index = runtime.cursor++;
    const slot = runtime.hooks[index];
    const old = slot?.kind === 'effect' ? slot.value : undefined;
    if (!old || !deps || deps.length !== old.deps?.length || deps.some((d, i) => !Object.is(d, old.deps?.[i]))) {
      runtime.effects.push({ index, effect: { run, deps }, old });
    }
  },
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(runtime.query) }));
vi.mock('@/components/LocaleProvider', () => ({ useLocale: () => ({ locale: runtime.locale, t: runtime.locale === 'zh' ? zh : en }) }));
vi.mock('@/components/ToastProvider', () => ({ useToast: () => ({ toast: runtime.toast }) }));
import CompareClient, { ThreeWayCompare, type PlayerData } from '@/app/compare/CompareClient';

type BoxProps = {
  preferredPlayerId?: number | null; linkPhase?: string; onLinkRetry?: () => void;
  earlyDraft?: string | null; onEarlyDraft?: (value: string) => void;
  searchPhase?: string; onRetry?: () => void;
  player: PlayerData | null; query: string; results: PlayerData[]; compact?: boolean;
  onPick: (p: PlayerData) => void; onQuery: (q: string) => void; onClear?: () => void;
};
const base = { teamAbbr: 'CHI', teamName: 'Bulls', teamCity: 'Chicago', jersey: '', position: '', pts: 30, reb: 6, ast: 5 };
const wilt: PlayerData = { ...base, personId: 76375, firstName: 'Wilt', lastName: 'Chamberlain', iconicId: '76375-1961', isIconicSeason: true, season: '1961-62', seasonYear: 1961 };
const jordan: PlayerData = { ...base, personId: 893, firstName: 'Michael', lastName: 'Jordan', iconicId: '893-1995', isIconicSeason: true, season: '1995-96', seasonYear: 1995 };
const curry: PlayerData = { ...base, personId: 201939, firstName: 'Stephen', lastName: 'Curry', indexProvenance: { source: 'bundled-archive', season: '2025-26', stale: true, retrievedAt: null } };
const currySeason: PlayerData = { ...curry, iconicId: '201939-2015', isIconicSeason: true, season: '2015-16', seasonYear: 2015, story: 'The complete selected record' };
const records = new Map([wilt, jordan, curry, currySeason].map(p => [p.iconicId ?? String(p.personId), p]));
const historicSeasons = [
  ['901-1992', { ...base, personId: 787, firstName: 'Charles', lastName: 'Barkley', iconicId: '787-1992', isIconicSeason: true, season: '1992-93', seasonYear: 1992 }],
  ['77506-1961', { ...base, personId: 600015, firstName: 'Oscar', lastName: 'Robertson', iconicId: '600015-1961', isIconicSeason: true, season: '1961-62', seasonYear: 1961 }],
  ['78318-1977', { ...base, personId: 78450, firstName: 'Bill', lastName: 'Walton', iconicId: '78450-1977', isIconicSeason: true, season: '1977-78', seasonYear: 1977 }],
] as const;
const searchId = (url: string) => new URL(url, 'https://example.test').searchParams.get('id') ?? '';
function installHistoricalLookups() {
  // The real lookup route returns the formal ID for either spelling.
  fetcher.mockImplementation(async (url: string) => {
    const id = searchId(url);
    const match = historicSeasons.find(([alias, player]) => id === alias || id === player.iconicId);
    return response(match?.[1] ?? records.get(id) ?? null);
  });
}
const pairA = 'p1=76375-1961&p2=893-1995';
const pairB = 'p1=893-1995&p2=76375-1961';
let tree: ReactNode;
let history: string[];
let historyIndex: number;
let actualURL: URL;
let replace: ReturnType<typeof vi.fn>;
let fetcher: ReturnType<typeof vi.fn>;

function nodes(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  return [node as ReactElement<Record<string, unknown>>, ...nodes(node.props.children)];
}
function boxes(): BoxProps[] {
  return nodes(tree).filter(n => typeof n.type === 'function' && n.type.name === 'PlayerSearchBox').map(n => n.props as unknown as BoxProps);
}
const ids = () => boxes().map(b => b.player?.iconicId ?? b.player?.personId ?? null);
function flush() {
  for (let renders = 0; runtime.dirty; renders++) {
    if (renders > 40) throw new Error('Effects did not settle');
    runtime.dirty = false; runtime.cursor = 0; runtime.effects = [];
    tree = CompareClient();
    const effects = runtime.effects;
    for (const pending of effects) pending.old?.cleanup?.();
    for (const pending of effects) {
      const cleanup = pending.effect.run();
      runtime.hooks[pending.index] = { kind: 'effect', value: { ...pending.effect, cleanup: cleanup || undefined } };
    }
  }
}
async function settle() {
  for (let i = 0; i < 10; i++) { await Promise.resolve(); flush(); }
}
function acknowledge(query = actualURL.search.slice(1)) { runtime.query = query; runtime.dirty = true; flush(); }
function moveTo(query: string) {
  actualURL = new URL(`/compare${query ? `?${query}` : ''}`, 'https://example.test');
  acknowledge();
}
function navigate(query: string) {
  history.splice(historyIndex + 1); history.push(query); historyIndex++;
  moveTo(query);
}
function back() { expect(historyIndex).toBeGreaterThan(0); moveTo(history[--historyIndex]); }
function forward() { expect(historyIndex).toBeLessThan(history.length - 1); moveTo(history[++historyIndex]); }
function pick(slot: number, player: PlayerData) { boxes()[slot].onPick(player); flush(); }
function type(slot: number, query: string) { boxes()[slot].onQuery(query); flush(); }
function swap() {
  const button = nodes(tree).find(n => n.type === 'button' && n.props.title === en.comparePage.swapPlayers);
  (button!.props.onClick as () => void)(); flush();
}
function preset(label: string) {
  const button = nodes(tree).find(n => n.type === 'button' && n.props.children === label);
  (button!.props.onClick as (event: { isTrusted: boolean; detail: number }) => void)({ isTrusted: false, detail: 1 }); flush();
}
function response(player: PlayerData | null) { return { ok: true, json: async () => ({ data: player }) }; }
function contentText(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(contentText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return contentText(node.props.children);
  return typeof node === 'string' || typeof node === 'number' ? String(node) : '';
}
function choice(name: string) {
  const button = nodes(tree).find(node => node.type === 'button' && contentText(node) === name);
  if (!button) throw new Error(`Missing choice: ${name}`);
  return button;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
function mount(query = '') {
  history = [query]; historyIndex = 0;
  actualURL = new URL(`/compare${query ? `?${query}` : ''}`, 'https://example.test');
  runtime.query = query; flush();
}
function unmount() {
  if (!runtime.mounted) return;
  for (const slot of runtime.hooks) if (slot?.kind === 'effect') slot.value.cleanup?.();
  runtime.mounted = false;
}
function replayEffects() {
  const effects = runtime.hooks.filter((h): h is Extract<Hook, { kind: 'effect' }> => h.kind === 'effect');
  for (const slot of effects) slot.value.cleanup?.();
  for (const slot of effects) slot.value.cleanup = slot.value.run() || undefined;
  flush();
}

beforeEach(() => {
  runtime.hooks = []; runtime.cursor = 0; runtime.effects = []; runtime.dirty = true;
  runtime.mounted = true; runtime.lateSetters = 0; runtime.query = ''; runtime.autoAcknowledge = true;
  runtime.locale = 'en'; runtime.toast.mockReset();
  vi.useFakeTimers();
  replace = vi.fn((_state: unknown, _title: string, url: string) => {
    actualURL = new URL(url, actualURL); history[historyIndex] = actualURL.search.slice(1);
    if (runtime.autoAcknowledge) { runtime.query = actualURL.search.slice(1); runtime.dirty = true; }
  });
  vi.stubGlobal('window', { get location() { return actualURL; }, history: { replaceState: replace } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  fetcher = vi.fn(async (url: string) => response(records.get(new URL(url, 'https://example.test').searchParams.get('id') ?? '') ?? null));
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => { unmount(); vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('Compare choice accessibility', () => {
  it('exposes both choices as unpressed before choosing', async () => {
    mount(pairA); await settle();
    expect(choice('Wilt Chamberlain').props['aria-pressed']).toBe(false);
    expect(choice('Michael Jordan').props['aria-pressed']).toBe(false);
  });

  it.each(['p1', 'p2'] as const)('exposes the restored %s choice', async stored => {
    vi.stubGlobal('localStorage', { getItem: () => stored, setItem: vi.fn() });
    mount(pairA); await settle();
    expect(choice('Wilt Chamberlain').props['aria-pressed']).toBe(stored === 'p1');
    expect(choice('Michael Jordan').props['aria-pressed']).toBe(stored === 'p2');
  });

  it('updates the pressed state when switching choices', async () => {
    mount(pairA); await settle();
    (choice('Wilt Chamberlain').props.onClick as () => void)(); flush();
    expect(choice('Wilt Chamberlain').props['aria-pressed']).toBe(true);
    expect(choice('Michael Jordan').props['aria-pressed']).toBe(false);
    (choice('Michael Jordan').props.onClick as () => void)(); flush();
    expect(choice('Wilt Chamberlain').props['aria-pressed']).toBe(false);
    expect(choice('Michael Jordan').props['aria-pressed']).toBe(true);
    expect(localStorage.setItem).toHaveBeenLastCalledWith('compare-pick:76375-1961:893-1995', 'p2');
  });
});

describe.each(['en', 'zh'] as const)('Compare choice persistence feedback in %s', locale => {
  const savedBadge = locale === 'zh' ? '已记录于本设备' : 'Saved on this device';
  const unsavedBadge = locale === 'zh' ? '无法保存到本设备' : 'Could not save on this device';
  const savedToast = (name: string) => locale === 'zh' ? `已记录: ${name}` : `Saved pick: ${name}`;
  const unsavedToast = (name: string) => locale === 'zh'
    ? `已选择 ${name}，但无法保存到本设备。`
    : `Selected ${name}, but could not save on this device.`;
  const select = (name: string) => { (choice(name).props.onClick as () => void)(); flush(); };

  beforeEach(() => { runtime.locale = locale; });

  it.each(['SecurityError', 'QuotaExceededError'])('keeps the current choice without claiming it was saved after %s', async error => {
    const setItem = vi.fn(() => { throw new DOMException('Storage unavailable', error); });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem });
    mount(pairA); await settle();
    for (const name of ['Wilt Chamberlain', 'Michael Jordan']) {
      select(name);
      expect(choice(name).props['aria-pressed']).toBe(true);
      expect(choice(name === 'Wilt Chamberlain' ? 'Michael Jordan' : 'Wilt Chamberlain').props['aria-pressed']).toBe(false);
      expect(contentText(tree)).toContain(unsavedBadge);
      expect(contentText(tree)).not.toContain(savedBadge);
      expect(runtime.toast).toHaveBeenLastCalledWith(unsavedToast(name), 'warning');
    }
    expect(setItem).toHaveBeenLastCalledWith('compare-pick:76375-1961:893-1995', 'p2');
  });

  it('keeps successful persistence and its success feedback', async () => {
    mount(pairA); await settle();
    select('Wilt Chamberlain');
    expect(localStorage.setItem).toHaveBeenLastCalledWith('compare-pick:76375-1961:893-1995', 'p1');
    expect(contentText(tree)).toContain(savedBadge);
    expect(contentText(tree)).not.toContain(unsavedBadge);
    expect(runtime.toast).toHaveBeenLastCalledWith(savedToast('Wilt Chamberlain'), 'success');
  });

  it.each(['p1', 'p2'] as const)('shows the saved badge only for a valid restored %s choice', async stored => {
    vi.stubGlobal('localStorage', { getItem: () => stored, setItem: vi.fn() });
    mount(pairA); await settle();
    expect(contentText(tree)).toContain(savedBadge);
    expect(choice(stored === 'p1' ? 'Wilt Chamberlain' : 'Michael Jordan').props['aria-pressed']).toBe(true);
    expect(runtime.toast).not.toHaveBeenCalled();
  });

  it.each([null, 'invalid'])('does not report a saved choice for storage value %s', async stored => {
    vi.stubGlobal('localStorage', { getItem: () => stored, setItem: vi.fn() });
    mount(pairA); await settle();
    expect(contentText(tree)).not.toContain(savedBadge);
    expect(contentText(tree)).not.toContain(unsavedBadge);
    expect(choice('Wilt Chamberlain').props['aria-pressed']).toBe(false);
    expect(choice('Michael Jordan').props['aria-pressed']).toBe(false);
  });

  it('can retry the same session-only choice after storage recovers', async () => {
    const setItem = vi.fn().mockImplementationOnce(() => { throw new DOMException('Full', 'QuotaExceededError'); });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem });
    mount(pairA); await settle();
    select('Wilt Chamberlain');
    expect(contentText(tree)).toContain(unsavedBadge);
    select('Wilt Chamberlain');
    expect(setItem).toHaveBeenCalledTimes(2);
    expect(contentText(tree)).toContain(savedBadge);
    expect(contentText(tree)).not.toContain(unsavedBadge);
    expect(runtime.toast).toHaveBeenLastCalledWith(savedToast('Wilt Chamberlain'), 'success');
  });

  it('downgrades saved feedback when changing a persisted pick fails, and restores the real saved pick on return', async () => {
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === 'compare-pick:76375-1961:893-1995' ? 'p1' : null,
      setItem: vi.fn(() => { throw new DOMException('Full', 'QuotaExceededError'); }),
    });
    mount(pairA); await settle();
    expect(contentText(tree)).toContain(savedBadge);
    select('Michael Jordan');
    expect(contentText(tree)).toContain(unsavedBadge);
    expect(contentText(tree)).not.toContain(savedBadge);
    expect(choice('Michael Jordan').props['aria-pressed']).toBe(true);
    navigate(pairB); await settle();
    expect(contentText(tree)).not.toContain(savedBadge);
    expect(contentText(tree)).not.toContain(unsavedBadge);
    back(); await settle();
    expect(choice('Wilt Chamberlain').props['aria-pressed']).toBe(true);
    expect(contentText(tree)).toContain(savedBadge);
    expect(contentText(tree)).not.toContain(unsavedBadge);
  });

  it('describes a failed save attempt accurately even when the same choice was already saved', async () => {
    const getItem = vi.fn(() => 'p1');
    vi.stubGlobal('localStorage', {
      getItem,
      setItem: vi.fn(() => { throw new DOMException('Full', 'QuotaExceededError'); }),
    });
    mount(pairA); await settle();
    expect(contentText(tree)).toContain(savedBadge);
    select('Wilt Chamberlain');
    expect(choice('Wilt Chamberlain').props['aria-pressed']).toBe(true);
    expect(getItem()).toBe('p1');
    expect(contentText(tree)).toContain(unsavedBadge);
    expect(runtime.toast).toHaveBeenLastCalledWith(unsavedToast('Wilt Chamberlain'), 'warning');
  });

  it('clears the previous pair choice when storage reads become blocked', async () => {
    const getItem = vi.fn((): string | null => 'p1');
    vi.stubGlobal('localStorage', { getItem, setItem: vi.fn() });
    mount(pairA); await settle();
    expect(contentText(tree)).toContain(savedBadge);
    getItem.mockImplementation(() => { throw new DOMException('Blocked', 'SecurityError'); });
    navigate(pairB); await settle();
    expect(contentText(tree)).not.toContain(savedBadge);
    expect(contentText(tree)).not.toContain(unsavedBadge);
    expect(choice('Wilt Chamberlain').props['aria-pressed']).toBe(false);
    expect(choice('Michael Jordan').props['aria-pressed']).toBe(false);
  });
});

describe('Compare URL navigation and real selection handlers', () => {
  it('hydrates an initial mixed-source pair without rewriting the incoming URL', async () => {
    mount('p1=76375-1961&p2=201939'); await settle();
    expect(ids().slice(0, 2)).toEqual(['76375-1961', 201939]);
    expect(replace).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('restores Back and Forward instead of replacing the earlier comparison', async () => {
    mount(pairA); await settle();
    navigate(''); await settle();
    expect(ids()).toEqual([null, null]);
    pick(0, jordan); pick(1, wilt); await settle();
    expect(history).toEqual([pairA, pairB]);
    back(); await settle();
    expect(ids().slice(0, 2)).toEqual(['76375-1961', '893-1995']);
    expect(history).toEqual([pairA, pairB]);
    forward(); await settle();
    expect(ids().slice(0, 2)).toEqual(['893-1995', '76375-1961']);
    expect(replace).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledTimes(2); // cached records, no navigation fanout
  });

  it('restores pair to triple to pair to bare queries, including absent slots', async () => {
    mount(pairA); await settle();
    navigate(`${pairA}&p3=201939-2015`); await settle();
    expect(ids()).toEqual(['76375-1961', '893-1995', '201939-2015']);
    back(); await settle(); expect(ids()).toEqual(['76375-1961', '893-1995', null]);
    forward(); await settle(); expect(boxes()[2].player).toEqual(currySeason);
    navigate('p2=201939'); await settle(); expect(ids()).toEqual([null, 201939, null]);
    navigate(''); await settle(); expect(ids()).toEqual([null, null]);
    expect(replace).not.toHaveBeenCalled();
  });

  it('preserves swap, full onSelect records, third-player removal and typed drafts', async () => {
    mount(pairA); await settle();
    swap(); await settle(); expect(actualURL.search).toBe(`?${pairB}`);
    pick(2, currySeason); await settle(); expect(boxes()[2].player).toEqual(currySeason);
    boxes()[2].onClear!(); flush(); await settle(); expect(ids()).toEqual(['893-1995', '76375-1961', null]);
    type(0, 'Curry'); await settle();
    expect(boxes()[0].query).toBe('Curry'); expect(actualURL.search).toBe('?p2=76375-1961');
    expect(fetcher).toHaveBeenCalledTimes(2);
    preset('LeBron vs Curry'); await settle();
    expect(actualURL.search).toBe(''); expect(boxes().map(b => b.query)).toEqual(['LeBron', 'Curry']);
  });

  it('ignores obsolete acknowledgements after two rapid local edits', async () => {
    mount(); await settle(); runtime.autoAcknowledge = false;
    const initialBoxes = boxes();
    initialBoxes[0].onPick(wilt); initialBoxes[1].onPick(jordan); flush();
    expect(actualURL.search).toBe(`?${pairA}`);
    acknowledge('p1=76375-1961'); await settle();
    expect(ids().slice(0, 2)).toEqual(['76375-1961', '893-1995']);
    acknowledge(pairA); await settle();
    expect(ids().slice(0, 2)).toEqual(['76375-1961', '893-1995']);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('does not substitute career records for the same player’s iconic season', async () => {
    mount('p1=201939'); await settle();
    navigate('p1=201939-2015'); await settle();
    expect(boxes()[0].player).toEqual(currySeason);
    expect(fetcher).toHaveBeenCalledTimes(2);
    back(); await settle(); expect(boxes()[0].player).toEqual(curry);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});


describe('Compare verified historical season links', () => {
  const [barkleyAlias, barkley] = historicSeasons[0];

  it.each(historicSeasons.flatMap(([alias, player]) => [0, 1, 2].map(slot =>
    ({ alias, player, slot, name: `p${slot + 1}` }),
  )))('shows $alias in $name, without rewriting the link or refetching its formal ID', async ({ alias, player, slot }) => {
    installHistoricalLookups();
    const lineup = [wilt, jordan, currySeason];
    lineup[slot] = player;
    const url = lineup.map((p, index) => `p${index + 1}=${index === slot ? alias : p.iconicId}`).join('&');
    const formal = url.replace(alias, player.iconicId);
    mount(url); await settle();
    expect(boxes().map(b => b.player)).toEqual(lineup);
    expect(actualURL.search).toBe(`?${url}`);
    expect(fetcher.mock.calls.map(([url]) => searchId(url))).toEqual(lineup.map(p => p.iconicId));
    navigate(formal); await settle();
    expect(boxes().map(b => b.player)).toEqual(lineup);
    back(); await settle(); expect(boxes().map(b => b.player)).toEqual(lineup);
    forward(); await settle(); expect(boxes().map(b => b.player)).toEqual(lineup);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(history).toEqual([url, formal]); expect(replace).not.toHaveBeenCalled();
  });

  it('shares the original pair and moves the old link on swap without another lookup', async () => {
    installHistoricalLookups();
    const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
    vi.stubGlobal('navigator', { clipboard });
    mount(`p1=${barkleyAlias}&p2=${jordan.iconicId}`); await settle();
    const share = nodes(tree).find(node => node.type === 'button' && node.props['aria-label'] === 'Share comparison');
    expect(share).toBeDefined();
    await (share!.props.onClick as () => Promise<void>)();
    expect(clipboard.writeText).toHaveBeenCalledWith(actualURL.href);
    swap(); await settle();
    expect(ids().slice(0, 2)).toEqual([jordan.iconicId, barkley.iconicId]);
    expect(actualURL.search).toBe(`?p1=${jordan.iconicId}&p2=${barkleyAlias}`);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('reuses one pending lookup for both URL spellings, even across a slot change', async () => {
    const pending = deferred<ReturnType<typeof response>>();
    fetcher.mockReturnValue(pending.promise);
    mount(`p1=${barkleyAlias}`);
    const signal = fetcher.mock.calls[0][1].signal as AbortSignal;
    navigate(`p1=${barkley.iconicId}&p2=${barkleyAlias}`);
    swap();
    expect(actualURL.search).toBe(`?p1=${barkleyAlias}&p2=${barkley.iconicId}`);
    expect(signal.aborted).toBe(false); expect(fetcher).toHaveBeenCalledTimes(1);
    pending.resolve(response(barkley)); await settle();
    expect(ids().slice(0, 2)).toEqual([barkley.iconicId, barkley.iconicId]);
    back(); await settle();
    expect(boxes()[0].player).toEqual(barkley); expect(boxes()[1].player).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('drops a late aliased response after switching to a different comparison', async () => {
    const body = deferred<{ data: PlayerData }>();
    fetcher.mockImplementation(async (url: string) => searchId(url) === jordan.iconicId
      ? response(jordan)
      : { ok: true, json: () => body.promise });
    mount(`p1=${barkleyAlias}`); await settle();
    const signal = fetcher.mock.calls[0][1].signal as AbortSignal;
    navigate(`p1=${jordan.iconicId}`); await settle();
    body.resolve({ data: barkley }); await settle();
    expect(signal.aborted).toBe(true);
    expect(ids().slice(0, 2)).toEqual([jordan.iconicId, null]);
    expect(replace).not.toHaveBeenCalled();
  });

  it.each([
    { requested: '901', returned: barkley },
    { requested: '901-1991', returned: barkley },
    { requested: 'unknown-1992', returned: barkley },
    { requested: barkleyAlias, returned: { ...barkley, iconicId: undefined, isIconicSeason: false, isLegend: true } },
    { requested: barkleyAlias, returned: { ...barkley, personId: 901 } },
    { requested: barkleyAlias, returned: { ...barkley, seasonYear: 1991, season: '1991-92' } },
    { requested: barkleyAlias, returned: { ...barkley, season: '1991-92' } },
    { requested: barkleyAlias, returned: { ...barkley, isIconicSeason: false } },
  ])('rejects an unverified record for $requested ($returned.personId $returned.season $returned.isIconicSeason)', async ({ requested, returned }) => {
    fetcher.mockResolvedValue(response(returned));
    mount(`p1=${requested}`); await settle();
    expect(ids()).toEqual([null, null]);
    expect(actualURL.search).toBe(`?p1=${requested}`);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls.map(([url]) => searchId(url))).toEqual([requested === barkleyAlias ? barkley.iconicId : requested]);
  });

  it('leaves a successful lookup for a bare ID untouched', async () => {
    const separateCareer = { ...base, personId: 901, firstName: 'Other', lastName: 'Player', isLegend: true };
    fetcher.mockResolvedValue(response(separateCareer));
    mount('p1=901'); await settle();
    expect(boxes()[0].player).toEqual(separateCareer);
    expect(fetcher.mock.calls.map(([url]) => searchId(url))).toEqual(['901']);
  });

  it.each(['en', 'zh'] as const)('does not declare a three-way winner across different periods in %s', async locale => {
    runtime.locale = locale; installHistoricalLookups();
    mount(`p1=${barkleyAlias}&p2=${jordan.iconicId}&p3=${wilt.iconicId}`); await settle();
    const comparison = nodes(tree).find(node => node.type === ThreeWayCompare);
    expect(comparison).toBeDefined();
    const text = contentText(ThreeWayCompare(comparison!.props as Parameters<typeof ThreeWayCompare>[0]));
    expect(text).toContain(locale === 'zh' ? '数据时期不同或未知，无法判定整体领先者' : 'Different or unknown periods: overall comparison unavailable');
    expect(text).not.toMatch(/leads \d\/\d categories|统治 \d\/\d 项数据/);
  });
});

describe('Compare pending lookup and effect cleanup', () => {
  it.each([0, 1, 2])('clears slot %s old suggestions immediately when its draft changes', async slot => {
    fetcher.mockImplementation((url: string) => Promise.resolve(url.includes('?q=')
      ? { ok: true, json: async () => ({ data: [curry] }) }
      : response(records.get(new URL(url, 'https://example.test').searchParams.get('id') ?? '') ?? null)));
    mount(slot === 2 ? pairA : ''); await settle();
    type(slot, 'Curry'); await vi.advanceTimersByTimeAsync(300); await settle();
    expect(boxes()[slot].results).toEqual([curry]);
    type(slot, 'Jordan');
    expect(boxes()[slot].results).toEqual([]);
    expect(boxes()[slot].query).toBe('Jordan');
  });

  it('keeps completed autocomplete results attached to their swapped drafts', async () => {
    fetcher.mockImplementation((url: string) => Promise.resolve({ ok: true, json: async () => ({ data: url.includes('Curry') ? [curry] : [jordan] }) }));
    mount(); await settle(); type(0, 'Curry'); type(1, 'Jordan');
    await vi.advanceTimersByTimeAsync(300); await settle();
    swap();
    expect(boxes().map(b => [b.query, b.results])).toEqual([['Jordan', [jordan]], ['Curry', [curry]]]);
  });

  it('clears old results when a preset supplies a different draft', async () => {
    fetcher.mockResolvedValue({ ok: true, json: async () => ({ data: [jordan] }) });
    mount(); await settle(); type(0, 'Jordan'); type(1, 'Jordan');
    await vi.advanceTimersByTimeAsync(300); await settle();
    preset('LeBron vs Curry');
    expect(boxes().map(b => b.results)).toEqual([[], []]);
  });

  it('reapplying a preset resets picker dismissal even when both queries stay unchanged', async () => {
    fetcher.mockResolvedValue({ ok: true, json: async () => ({ data: [curry] }) });
    mount(); await settle(); preset('LeBron vs Curry');
    await vi.advanceTimersByTimeAsync(300); await settle();
    const oldKeys = nodes(tree).filter(n => typeof n.type === 'function' && n.type.name === 'PlayerSearchBox').map(n => n.key);
    preset('LeBron vs Curry');
    const newKeys = nodes(tree).filter(n => typeof n.type === 'function' && n.type.name === 'PlayerSearchBox').map(n => n.key);
    expect(newKeys[0]).not.toBe(oldKeys[0]); expect(newKeys[1]).not.toBe(oldKeys[1]);
    expect(boxes().map(b => [b.query, b.results])).toEqual([['LeBron', [curry]], ['Curry', [curry]]]);
  });

  it('does not commit a superseded autocomplete body over a newer draft', async () => {
    const old = deferred<{ data: PlayerData[] }>();
    fetcher.mockImplementation((url: string) => Promise.resolve({ ok: true, json: () => url.includes('Curry') ? old.promise : Promise.resolve({ data: [jordan] }) }));
    mount(); await settle(); type(0, 'Curry'); await vi.advanceTimersByTimeAsync(300); await settle();
    const signal = fetcher.mock.calls[0][1].signal as AbortSignal;
    type(0, 'Jordan'); await vi.advanceTimersByTimeAsync(300); await settle();
    old.resolve({ data: [curry] }); await settle();
    expect(signal.aborted).toBe(true); expect(boxes()[0].results).toEqual([jordan]);
  });

  it('ignores a superseded response even when fetch ignores its abort signal', async () => {
    const old = deferred<ReturnType<typeof response>>();
    fetcher.mockImplementation((url: string) => url.includes('76375') ? old.promise : Promise.resolve(response(curry)));
    mount('p1=76375-1961');
    const signal = fetcher.mock.calls[0][1].signal as AbortSignal;
    navigate('p1=201939'); await settle(); expect(signal.aborted).toBe(true);
    old.resolve(response(wilt)); await settle();
    expect(boxes()[0].player).toEqual(curry); expect(actualURL.search).toBe('?p1=201939');
    expect(replace).not.toHaveBeenCalled();
  });

  it('ignores a superseded body that resolves after navigation', async () => {
    const body = deferred<{ data: PlayerData }>();
    fetcher.mockImplementation((url: string) => Promise.resolve(url.includes('76375') ? { ok: true, json: () => body.promise } : response(curry)));
    mount('p1=76375-1961'); await settle();
    navigate('p1=201939'); await settle(); body.resolve({ data: wilt }); await settle();
    expect(boxes()[0].player).toEqual(curry); expect(replace).not.toHaveBeenCalled();
  });

  it('keeps another unresolved slot while a user replaces the first player', async () => {
    const left = deferred<ReturnType<typeof response>>(); const right = deferred<ReturnType<typeof response>>();
    fetcher.mockImplementation((url: string) => url.includes('76375') ? left.promise : right.promise);
    mount(pairA); pick(0, currySeason); await settle();
    expect(actualURL.search).toBe('?p1=201939-2015&p2=893-1995');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
    expect(fetcher.mock.calls[1][1].signal.aborted).toBe(false);
    right.resolve(response(jordan)); left.resolve(response(wilt)); await settle();
    expect(ids().slice(0, 2)).toEqual(['201939-2015', '893-1995']);
  });

  it('swaps unresolved IDs and reuses their in-flight lookups', async () => {
    const left = deferred<ReturnType<typeof response>>(); const right = deferred<ReturnType<typeof response>>();
    fetcher.mockImplementation((url: string) => url.includes('76375') ? left.promise : right.promise);
    mount(pairA); swap(); await settle();
    expect(actualURL.search).toBe(`?${pairB}`); expect(fetcher).toHaveBeenCalledTimes(2);
    left.resolve(response(wilt)); right.resolve(response(jordan)); await settle();
    expect(ids().slice(0, 2)).toEqual(['893-1995', '76375-1961']);
  });

  it('clears pending slots without allowing their late results to return', async () => {
    const pending = deferred<ReturnType<typeof response>>(); fetcher.mockReturnValue(pending.promise);
    mount('p1=76375-1961'); type(0, 'Curry'); await settle();
    pending.resolve(response(wilt)); await settle();
    expect(boxes()[0].player).toBeNull(); expect(boxes()[0].query).toBe('Curry'); expect(actualURL.search).toBe('');
  });

  it('preserves an unavailable requested ID instead of replacing it with stale players', async () => {
    mount(pairA); await settle(); fetcher.mockResolvedValue({ ok: false });
    navigate('p1=999999'); await settle();
    expect(ids()).toEqual([null, null]); expect(actualURL.search).toBe('?p1=999999');
    expect(replace).not.toHaveBeenCalled();
  });

  it.each([
    ['76375-1961', curry],
    ['893-bad', { ...jordan, iconicId: undefined, isIconicSeason: false, isLegend: true }],
  ])('rejects a different identity or career fallback for requested %s', async (requested, returned) => {
    fetcher.mockResolvedValue(response(returned)); mount(`p1=${requested}`); await settle();
    expect(ids()).toEqual([null, null]); expect(actualURL.search).toBe(`?p1=${requested}`);
  });

  it('does not retry an unchanged failed slot on other-slot edits, but can recover on navigation', async () => {
    const recovered = { ...curry, personId: 999999 };
    fetcher.mockResolvedValue({ ok: false });
    mount('p2=999999'); await settle();
    type(0, 'Cu'); await settle(); type(0, 'Curr'); await settle();
    pick(0, currySeason); await settle();
    expect(actualURL.search).toBe('?p1=201939-2015&p2=999999');
    expect(fetcher).toHaveBeenCalledTimes(1);
    navigate(''); await settle();
    fetcher.mockResolvedValue(response(recovered));
    navigate('p2=999999'); await settle();
    expect(boxes()[1].player).toEqual(recovered);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('counts a retained in-flight lookup as attempted after external navigation', async () => {
    const pending = deferred<{ ok: boolean }>();
    fetcher.mockImplementation((url: string) => url.includes('999999') ? pending.promise : Promise.resolve(response(jordan)));
    mount('p1=999999');
    navigate('p1=999999&p2=893-1995'); await settle();
    expect(fetcher).toHaveBeenCalledTimes(2);
    pending.resolve({ ok: false }); await settle();
    type(1, 'Curry'); await settle(); pick(1, curry); await settle();
    expect(actualURL.search).toBe('?p1=999999&p2=201939');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('restarts mount hydration after StrictMode cleanup rather than skipping it', async () => {
    const pending = deferred<ReturnType<typeof response>>(); fetcher.mockReturnValue(pending.promise);
    mount('p1=76375-1961'); replayEffects();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
    pending.resolve(response(wilt)); await settle(); expect(boxes()[0].player).toEqual(wilt);
  });

  it('does not commit a deferred response after unmount', async () => {
    const pending = deferred<ReturnType<typeof response>>(); fetcher.mockReturnValue(pending.promise);
    mount('p1=76375-1961'); unmount(); pending.resolve(response(wilt));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(runtime.lateSetters).toBe(0); expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it('does not restore stale autocomplete results after incoming navigation', async () => {
    const body = deferred<{ data: PlayerData[] }>();
    fetcher.mockImplementation((url: string) => Promise.resolve(url.includes('?q=') ? { ok: true, json: () => body.promise } : response(jordan)));
    mount(); await settle(); type(0, 'Wilt'); vi.advanceTimersByTime(300); await settle();
    navigate('p1=893-1995'); await settle(); body.resolve({ data: [wilt] }); await settle();
    expect(boxes()[0].query).toBe(''); expect(boxes()[0].results).toEqual([]); expect(boxes()[0].player).toEqual(jordan);
  });

  it.each([0, 1, 2])('keeps slot %s results above the page, scrollable, and selectable through the last row', async slot => {
    const results = Array.from({ length: 12 }, (_, index) => ({ ...curry, personId: 800000 + index, firstName: 'Search', lastName: `Result ${index + 1}` }));
    fetcher.mockImplementation((url: string) => Promise.resolve(url.includes('?q=')
      ? { ok: true, json: async () => ({ data: results }) }
      : response(records.get(new URL(url, 'https://example.test').searchParams.get('id') ?? '') ?? null)));
    mount(slot === 2 ? pairA : ''); await settle();
    type(slot, 'Search'); await vi.advanceTimersByTimeAsync(300); await settle();
    const box = nodes(tree).filter(n => typeof n.type === 'function' && n.type.name === 'PlayerSearchBox')[slot];
    const rendered = nodes((box.type as (props: typeof box.props) => ReactNode)(box.props));
    const popup = rendered.find(n => n.type === 'div' && String(n.props.className).includes('z-50'))!;
    // Inline declarations beat the unlayered glass-tile position/overflow.
    // This is a CSS cascade contract, not a simulated browser measurement.
    expect(popup.props.style).toMatchObject({ position: 'absolute', overflowY: 'auto' });
    expect(popup.props.className).toContain('top-full');
    expect(popup.props.className).toContain('w-full');
    expect(popup.props.className).toContain('max-h-48');
    const resultButtons = nodes(popup).filter(n => n.type === 'button');
    expect(resultButtons).toHaveLength(12);
    (resultButtons.at(-1)!.props.onClick as () => void)(); flush(); await settle();
    expect(boxes()[slot].player).toEqual(results.at(-1));
    expect(boxes()[slot].results).toEqual([]);
    expect(boxes()[slot].query).toBe('');
    expect(new URLSearchParams(actualURL.search).get(`p${slot + 1}`)).toBe('800011');
  });
});

it("retries one failed name query and distinguishes a successful empty response", async () => {
  fetcher.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, json: async () => ({ data: [] }) });
  mount(); await settle(); type(0, "Curry");
  expect(boxes()[0].searchPhase).toBe("loading");
  await vi.advanceTimersByTimeAsync(299);
  expect(fetcher).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1); await settle();
  expect(boxes()[0].searchPhase).toBe("error");
  expect(boxes()[1].searchPhase).toBe("idle");
  const retry = boxes()[0].onRetry!;
  retry(); retry(); flush();
  await vi.advanceTimersByTimeAsync(300); await settle();
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(boxes()[0].searchPhase).toBe("empty");
  expect(boxes()[0].query).toBe("Curry");
  expect(boxes()[0].player).toBeNull();
});

it("does not reuse an earlier error when the same name is entered again after a different draft", async () => {
  fetcher.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, json: async () => ({ data: [curry] }) });
  mount(); await settle(); type(0, "Curry");
  await vi.advanceTimersByTimeAsync(300); await settle();
  expect(boxes()[0].searchPhase).toBe("error");
  type(0, "Jordan"); type(0, "Curry");
  expect(boxes()[0].searchPhase).toBe("loading");
  await vi.advanceTimersByTimeAsync(300); await settle();
  expect(boxes()[0].results).toEqual([curry]);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("aborts and forgets the third name draft while its slot is hidden", async () => {
  const late = deferred<{ data: PlayerData[] }>();
  fetcher.mockImplementation((url: string) => Promise.resolve({ ok: true, json: () =>
    url.includes("Durant") ? late.promise : Promise.resolve({ data: [jordan] }) }));
  mount(); await settle(); pick(0, curry); await settle();
  type(2, "Durant"); await vi.advanceTimersByTimeAsync(300); await settle();
  const oldSignal = fetcher.mock.calls.find(([url]) => url.includes("Durant"))?.[1].signal as AbortSignal;
  expect(oldSignal.aborted).toBe(false);
  type(0, "Jordan"); await settle();
  expect(boxes()).toHaveLength(2);
  expect(oldSignal.aborted).toBe(true);
  late.resolve({ data: [curry] }); await settle();
  await vi.advanceTimersByTimeAsync(300); await settle();
  pick(0, jordan); await settle();
  expect(boxes()[2]).toMatchObject({ query: "", results: [], searchPhase: "idle" });
  await vi.advanceTimersByTimeAsync(300); await settle();
  expect(fetcher.mock.calls.filter(([url]) => url.includes("Durant"))).toHaveLength(1);
});

it.each([null, { ...curry, teamAbbr: {} }, { ...currySeason, season: "2016-17" }])(
  "rejects the whole malformed autocomplete response rather than partially rendering it", async invalid => {
    fetcher.mockResolvedValue({ ok: true, json: async () => ({ data: [curry, invalid] }) });
    mount(); await settle(); type(0, "Curry"); await vi.advanceTimersByTimeAsync(300); await settle();
    expect(boxes()[0]).toMatchObject({ searchPhase: "error", results: [], query: "Curry", player: null });
  },
);

it("accepts a mononym, real zero and a matching iconic season with optional fields absent", async () => {
  const one = { ...curry, lastName: "", pts: 0, ast: null, styles: undefined, indexProvenance: undefined };
  fetcher.mockResolvedValue({ ok: true, json: async () => ({ data: [one, currySeason] }) });
  mount(); await settle(); type(0, "Curry"); await vi.advanceTimersByTimeAsync(300); await settle();
  expect(boxes()[0]).toMatchObject({ searchPhase: "ready", results: [one, currySeason] });
});

it("keeps mixed indexed results with unknown team and jersey fields selectable", async () => {
  const unknownTeam = { ...curry, teamAbbr: null, teamName: null, teamCity: null, jersey: null };
  fetcher.mockResolvedValue({ ok: true, json: async () => ({ data: [jordan, unknownTeam] }) });
  mount(); await settle(); type(0, "Curry"); await vi.advanceTimersByTimeAsync(300); await settle();
  expect(boxes()[0]).toMatchObject({ searchPhase: "ready", results: [jordan, unknownTeam] });
  pick(0, boxes()[0].results[1]); await settle();
  expect(boxes()[0].player).toEqual(unknownTeam);
  expect(actualURL.search).toBe("?p1=201939");
});

it("does not extend the nullable contract to unsupported identity or display fields", async () => {
  fetcher.mockResolvedValue({ ok: true, json: async () => ({ data: [curry, { ...jordan, position: null }] }) });
  mount(); await settle(); type(0, "Curry"); await vi.advanceTimersByTimeAsync(300); await settle();
  expect(boxes()[0]).toMatchObject({ searchPhase: "error", results: [], query: "Curry" });
});

it("shows partial share-link recovery and retries only the missing slot without touching the URL", async () => {
  const slow = deferred<ReturnType<typeof response>>();
  let curryCalls = 0;
  fetcher.mockImplementation((url: string) => {
    if (url.includes("id=201939")) return ++curryCalls === 1 ? slow.promise : Promise.resolve(response(curry));
    return Promise.resolve(response(jordan));
  });
  mount("p1=201939&p2=893-1995"); await settle();
  expect(boxes().map(b => b.linkPhase)).toEqual(["loading", "idle", "idle"]);
  slow.resolve(response(null)); await settle();
  expect(boxes().map(b => b.linkPhase)).toEqual(["error", "idle", "idle"]);
  const retry = boxes()[0].onLinkRetry!;
  retry(); retry(); flush(); await settle();
  expect(curryCalls).toBe(2);
  expect(fetcher.mock.calls.filter(([url]) => url.includes("id=893-1995"))).toHaveLength(1);
  expect(boxes()[0].player).toEqual(curry);
  expect(actualURL.search).toBe("?p1=201939&p2=893-1995");
  expect(replace).not.toHaveBeenCalled();
});

it("shows a link-only third slot and coalesces its missing ID with a duplicate slot", async () => {
  fetcher.mockResolvedValue(response(null));
  mount("p3=201939"); await settle();
  expect(boxes()).toHaveLength(3);
  expect(boxes()[2].linkPhase).toBe("error");
  navigate("p1=201939&p3=201939"); await settle();
  fetcher.mockResolvedValue(response(curry));
  const before = fetcher.mock.calls.length;
  boxes()[2].onLinkRetry!(); boxes()[0].onLinkRetry!(); flush(); await settle();
  expect(fetcher).toHaveBeenCalledTimes(before + 1);
  expect(boxes()[0].player).toEqual(curry);
  expect(boxes()[2].player).toEqual(curry);
  expect(actualURL.search).toBe("?p1=201939&p3=201939");
});

it.each(["pending", "loaded", "failed"] as const)("keeps editing a lone linked third slot after its lookup is %s", async state => {
  const old = deferred<ReturnType<typeof response>>();
  fetcher.mockImplementation((url: string) => {
    if (url.includes("id=")) return state === "pending" ? old.promise : Promise.resolve(response(state === "loaded" ? curry : null));
    return Promise.resolve({ ok: true, json: async () => ({ data: [jordan] }) });
  });
  mount("p3=201939"); await settle();
  expect(boxes()).toHaveLength(3);
  const original = fetcher.mock.calls.find(([url]) => url.includes("id=201939"))![1].signal as AbortSignal;
  type(2, "J");
  expect(boxes()).toHaveLength(3);
  expect(boxes()[2]).toMatchObject({ query: "J", player: null, linkPhase: "idle" });
  if (state === "pending") {
    expect(original.aborted).toBe(true);
    old.resolve(response(curry)); await settle();
    expect(boxes()[2]).toMatchObject({ query: "J", player: null });
  }
  type(2, "Jordan");
  await vi.advanceTimersByTimeAsync(300); await settle();
  expect(boxes()[2].results).toEqual([jordan]);
  expect(actualURL.search).toBe("");
  pick(2, jordan); await settle();
  expect(boxes()[2].player).toBe(jordan);
  expect(actualURL.search).toBe("?p3=893-1995");

  type(2, "J"); type(2, "");
  expect(boxes()).toHaveLength(2);
  expect(actualURL.search).toBe("");
});

it("ends the linked-third draft exception on navigation and preset", async () => {
  fetcher.mockResolvedValue(response(null));
  mount("p3=201939"); await settle(); type(2, "D");
  expect(boxes()[2].query).toBe("D");
  navigate("p1=201939"); await settle();
  expect(boxes()).toHaveLength(2);
  navigate("p3=201939"); await settle(); type(2, "D");
  preset("LeBron vs Curry"); await settle();
  expect(boxes()).toHaveLength(2);
});

it.each([0, 1, 2])("offers optional recovery only after 30s for linked slot %s, without losing its slow result", async slot => {
  const pending = deferred<ReturnType<typeof response>>();
  fetcher.mockImplementation((url: string) =>
    searchId(url) === "201939" ? pending.promise : Promise.resolve(response(jordan)));
  mount(slot === 0 ? "p1=201939&p2=893-1995" : slot === 1 ? "p1=893-1995&p2=201939" : "p1=893-1995&p3=201939"); await settle();
  const signal: AbortSignal = fetcher.mock.calls.find(([url]) => searchId(url) === "201939")![1].signal;
  await vi.advanceTimersByTimeAsync(29_999); await settle();
  expect(boxes()[slot].linkPhase).toBe("loading");
  await vi.advanceTimersByTimeAsync(1); await settle();
  expect(boxes()[slot].linkPhase).toBe("slow");
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(signal.aborted).toBe(false);
  pending.resolve(response(curry)); await settle();
  expect(boxes()[slot].player).toEqual(curry);
  expect(boxes()[slot].linkPhase).toBe("idle");
  expect(replace).not.toHaveBeenCalled();
});

it("retries one shared canonical lookup, ignores delayed old JSON and stale actions", async () => {
  const oldBody = deferred<{ data: PlayerData }>();
  const replacement = deferred<ReturnType<typeof response>>();
  const player = historicSeasons[0][1];
  fetcher.mockResolvedValueOnce({ ok: true, json: () => oldBody.promise }).mockReturnValueOnce(replacement.promise);
  mount("p1=901-1992&p3=787-1992"); await settle();
  const oldSignal: AbortSignal = fetcher.mock.calls[0][1].signal;
  await vi.advanceTimersByTimeAsync(20_000); await settle();
  type(1, "A");
  await vi.advanceTimersByTimeAsync(10_000); await settle();
  expect(boxes().map(x => x.linkPhase)).toEqual(["slow", "idle", "slow"]);
  const fromFirst = boxes()[0].onLinkRetry!, fromThird = boxes()[2].onLinkRetry!;
  fromThird(); fromFirst(); flush(); await settle();
  expect(oldSignal.aborted).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(boxes().map(x => x.linkPhase)).toEqual(["loading", "idle", "loading"]);
  await vi.advanceTimersByTimeAsync(30_000); await settle();
  fromFirst(); fromThird(); flush(); await settle();
  expect(fetcher).toHaveBeenCalledTimes(2);
  oldBody.resolve({ data: { ...player, story: "Old discarded result" } }); await settle();
  expect(boxes()[0].player).toBeNull();
  replacement.resolve(response(player)); await settle();
  expect(boxes()[0].player).toEqual(player);
  expect(boxes()[2].player).toEqual(player);
  expect(actualURL.search).toBe("?p1=901-1992&p3=787-1992");
  expect(replace).not.toHaveBeenCalled();
});

it("keeps the shared clock across swap and history, but drops it on navigation away and unmount", async () => {
  const original = deferred<ReturnType<typeof response>>();
  const second = deferred<ReturnType<typeof response>>();
  fetcher.mockImplementation((url: string) =>
    searchId(url) !== "201939" ? Promise.resolve(response(jordan)) :
      fetcher.mock.calls.filter(([u]) => searchId(u) === "201939").length === 1 ? original.promise : second.promise);
  mount("p1=201939&p2=893-1995"); await settle();
  await vi.advanceTimersByTimeAsync(18_000);
  swap(); await settle();
  navigate("p1=201939&p2=893-1995"); await settle();
  back(); await settle(); forward(); await settle();
  await vi.advanceTimersByTimeAsync(12_000); await settle();
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(boxes().map(x => x.linkPhase)).toEqual(["slow", "idle", "idle"]);
  const oldRetry = boxes()[0].onLinkRetry!;
  navigate("p1=893-1995"); await settle();
  expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
  back(); await settle();
  expect(boxes()[0].linkPhase).toBe("loading");
  oldRetry(); flush(); await settle();
  expect(fetcher).toHaveBeenCalledTimes(3);
  const secondSignal: AbortSignal = fetcher.mock.calls[2][1].signal;
  unmount();
  expect(secondSignal.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  original.resolve(response(null)); second.resolve(response(curry));
  await vi.advanceTimersByTimeAsync(30_000); await settle();
  expect(runtime.lateSetters).toBe(0);
});

it("reports a new immediate failure without reusing its old slow action", async () => {
  const original = deferred<ReturnType<typeof response>>();
  fetcher.mockReturnValueOnce(original.promise).mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce(response(curry));
  mount("p1=201939"); await settle();
  await vi.advanceTimersByTimeAsync(30_000); await settle();
  const first = boxes()[0].onLinkRetry!;
  first(); flush(); await settle();
  expect(boxes()[0].linkPhase).toBe("error");
  first(); flush(); await settle();
  expect(fetcher).toHaveBeenCalledTimes(2);
  boxes()[0].onLinkRetry!(); flush(); await settle();
  expect(boxes()[0].player).toEqual(curry);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(replace).not.toHaveBeenCalled();
});


it("keeps the two early drafts local through swap and confirms only the affected slot", async () => {
  mount(); await settle();
  boxes()[0].onEarlyDraft!("2015 LeBron");
  boxes()[1].onEarlyDraft!("2017 Harden"); flush();
  await vi.advanceTimersByTimeAsync(350); await settle();
  expect(fetcher).not.toHaveBeenCalled();
  swap(); await settle();
  expect(boxes().slice(0, 2).map(x => x.earlyDraft)).toEqual(["2017 Harden", "2015 LeBron"]);
  expect(replace).not.toHaveBeenCalled();
  boxes()[1].onQuery(boxes()[1].earlyDraft!); flush();
  await vi.advanceTimersByTimeAsync(350); await settle();
  expect(fetcher.mock.calls.map(([url]) => new URL(url, "https://example.test").searchParams.get("q"))).toEqual(["2015 LeBron"]);
  expect(boxes()[0].earlyDraft).toBe("2017 Harden");
  expect(actualURL.search).toBe("");
});

it("discards untouched early text on incoming history and a selected preset", async () => {
  mount(); await settle(); boxes()[0].onEarlyDraft!("private draft"); flush();
  navigate("p1=893-1995"); await settle();
  expect(boxes()[0].earlyDraft).toBeNull();
  expect(boxes()[0].player).toBe(jordan);
  back(); await settle();
  expect(boxes()[0].earlyDraft).toBeNull();
  boxes()[1].onEarlyDraft!("another draft"); flush();
  preset("LeBron vs Curry"); await settle();
  await vi.advanceTimersByTimeAsync(350); await settle();
  expect(boxes().slice(0, 2).map(x => x.earlyDraft)).toEqual([null, null]);
  expect(fetcher.mock.calls.map(([url]) => new URL(url, "https://example.test").searchParams.get("q")).filter(Boolean)).toEqual(["LeBron", "Curry"]);
});

it("moves an early name and a linked lookup without conflating either slot identity", async () => {
  const pending = deferred<ReturnType<typeof response>>();
  fetcher.mockReturnValueOnce(pending.promise);
  mount("p1=893-1995"); await settle();
  boxes()[1].onEarlyDraft!("private draft"); flush();
  swap(); await settle();
  expect(boxes()[0].earlyDraft).toBe("private draft");
  expect(boxes()[1].earlyDraft).toBeNull();
  expect(actualURL.search).toBe("?p2=893-1995");
  expect(fetcher).toHaveBeenCalledTimes(1);
  pending.resolve(response(jordan)); await settle();
  expect(boxes()[1].player).toBe(jordan);
  expect(boxes()[0].player).toBeNull();
  expect(boxes()[0].earlyDraft).toBe("private draft");
});

it('scopes first choices to explicit draft intent and carries only the unpicked draft during swap', async () => {
  const preferred = () => boxes().slice(0, 2).map(box => box.preferredPlayerId ?? null);
  const kobe: PlayerData = { ...curry, personId: 977, firstName: 'Kobe', lastName: 'Bryant' };
  fetcher.mockResolvedValue({ ok: true, json: async () => ({ data: [kobe, curry] }) });
  mount(); await settle();
  type(0, 'Jordan'); await vi.advanceTimersByTimeAsync(300); await settle();
  expect(preferred()).toEqual([null, null]);
  preset('Jordan vs Kobe'); preset('Jordan vs Kobe'); await settle();
  expect(preferred()).toEqual([893, 977]);
  expect(actualURL.search).toBe('');
  await vi.advanceTimersByTimeAsync(300); await settle();
  expect(fetcher).toHaveBeenCalledTimes(2);
  type(0, 'Jorda'); type(0, 'Jordan'); await settle();
  expect(preferred()).toEqual([null, 977]);
  pick(0, curry); await settle();
  swap(); await settle();
  expect(preferred()).toEqual([977, null]);
  expect(ids().slice(0, 2)).toEqual([null, 201939]);
  type(1, 'Curry'); await settle();
  expect(preferred()).toEqual([977, null]);
  navigate(pairA); await settle();
  expect(preferred()).toEqual([null, null]);
  back(); await settle();
  expect(preferred()).toEqual([null, null]);
  forward(); await settle();
  expect(preferred()).toEqual([null, null]);
});

it.each([
  ['Jordan vs Kobe', 893, 977], ['LeBron vs Curry', 2544, 201939],
  ['Jokic vs Embiid', null, null], ['Luka vs SGA', null, null],
  ["'16 LeBron vs '18 Harden", null, null], ["'62 Wilt vs '96 Jordan", null, null],
  ["'16 Curry vs '17 Westbrook", null, null], ["'19 Kawhi vs '20 LeBron", null, null],
  ["MJ '88 vs Hakeem '94", null, null],
] as const)('assigns only the explicit plain-player intent for %s', async (label, first, second) => {
  mount(); await settle(); preset(label); await settle();
  expect(boxes().map(box => box.preferredPlayerId ?? null)).toEqual([first, second]);
  expect(actualURL.search).toBe('');
  expect(fetcher).not.toHaveBeenCalled();
});

it('keeps matching preset preference on retry but never lets an old response restore cleared intent', async () => {
  const deferredJordan = deferred<{ data: PlayerData[] }>();
  const late = { ...jordan, iconicId: undefined, isIconicSeason: false };
  const simpleRows = async (data: PlayerData[]) => ({ ok: true, json: async () => ({ data }) });
  let kobeQueries = 0;
  fetcher.mockImplementation(async (url: string) => {
    const name = new URL(url, 'https://example.test').searchParams.get('q');
    if (name === 'Jordan') return { ok: true, json: () => deferredJordan.promise };
    if (name === 'Kobe') return ++kobeQueries === 1 ? { ok: false } : simpleRows([late]);
    return simpleRows([]);
  });
  mount(); await settle(); preset('Jordan vs Kobe');
  await vi.advanceTimersByTimeAsync(300); await settle();
  expect(boxes()[1].searchPhase).toBe('error');
  const stale = fetcher.mock.calls.find(([url]) => url.includes('Jordan'))![1].signal as AbortSignal;
  boxes()[1].onRetry!(); flush();
  await vi.advanceTimersByTimeAsync(300); await settle();
  expect(boxes()[1].preferredPlayerId).toBe(977);
  expect(kobeQueries).toBe(2);
  type(0, 'Curry');
  deferredJordan.resolve({ data: [late] }); await settle();
  expect(stale.aborted).toBe(true);
  expect(boxes()[0].preferredPlayerId).toBeNull();
  expect(boxes()[0].results).toEqual([]);
  expect(actualURL.search).toBe('');
});
