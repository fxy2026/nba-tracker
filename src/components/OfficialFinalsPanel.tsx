import { Component, createContext, useContext, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { offsetCalendarDate } from "@/lib/calendar-date";
import { createZonedCalendarDate } from "@/lib/zoned-calendar-date";
import { createPortal, flushSync } from "react-dom";
import {
  claimLateOfficialCardReturn, dismissLateOfficialCardReturn, isActiveLateOfficialCardReturn, offerLateOfficialCardReturn,
  subscribeToOfficialCardReturn, takeOfficialCardReturn, type LateOfficialCardReturn,
} from "./official-card-return";
import OfficialLateReturnButton, { lateReturnTapMargin, stickyDateBandBottom, type LateReturnTouch } from "./OfficialLateReturnButton";
import type { NbaPublicFinal } from "@/lib/nba-public-finals";
import { matchOfficialFinalForCard } from "@/lib/official-finals-card-match";
import type { EspnScoreGame, EspnScoreboardView } from "@/lib/espn-scoreboard";

type LookupFeedback = "loading" | "error" | "unverified" | "found";
type Lookup = {
  date: string; game: EspnScoreGame; trigger: HTMLButtonElement;
  isReading: () => boolean; canFocus: () => boolean; abandonFocus: () => void; isBusy: () => boolean; setBusy: (value: boolean) => void; report: (phase: LookupFeedback) => void;
};
const CardLookupContext = createContext<{ view: EspnScoreboardView; lookup: Lookup | null } | null>(null);
export const useOfficialCardLookup = () => useContext(CardLookupContext);

type ReadingAnchor = { card: HTMLElement; top: number; edge?: "bottom" };
export function restoreLookupReading(anchor: ReadingAnchor, host: Window) {
  if (!anchor.card.isConnected) return;
  const rect = anchor.card.getBoundingClientRect();
  const shift = (anchor.edge === "bottom" ? rect.bottom : rect.top) - anchor.top;
  if (Number.isFinite(shift) && Math.abs(shift) >= 1) host.scrollBy({ top: shift, behavior: "instant" });
}

/** Preserve a visible card, or, once entirely beyond this section, the
 * section's trailing edge. Never scroll the user away from the page start. */
export function captureLookupReading(section: HTMLElement, scrollY: number, top: number, bottom: number): ReadingAnchor | null {
  if (scrollY <= 1) return null;
  const middle = (top + bottom) / 2;
  const readable = 72;
  let best: ReadingAnchor | null = null, distance = Infinity, lastCardBottom = -Infinity;
  for (const card of section.querySelectorAll<HTMLElement>("article")) {
    const rect = card.getBoundingClientRect();
    if (!rect.width || rect.bottom <= rect.top) continue;
    lastCardBottom = Math.max(lastCardBottom, rect.bottom);
    if (Math.min(rect.bottom, bottom) - Math.max(rect.top, top) < Math.min(readable, (rect.bottom - rect.top) / 2)) continue;
    const delta = Math.abs((rect.top + rect.bottom) / 2 - middle);
    if (delta < distance) { best = { card, top: rect.top }; distance = delta; }
  }
  if (best) return best;
  const sectionEnd = section.getBoundingClientRect().bottom;
  return Number.isFinite(lastCardBottom) && lastCardBottom <= top + readable
    ? { card: section, top: sectionEnd, edge: "bottom" } : null;
}

type FocusAnchor = { target: HTMLElement };
function boxFocusViewport(doc: Document, host: Window) {
  const offset = host.visualViewport?.offsetTop ?? 0;
  const end = offset + (host.visualViewport?.height ?? host.innerHeight);
  const header = doc.querySelector("nav.safe-area-top")?.getBoundingClientRect();
  let top = header && header.height > 0 && header.top <= offset + 1 ? Math.max(offset, header.bottom) : offset;
  const date = doc.querySelector("main .site-sticky-offset")?.getBoundingClientRect();
  if (date && date.height > 0 && date.top <= top + 1 && date.bottom > top) top = date.bottom;
  const nav = doc.querySelector("nav.safe-area-bottom")?.getBoundingClientRect();
  const bottom = nav && nav.height > 0 && nav.bottom >= end - 1 ? Math.min(end, nav.top) : end;
  return { top, bottom, offset, end };
}

function focusedOutline(target: HTMLElement, host: Window) {
  const css = host.getComputedStyle(target);
  const outline = Math.max(0, (parseFloat(css.outlineWidth) || 0) + (parseFloat(css.outlineOffset) || 0));
  const box = target.getBoundingClientRect();
  return { left: box.left - outline, right: box.right + outline, top: box.top - outline, bottom: box.bottom + outline, width: box.width, height: box.height };
}

function backToTopEnvelope(doc: Document, host: Window, target: ReturnType<typeof focusedOutline>, mode: "current" | "landing") {
  const labels = ':is([aria-label="Back to top"],[aria-label="回到顶部"])';
  const visible = doc.querySelector<HTMLElement>('button[aria-hidden="false"]' + labels);
  const button = visible ?? (mode === "landing" ? doc.querySelector<HTMLElement>('button[aria-hidden="true"]' + labels) : null);
  if (!button) return null;
  let rect = button.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  if (!visible) {
    // This correction can make the affordance appear. Use its fixed insets,
    // not the translated position used while it is invisible.
    const css = host.getComputedStyle(button);
    const right = host.innerWidth - parseFloat(css.right);
    const bottom = host.innerHeight - parseFloat(css.bottom);
    if (!Number.isFinite(right) || !Number.isFinite(bottom) || css.position !== "fixed") return null;
    rect = { ...rect, left: right - button.offsetWidth, right, top: bottom - button.offsetHeight, bottom,
      width: button.offsetWidth, height: button.offsetHeight };
  }
  // Include BackToTop's hover:scale-110 at a new landing, not when deciding
  // whether focus was already obstructed in the previously rendered frame.
  const hoverX = mode === "landing" ? Math.max(0, (button.offsetWidth * 1.1 - rect.width) / 2) : 0;
  const hoverY = mode === "landing" ? Math.max(0, (button.offsetHeight * 1.1 - rect.height) / 2) : 0;
  if (target.right <= rect.left - hoverX || target.left >= rect.right + hoverX) return null;
  return { top: rect.top - hoverY, bottom: rect.bottom + hoverY };
}

function overlapsBackToTop(rect: ReturnType<typeof focusedOutline>, envelope: ReturnType<typeof backToTopEnvelope>, shift = 0) {
  return Boolean(envelope && rect.bottom - shift > envelope.top && rect.top - shift < envelope.bottom);
}

export function captureBoxCompletionFocus(region: HTMLElement): FocusAnchor | null {
  const doc = region.ownerDocument, host = doc.defaultView, target = doc.activeElement;
  if (!host || doc.hidden || !(target instanceof HTMLElement) || !target.matches(":focus-visible") ||
      region.contains(target) || !(region.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING)) return null;
  const viewport = boxFocusViewport(doc, host);
  const rect = focusedOutline(target, host);
  return rect.width > 0 && rect.height > 0 && rect.top >= viewport.top && rect.bottom <= viewport.bottom &&
    !overlapsBackToTop(rect, backToTopEnvelope(doc, host, rect, "current")) ? { target } : null;
}

export function restoreBoxCompletionFocus({ target }: FocusAnchor) {
  const doc = target.ownerDocument, host = doc.defaultView;
  if (!host || doc.hidden || !target.isConnected || doc.activeElement !== target || !target.matches(":focus-visible")) return;
  const viewport = boxFocusViewport(doc, host);
  const rect = focusedOutline(target, host);
  if (rect.width <= 0 || rect.height <= 0 ||
      (rect.bottom <= viewport.bottom && !overlapsBackToTop(rect, backToTopEnvelope(doc, host, rect, "current")))) return;
  const envelope = backToTopEnvelope(doc, host, rect, "landing");
  const css = host.getComputedStyle(doc.documentElement);
  const paddedTop = Math.max(viewport.top, viewport.offset + (parseFloat(css.scrollPaddingTop) || 0));
  const paddedBottom = Math.min(viewport.bottom, viewport.end - (parseFloat(css.scrollPaddingBottom) || 0));
  function scrollAmount(bottom: number) {
    const shift = Math.max(0, Math.ceil(rect.bottom - bottom));
    return envelope && overlapsBackToTop(rect, envelope, shift) ? Math.ceil(rect.bottom - envelope.top) : shift;
  }
  const preferred = scrollAmount(paddedBottom);
  const shift = rect.top - preferred >= paddedTop ? preferred : scrollAmount(viewport.bottom);
  if (rect.top - shift >= viewport.top) host.scrollBy({ top: shift, behavior: "instant" });
}

type ReadingBoundaryProps = { lookup?: Pick<Lookup, "trigger" | "isReading"> | null; box?: RefObject<HTMLElement | null>; change: string; children: ReactNode };
type BoundaryAnchor = ReadingAnchor | FocusAnchor | null;
/** Snapshot around this lookup's own DOM commit, not an earlier scroll event.
 * Measuring again after layout accounts for any browser scroll anchoring. */
export class LookupReadingBoundary extends Component<ReadingBoundaryProps, object, BoundaryAnchor> {
  getSnapshotBeforeUpdate(previous: ReadingBoundaryProps): BoundaryAnchor {
    const { lookup, box, change } = this.props;
    if (box?.current && previous.change === "busy" && (change === "ready" || change === "error" || change === "failed")) {
      const focus = captureBoxCompletionFocus(box.current);
      if (focus) return focus;
    }
    if (!lookup || lookup !== previous.lookup || change === previous.change ||
        change === "closed" || change === "busy" || change === "loading" || !lookup.isReading() ||
        !lookup.trigger.isConnected) return null;
    const doc = lookup.trigger.ownerDocument, host = doc.defaultView;
    const section = lookup.trigger.closest("section");
    if (!host || !section) return null;
    const css = host.getComputedStyle(doc.documentElement);
    const viewportTop = host.visualViewport?.offsetTop ?? 0;
    const top = viewportTop + (parseFloat(css.scrollPaddingTop) || 0);
    const bottom = viewportTop + (host.visualViewport?.height ?? host.innerHeight) - (parseFloat(css.scrollPaddingBottom) || 0);
    return captureLookupReading(section, host.scrollY, top, bottom);
  }
  componentDidUpdate(_props: ReadingBoundaryProps, _state: object, anchor: BoundaryAnchor) {
    if (anchor && "target" in anchor) { restoreBoxCompletionFocus(anchor); return; }
    const host = anchor?.card.ownerDocument.defaultView;
    if (anchor && host) restoreLookupReading(anchor, host);
  }
  render() { return this.props.children; }
}

type DisclosureProps = {
  label: string; context: string; failure: string; zh: boolean;
  external?: Lookup | null; clearLookup?: () => void; onManualRead?: () => void; boxSummary?: ReactNode;
  load: (signal: AbortSignal, reload: () => void) => Promise<ReactNode>;
};
type Content = { state: "closed" | "busy" | "error" } | { state: "ready"; rows: ReactNode };

/** The request budget includes parsing JSON, even when a timer callback is delayed. */
export function startOfficialDeadline(singleGame: boolean, expire: () => void) {
  const budget = singleGame ? 30_000 : 22_000;
  const expires = performance.now() + budget;
  let active = true;
  const timer = setTimeout(timeout, budget);
  function stop() {
    active = false;
    clearTimeout(timer);
  }
  function timeout() {
    if (!active) return;
    stop();
    expire();
  }
  return {
    stop,
    check() {
      if (performance.now() >= expires) timeout();
      return active;
    },
  };
}

/** The only request entry point is an explicit user action. The parent keys
 * each disclosure by its calendar scope, not by its place in the list. */
export function OfficialDisclosure({ label, context, failure, zh, load, external, clearLookup, onManualRead, boxSummary }: DisclosureProps) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const pending = useRef<AbortController | null>(null);
  const cardOwned = useRef(false);
  const [content, setContent] = useState<Content>({ state: "closed" });
  const open = content.state !== "closed";
  useEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, []);

  function close() {
    clearLookup?.();
    pending.current?.abort();
    pending.current = null;
    setContent({ state: "closed" });
    button.current?.focus();
  }
  function reload() {
    button.current?.focus();
    void request();
  }
  async function request(fromCard = false) {
    if (!fromCard) onManualRead?.();
    if (pending.current) return;
    const controller = new AbortController();
    cardOwned.current = fromCard;
    pending.current = controller;
    setContent({ state: "busy" });
    const deadline = startOfficialDeadline(Boolean(boxSummary), () => {
      if (pending.current !== controller) return;
      pending.current = null;
      controller.abort();
      setContent({ state: "error" });
    });
    controller.signal.addEventListener("abort", deadline.stop, { once: true });
    try {
      const rows = await load(controller.signal, reload);
      if (deadline.check() && pending.current === controller) setContent(rows ? { state: "ready", rows } : { state: "error" });
    } catch {
      if (pending.current === controller) setContent({ state: "error" });
    } finally {
      deadline.stop();
      if (pending.current === controller) pending.current = null;
    }
  }

  const followLookup = useEffectEvent((selection: Lookup | null | undefined) => {
    if (selection) {
      if (pending.current) selection.setBusy(true);
      else if (content.state === "closed" || content.state === "error") {
        selection.setBusy(true);
        void request(true);
      }
    } else if (cardOwned.current && pending.current) {
      pending.current.abort();
      pending.current = null;
      setContent({ state: "closed" });
    }
  });
  useEffect(() => { followLookup(external); }, [external]);
  const finish = useEffectEvent((state: Content["state"]) => {
    if (state !== "busy") external?.setBusy(false);
    if (state === "error") external?.report("error");
  });
  useEffect(() => { finish(content.state); }, [content.state]);

  const trigger = <button ref={button} type="button" data-official-box-trigger={Boolean(boxSummary) || undefined} aria-expanded={open} aria-controls={id}
    className="scroll-mt-20 scroll-mb-2 flex min-h-11 w-full min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg px-2 py-2 text-left text-sm font-semibold text-accent hover:bg-bg-hover"
    onClick={() => open ? close() : void request()}>
    <span>{label}</span>
    <span className="flex items-center gap-2 text-xs font-medium text-text-secondary">{context}<span aria-hidden="true">{open ? "−" : "+"}</span></span>
  </button>;
  return <LookupReadingBoundary lookup={external} box={boxSummary ? surface : undefined} change={content.state}><div ref={surface} className="min-w-0" onKeyDown={event => {
    if (open && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
  }}>
    {boxSummary ? <div data-official-box-summary>{boxSummary}{trigger}</div> : trigger}
    <div id={id} hidden={!open}>
      <span role="status" className={content.state === "ready" ? "sr-only" : `block px-2 text-xs text-text-secondary${boxSummary ? " mt-2" : ""}`}>
        {content.state === "busy" ? (boxSummary
          ? (zh ? "正在核实本场，等待期间可收起。" : "Checking this game. You can close it while you wait.")
          : (zh ? "正在核实 NBA 官方记录…" : "Checking NBA records…"))
          : content.state === "error" ? failure : content.state === "ready" ? (zh ? "已载入" : "Loaded") + " · " + context : ""}
      </span>
      {content.state === "error" && <button type="button" className="scroll-mt-20 scroll-mb-2 min-h-11 px-2 text-sm text-accent underline underline-offset-4"
        onClick={reload}>
        {zh ? "重试" : "Try again"}<span className="sr-only"> · {context}</span>
      </button>}
      {content.state === "ready" && content.rows}
    </div>
  </div></LookupReadingBoundary>;
}

const et = createZonedCalendarDate("America/New_York");
const easternToday = () => et(new Date().toISOString());
const serverDate = () => null;
function watchDate(refresh: () => void) {
  const timer = window.setInterval(refresh, 60000);
  window.addEventListener("focus", refresh);
  window.addEventListener("pageshow", refresh);
  document.addEventListener("visibilitychange", refresh);
  return () => {
    window.clearInterval(timer);
    window.removeEventListener("focus", refresh);
    window.removeEventListener("pageshow", refresh);
    document.removeEventListener("visibilitychange", refresh);
  };
}
function inWindow(date: string, today: string) {
  return date >= offsetCalendarDate(today, -14) && date <= today;
}

export const canReadOfficialDate = (date: string) => inWindow(date, easternToday());

export async function fetchOfficial(query: URLSearchParams, signal: AbortSignal): Promise<unknown> {
  // Keyboard activation can race the first date tick after ET midnight.
  const date = query.get("date") ?? "";
  if (!canReadOfficialDate(date)) return null;
  const response = await fetch("/api/official-finals?" + query, { signal, cache: "no-store", redirect: "error", credentials: "omit" });
  if (!response.ok || response.redirected) return null;
  const value: unknown = await response.json();
  if (signal.aborted || (query.has("gameId") && !canReadOfficialDate(date))) return null;
  return value;
}

/** A local day can straddle two NBA dates. ESPN identifies the date window
 * only; neither an event ID nor a pairing is sent to the official reader. */
function easternCardDate(view: EspnScoreboardView, game: EspnScoreGame, current: string | null) {
  const seen = Date.parse(view.retrievedAtUTC), time = Date.parse(game.tipoffUTC);
  if (view.state !== "ready" || game.status !== "final" || game.seasonType !== 2 || !Number.isFinite(seen) ||
      !Number.isFinite(time) || time > seen || createZonedCalendarDate(view.timeZone)(game.tipoffUTC) !== view.date) return null;
  const day = et(game.tipoffUTC);
  return inWindow(day, et(view.retrievedAtUTC)) && (!current || inWindow(day, current)) ? day : null;
}
export type OfficialCardAction = (game: EspnScoreGame) => ReactNode;

// A revealed day can shift the card that started a lookup. Bring back only
// the original focused control if it or its attached explanation is obscured.
export function revealOfficialLookupFeedback(trigger: HTMLButtonElement) {
  const doc = trigger.ownerDocument, view = doc.defaultView;
  const message = trigger.nextElementSibling;
  if (!view || doc.activeElement !== trigger || !trigger.isConnected ||
      !message?.hasAttribute("data-official-card-feedback")) return;
  const padding = view.getComputedStyle(doc.documentElement);
  const offset = view.visualViewport?.offsetTop ?? 0;
  const top = offset + (parseFloat(padding.scrollPaddingTop) || 0);
  const bottom = offset + (view.visualViewport?.height ?? view.innerHeight) - (parseFloat(padding.scrollPaddingBottom) || 0);
  const visible = (element: Element) => {
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height || rect.top < top || rect.bottom > bottom) return false;
    const x = rect.left + rect.width / 2;
    return element.contains(doc.elementFromPoint(x, rect.top + Math.min(1, rect.height / 2))) &&
      element.contains(doc.elementFromPoint(x, rect.bottom - Math.min(1, rect.height / 2)));
  };
  if (!visible(trigger) || !visible(message)) {
    trigger.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  }
}

// A scroll alone may be browser anchoring after content insertion. Require
// recent trusted scroll input and actual movement of this page's viewport.
export function watchOfficialLookupReading(host: Window) {
  let mayFocus = true, active = true, reading = false;
  let lastY = host.scrollY, scrollbar = false;
  let input: { y: number; until: number } | undefined;
  const options = { passive: true };
  function stop() {
    if (!active) return;
    active = false;
    host.removeEventListener("wheel", onWheel);
    host.removeEventListener("touchmove", onTouch);
    host.removeEventListener("keydown", onKey);
    host.removeEventListener("scroll", onScroll);
    host.removeEventListener("pointerdown", onPointerDown);
    host.removeEventListener("pointerup", clearScrollbar);
    host.removeEventListener("pointercancel", clearScrollbar);
  }
  function abandonFocus() { mayFocus = false; stop(); }
  function scrollAway() { reading = true; abandonFocus(); }
  function record(event: Event) {
    if (!event.isTrusted || event.defaultPrevented) return;
    const now = host.performance.now();
    input = { y: input && now < input.until ? input.y : host.scrollY, until: now + 250 };
  }
  function onWheel(event: WheelEvent) {
    if (!event.isTrusted || event.defaultPrevented || !event.deltaY || event.ctrlKey || event.shiftKey) return;
    // Chromium can apply a compositor scroll before delivering its wheel event.
    const delta = host.scrollY - lastY;
    if (Math.abs(delta) >= 4 && Math.sign(event.deltaY) === Math.sign(delta)) scrollAway();
    else record(event);
  }
  function clearScrollbar() { scrollbar = false; }
  function onPointerDown(event: PointerEvent) {
    clearScrollbar();
    if (!event.isTrusted || event.defaultPrevented || event.pointerType !== "mouse" || event.button !== 0) return;
    const root = host.document.documentElement;
    // Match the classic vertical scrollbar gutter, not a generic content click.
    scrollbar = host.innerWidth > root.clientWidth &&
      event.clientX >= root.clientWidth && event.clientX < host.innerWidth &&
      event.clientY >= 0 && event.clientY < root.clientHeight;
  }
  function onTouch(event: TouchEvent) {
    if (event.touches.length === 1) record(event);
  }
  function onKey(event: KeyboardEvent) {
    if (event.altKey || event.metaKey || event.ctrlKey ||
        !["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(event.key)) return;
    const target = event.target;
    if (typeof Element !== "undefined" && target instanceof Element && (target.closest("input,textarea,select,[contenteditable]:not([contenteditable=false])") ||
        (event.key === " " && target.closest("button,[role=button],a[href]")))) return;
    record(event);
  }
  function onScroll() {
    const nextY = host.scrollY;
    if ((scrollbar && nextY !== lastY) ||
        (input && host.performance.now() < input.until && Math.abs(nextY - input.y) >= 4)) scrollAway();
    lastY = nextY;
  }
  host.addEventListener("wheel", onWheel, options);
  host.addEventListener("touchmove", onTouch, options);
  host.addEventListener("keydown", onKey, options);
  host.addEventListener("scroll", onScroll, options);
  host.addEventListener("pointerdown", onPointerDown, options);
  host.addEventListener("pointerup", clearScrollbar, options);
  host.addEventListener("pointercancel", clearScrollbar, options);
  return { isReading: () => reading, canFocus: () => mayFocus, abandonFocus, stop };
}

const RECHECK_OFFER_MS = 30_000;
export type RecheckIdentity = { key: string; sourceUrl: string | null; date: string; zone: string; final: NbaPublicFinal };
type RecheckOffer = RecheckIdentity & { expires: number };

export function recheckTimerDelay(deadline: number, now: number) {
  return Math.max(0, Math.ceil(deadline - now));
}

export function canRecheckOfficialCard(offer: RecheckIdentity, view: EspnScoreboardView, card: EspnScoreGame) {
  return offer.key === card.key && offer.sourceUrl === card.sourceUrl && offer.date === view.date && offer.zone === view.timeZone &&
    canReadOfficialDate(offer.final.gameDate) &&
    matchOfficialFinalForCard(view, card, offer.final.gameDate, [offer.final]) === offer.final.nbaGameId;
}

function officialRecheckFocusShift(source: HTMLButtonElement, ring: number) {
  const doc = source.ownerDocument, host = doc.defaultView;
  if (!host || doc.hidden || !source.isConnected || source.disabled ||
      source.closest('[hidden],[inert],[aria-hidden="true"],[aria-disabled="true"]') ||
      host.getComputedStyle(source).visibility !== "visible") return null;

  const visual = host.visualViewport, offset = visual?.offsetTop ?? 0;
  const css = host.getComputedStyle(doc.documentElement);
  const header = doc.querySelector('nav.safe-area-top')?.getBoundingClientRect();
  const dates = doc.querySelector('main .site-sticky-offset')?.getBoundingClientRect();
  const mobile = doc.querySelector('nav.safe-area-bottom')?.getBoundingClientRect();
  const topBase = Math.max(offset + (parseFloat(css.scrollPaddingTop) || 0), header?.height ? header.bottom : 0);
  const top = Math.max(topBase, stickyDateBandBottom(doc),
    dates?.height && dates.top <= topBase ? dates.bottom : 0);
  const bottom = Math.min(offset + (visual?.height ?? host.innerHeight) - (parseFloat(css.scrollPaddingBottom) || 0),
    mobile?.height ? mobile.top : Infinity);
  const box = source.getBoundingClientRect();
  const left = visual?.offsetLeft ?? 0, right = left + (visual?.width ?? host.innerWidth);
  const scrollMax = (doc.scrollingElement?.scrollHeight ?? host.innerHeight) - host.innerHeight;
  if (!(box.height > 0 && box.width > 0) || box.height + 2 * ring > bottom - top ||
      box.left < left + ring || box.right > right - ring) return null;
  const shift = box.top < top + ring ? Math.floor(box.top - top - ring)
    : box.bottom > bottom - ring ? Math.ceil(box.bottom - bottom + ring) : 0;
  return shift && (host.scrollY + shift < 0 || host.scrollY + shift > scrollMax) ? null : shift;
}

export function restoreOfficialRecheckKeyboardFocus(source: HTMLButtonElement, schedule = (check: () => void) => check()) {
  const doc = source.ownerDocument, host = doc.defaultView;
  // The site focus ring extends 6px from the border. Check that at least
  // this footprint fits before focusing, then read the actual focused ring.
  if (!host || officialRecheckFocusShift(source, 6) === null) return false;
  source.focus({ preventScroll: true });
  if (doc.activeElement !== source) return false;
  schedule(() => {
    if (!source.isConnected || doc.activeElement !== source || doc.hidden) return;
    const style = host.getComputedStyle(source);
    const ring = (parseFloat(style.outlineWidth) || 0) + (parseFloat(style.outlineOffset) || 0);
    const shift = officialRecheckFocusShift(source, Math.max(6, ring));
    if (shift) host.scrollBy({ top: shift, behavior: "instant" });
  });
  return true;
}

export function isReturnedRecheckEnterRepeat(
  returnedEnter: HTMLButtonElement | null, event: Pick<KeyboardEvent, "target" | "key" | "repeat" | "isTrusted">,
) {
  return returnedEnter !== null && event.target === returnedEnter && event.key === "Enter" && event.repeat && event.isTrusted;
}

function afterRecheckLayout(source: HTMLButtonElement, check: () => void, isClosingKeyRepeat: (event: KeyboardEvent) => boolean) {
  const host = source.ownerDocument.defaultView;
  if (!host) return null;
  const controller = new AbortController();
  let frame = 0;
  const stop = () => {
    controller.abort();
    host.cancelAnimationFrame(frame);
  };
  const options = { capture: true, passive: true, signal: controller.signal };
  const userInput = (event: Event) => { if (event.isTrusted) stop(); };
  host.addEventListener("keydown", event => {
    // This same held Enter will be consumed at the returned button. It is
    // not new reading intent, even if it arrives before either layout frame.
    if (!isClosingKeyRepeat(event)) userInput(event);
  }, options);
  for (const type of ["wheel", "pointerdown", "touchmove", "pagehide"]) host.addEventListener(type, userInput, options);
  source.addEventListener("blur", stop, options);
  // Give the browser a layout/paint opportunity to settle any native
  // scroll anchoring caused by removing the results, then correct only once.
  frame = host.requestAnimationFrame(() => {
    frame = host.requestAnimationFrame(() => { stop(); check(); });
  });
  return stop;
}

function OfficialRecheck({ offer, view, card, zh, dismiss, request, returnFocus }: {
  offer: RecheckOffer; view: EspnScoreboardView; card: EspnScoreGame; zh: boolean; dismiss: () => void;
  request: RefObject<AbortController | null>;
  returnFocus: (source: HTMLButtonElement, enter: boolean) => void;
}) {
  const id = useId();
  const action = useRef(false);
  const surface = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<(Pick<Lookup, "trigger" | "isReading"> & { stop: () => void }) | null>(null);
  const [state, setState] = useState<{ phase: "idle" | "busy" | "failed" } | { phase: "ready"; rows: ReactNode }>({ phase: "idle" });
  const close = useEffectEvent(() => { if (surface.current) cancelFrom(surface.current); else dismiss(); });
  useEffect(() => () => anchor?.stop(), [anchor]);
  function cancelFrom(target: HTMLElement, keyboard = false, enter = false) {
    const source = target.closest("article")?.querySelector<HTMLButtonElement>("button[data-official-recheck-source]");
    const doc = target.ownerDocument, focused = doc.activeElement;
    const keyboardReturn = keyboard && source?.isConnected && target.contains(focused) && !doc.hidden &&
      canRecheckOfficialCard(offer, view, card);
    // Keep the prior pointer/non-interactive dismissal behavior. Only a
    // trusted keyboard exit may recover a source beyond the readable area.
    if (!keyboard && target.contains(focused) && source?.isConnected) {
      const host = target.ownerDocument.defaultView;
      const rect = source.getBoundingClientRect();
      const offset = host?.visualViewport?.offsetTop ?? 0;
      const css = host?.getComputedStyle(target.ownerDocument.documentElement);
      const top = offset + (parseFloat(css?.scrollPaddingTop ?? "") || 0);
      const bottom = offset + (host?.visualViewport?.height ?? host?.innerHeight ?? 0) -
        (parseFloat(css?.scrollPaddingBottom ?? "") || 0);
      if (rect.height > 0 && rect.top >= top && rect.bottom <= bottom) source.focus({ preventScroll: true });
    }
    request.current?.abort();
    anchor?.stop();
    if (keyboardReturn && source) {
      flushSync(dismiss);
      if (doc.activeElement === doc.body || doc.activeElement === focused) returnFocus(source, enter);
    } else dismiss();
  }
  useEffect(() => {
    let timer: number;
    function expire() {
      window.clearTimeout(timer);
      if (action.current) return;
      const delay = recheckTimerDelay(offer.expires, performance.now());
      if (delay === 0) close();
      else timer = window.setTimeout(expire, delay);
    }
    function leave() { request.current?.abort(); close(); }
    timer = window.setTimeout(expire, recheckTimerDelay(offer.expires, performance.now()));
    window.addEventListener("focus", expire);
    window.addEventListener("pagehide", leave);
    document.addEventListener("visibilitychange", expire);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", expire);
      window.removeEventListener("pagehide", leave);
      document.removeEventListener("visibilitychange", expire);
      request.current?.abort();
      request.current = null;
    };
  }, [offer, request]);

  async function activate(trigger: HTMLButtonElement, keyboard: boolean) {
    if (action.current) { cancelFrom(trigger, keyboard); return; }
    if (performance.now() >= offer.expires || !canRecheckOfficialCard(offer, view, card)) { cancelFrom(trigger); return; }
    action.current = true;
    const reading = watchOfficialLookupReading(window);
    setAnchor({ trigger, isReading: reading.isReading, stop: reading.stop });
    const controller = new AbortController();
    request.current = controller;
    setState({ phase: "busy" });
    const deadline = startOfficialDeadline(true, () => {
      if (request.current !== controller) return;
      request.current = null;
      controller.abort();
      setState({ phase: "failed" });
    });
    controller.signal.addEventListener("abort", deadline.stop, { once: true });
    try {
      const [rows, value] = await Promise.all([
        import("./OfficialFinalsRows"),
        fetchOfficial(new URLSearchParams({ date: offer.final.gameDate, gameId: offer.final.nbaGameId }), controller.signal),
      ]);
      if (deadline.check() && request.current === controller && !controller.signal.aborted) {
        const result = canReadOfficialDate(offer.final.gameDate) ? rows.recheckedOfficialBox(value, offer.final, offer.zone, zh, offer) : null;
        setState(result ? { phase: "ready", rows: result } : { phase: "failed" });
      }
    } catch {
      if (request.current === controller && !controller.signal.aborted) setState({ phase: "failed" });
    } finally {
      deadline.stop();
      reading.stop();
      if (request.current === controller) request.current = null;
    }
  }

  const label = zh ? "重查本场技术统计" : "Recheck this box score";
  return <LookupReadingBoundary lookup={anchor} box={surface} change={state.phase}><div ref={surface} className="my-8 min-w-0" onKeyDown={event => {
    if (event.key === "Escape") { event.stopPropagation(); cancelFrom(event.currentTarget, event.nativeEvent.isTrusted); }
  }}>
    <button data-official-recheck type="button" className="min-h-11 rounded-md border border-accent/40 px-2 text-sm font-semibold text-accent focus-visible:bg-accent/10"
      aria-expanded={state.phase !== "idle"} aria-controls={id}
      onKeyDown={event => {
        if (event.key === "Enter" && action.current && event.nativeEvent.isTrusted && !event.nativeEvent.isComposing) {
          // Handle this specific closing key before the browser turns it
          // into a click (which is indistinguishable from Space or AT).
          event.preventDefault();
          cancelFrom(event.currentTarget, true, true);
        }
      }}
      onClick={event => void activate(event.currentTarget, event.nativeEvent.isTrusted && event.detail === 0)}>
      {state.phase === "busy" ? (zh ? "取消重查" : "Cancel recheck")
        : state.phase !== "idle" ? (zh ? "关闭重查" : "Close recheck") : label}
    </button>
    <div id={id} hidden={state.phase === "idle"}>
      <p role="status" className={state.phase === "ready" ? "sr-only" : "mt-2 text-xs text-text-secondary"}>
        {state.phase === "busy" ? (zh ? "正在核实本场，等待期间可取消。" : "Checking this game. You can cancel while you wait.")
          : state.phase === "ready" ? (zh ? "已载入本场技术统计。" : "Box score loaded.")
          : state.phase === "failed" ? (zh ? "无法核实本场，请用原入口按日查找。" : "Could not verify this game. Use Find box score to look up the day.")
          : null}
      </p>
      {state.phase === "ready" && <div role="region" tabIndex={0} aria-label={label}
        className="max-h-[45dvh] overflow-auto">{state.rows}</div>}
    </div>
  </div></LookupReadingBoundary>;
}

const clickable = "a[href],button,input,select,textarea,label,[role=button],[role=link],summary,[contenteditable]";
export function safeLateReturnShift(ideal: number, minimum: number, maximum: number, y: number, blockers: readonly { top: number; bottom: number }[]) {
  if (minimum > maximum) return null;
  const nearby = blockers.filter(rect => rect.top - lateReturnTapMargin <= y + maximum && rect.bottom + lateReturnTapMargin >= y + minimum);
  const choices = [Math.min(maximum, Math.max(minimum, ideal)), minimum, maximum];
  for (const { top, bottom } of nearby) choices.push(top - y - lateReturnTapMargin - 1, bottom - y + lateReturnTapMargin + 1);
  return choices.filter(shift => shift >= minimum && shift <= maximum &&
    nearby.every(rect => rect.bottom + lateReturnTapMargin < y + shift || rect.top - lateReturnTapMargin > y + shift))
    .sort((a, b) => Math.abs(a - ideal) - Math.abs(b - ideal))[0] ?? null;
}

function repeatTapBlockers(touch: LateReturnTouch) {
  return Array.from(document.querySelectorAll<HTMLElement>(clickable))
    .filter(node => !node.closest("[data-late-official-return],[hidden],[inert]"))
    .map(node => node.getBoundingClientRect())
    .filter(rect => rect.height > 0 && rect.width > 0 &&
      touch.x > rect.left - lateReturnTapMargin && touch.x < rect.right + lateReturnTapMargin);
}

export default function OfficialFinalsPanel({ view, zh, children }: {
  view: EspnScoreboardView; zh: boolean; children?: (lookup: OfficialCardAction) => ReactNode;
}) {
  const current = useSyncExternalStore(watchDate, easternToday, serverDate);
  const returnScope = useId();
  const [offer, setOffer] = useState<RecheckOffer | null>(null);
  const [lateReturn, setLateReturn] = useState<LateOfficialCardReturn | null>(null);
  const recheckRequest = useRef<AbortController | null>(null);
  const pendingReturn = useRef<(() => void) | null>(null);
  const returnedEnter = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => () => {
    pendingReturn.current?.();
    pendingReturn.current = null;
  }, [view, current]);
  function returnRecheckFocus(source: HTMLButtonElement, enter: boolean) {
    pendingReturn.current?.();
    const restored = restoreOfficialRecheckKeyboardFocus(source, check => {
      pendingReturn.current = afterRecheckLayout(source, () => { pendingReturn.current = null; check(); },
        event => isReturnedRecheckEnterRepeat(returnedEnter.current, event));
    });
    returnedEnter.current = restored && enter ? source : null;
  }
  function clearReturnedEnter(source: HTMLButtonElement) {
    if (returnedEnter.current === source) returnedEnter.current = null;
  }
  function cancelRecheck() {
    recheckRequest.current?.abort();
    recheckRequest.current = null;
    setOffer(null);
  }
  const restore = useEffectEvent(() => {
    if (!current) return;
    const returned: { final?: NbaPublicFinal } = {};
    const key = takeOfficialCardReturn(view, canReadOfficialDate, final => { returned.final = final; });
    setLateReturn(offerLateOfficialCardReturn(view, canReadOfficialDate));
    const game = key ? view.games.find(row => row.key === key) : null;
    if (!game || !easternCardDate(view, game, current)) return;
    const trigger = document.getElementById(returnScope + key);
    const card = trigger?.closest("article");
    const focused = document.activeElement;
    if (!(trigger instanceof HTMLButtonElement) || !card || card.closest("[hidden],[inert]") ||
        (focused !== document.body && focused !== trigger)) return;
    card.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    trigger.focus({ preventScroll: true });
    if (document.activeElement === trigger && returned.final) {
      const candidate = { key: game.key, sourceUrl: game.sourceUrl, date: view.date, zone: view.timeZone,
        final: returned.final, expires: performance.now() + RECHECK_OFFER_MS };
      if (canRecheckOfficialCard(candidate, view, game)) setOffer(candidate);
    }
  });
  useEffect(() => {
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      // Let browser/Next finish normal history scroll restoration first.
      frame = requestAnimationFrame(() => { frame = requestAnimationFrame(restore); });
    };
    const unsubscribe = subscribeToOfficialCardReturn(schedule);
    schedule();
    return () => { unsubscribe(); cancelAnimationFrame(frame); };
  }, [current, view]);
  useLayoutEffect(() => {
    // Once shown, even an intermediate committed invalid view must retire
    // the offer. Its stale click cannot claim another view during a frame.
    if (lateReturn && isActiveLateOfficialCardReturn(lateReturn)) offerLateOfficialCardReturn(view, canReadOfficialDate);
  }, [lateReturn, view, current]);
  function returnOnRequest(offer: LateOfficialCardReturn, touch: LateReturnTouch | null, inline: HTMLButtonElement | null) {
    if (offerLateOfficialCardReturn(view, canReadOfficialDate) !== offer) { setLateReturn(null); return; }
    const game = view.games.find(row => row.key === offer.key);
    const trigger = game ? document.getElementById(returnScope + game.key) : null;
    const card = trigger?.closest("article");
    if (!game || !easternCardDate(view, game, current) || !(trigger instanceof HTMLButtonElement) ||
        trigger.disabled || !card || card.closest("[hidden],[inert]")) return;
    const css = getComputedStyle(document.documentElement);
    const offset = window.visualViewport?.offsetTop ?? 0;
    const top = offset + (parseFloat(css.scrollPaddingTop) || 0);
    const bottom = offset + (window.visualViewport?.height ?? window.innerHeight) - (parseFloat(css.scrollPaddingBottom) || 0);
    const positions = () => {
      const cardTop = card.getBoundingClientRect().top, buttonBottom = trigger.getBoundingClientRect().bottom;
      const ideal = cardTop >= top && buttonBottom <= bottom ? 0 : buttonBottom - cardTop <= bottom - top
        ? (cardTop + buttonBottom - top - bottom) / 2 : cardTop - top;
      return { cardTop, buttonBottom, ideal };
    };
    const decideShift = () => {
      const { cardTop, buttonBottom, ideal } = positions();
      if (!touch) return ideal;
      const scrollLimit = (document.scrollingElement?.scrollHeight ?? window.innerHeight) - window.innerHeight;
      return safeLateReturnShift(ideal, Math.max(buttonBottom - bottom, -window.scrollY),
        Math.min(cardTop - top, scrollLimit - window.scrollY), touch.y, repeatTapBlockers(touch));
    };
    let shift: number | null;
    if (inline && touch) {
      // The date band can grow during the press. An old coordinate may no
      // longer be safe even though the original button still owns the tap.
      const dateBottom = stickyDateBandBottom(document);
      if (dateBottom > 0 && touch.y <= dateBottom + lateReturnTapMargin) return;
      // Measure the actual layout with this row out of flow. Do not consume
      // the offer, remove the focused node or move the user if no safe landing
      // remains. The temporary style is restored in the same activation.
      const previousPosition = inline.style.position;
      try {
        inline.style.position = "absolute";
        shift = decideShift();
      } finally {
        inline.style.position = previousPosition;
      }
    } else shift = decideShift();
    if (shift === null || !Number.isFinite(shift)) return;
    if (!claimLateOfficialCardReturn(offer, view, canReadOfficialDate)) { setLateReturn(null); return; }
    if (inline) {
      flushSync(() => setLateReturn(null));
      if (!touch) shift = positions().ideal;
    } else setLateReturn(null);
    if (shift) window.scrollBy({ top: shift, behavior: "instant" });
    trigger.focus({ preventScroll: true });
  }
  const [selection, setSelection] = useState<Lookup | null>(null);
  const [feedback, setFeedback] = useState<{ intent: Lookup; phase: LookupFeedback } | null>(null);
  const dates = [...new Set(view.games.map(game => easternCardDate(view, game, current))
    .filter((date): date is string => date !== null))].sort();
  const lookup = selection && view.games.includes(selection.game) && dates.includes(selection.date) ? selection : null;
  useEffect(() => () => lookup?.abandonFocus(), [lookup]);
  useEffect(() => {
    if (lookup && feedback?.intent === lookup && (feedback.phase === "unverified" || feedback.phase === "error") &&
        lookup.canFocus() && canReadOfficialDate(lookup.date)) revealOfficialLookupFeedback(lookup.trigger);
  }, [feedback, lookup]);
  const label = zh ? "在站内查看 NBA 官方终场比分" : "View final scores from NBA.com";
  useEffect(() => {
    const game = view.games.find(row => row.key === offer?.key);
    if (offer && (!game || !canRecheckOfficialCard(offer, view, game))) {
      // An invalid scope must not become eligible again merely by revisiting it.
      const stale = offer;
      queueMicrotask(() => setOffer(previous => previous === stale ? null : previous));
    }
  }, [offer, view, current]);
  const action: OfficialCardAction = game => {
    const date = easternCardDate(view, game, current);
    if (!date || !game.home.tricode || !game.away.tricode || game.home.tricode === game.away.tricode) return null;
    const text = zh ? "查找本站技术统计" : "Find box score";
    const selected = lookup?.game === game ? lookup : null;
    return <><button id={returnScope + game.key} data-official-recheck-source type="button" className="mt-2 me-8 inline-flex min-h-[44px] items-center rounded-md border border-accent/40 bg-accent/10 px-2 text-sm font-semibold text-accent hover:bg-accent/20 scroll-mt-[calc(5rem+env(safe-area-inset-top,0px))] sm:scroll-mb-[8px]"
      aria-label={`${text} · ${game.away.name} · ${game.home.name}`}
      onBlur={event => { clearReturnedEnter(event.currentTarget); selected?.abandonFocus(); }}
      onKeyUp={event => {
        if (event.key === "Enter" && event.nativeEvent.isTrusted) clearReturnedEnter(event.currentTarget);
      }}
      onKeyDown={event => {
        if (isReturnedRecheckEnterRepeat(returnedEnter.current, event.nativeEvent)) { event.preventDefault(); return; }
        // A distinct press is valid even if the previous keyup was lost.
        if (event.key === "Enter" && event.nativeEvent.isTrusted) clearReturnedEnter(event.currentTarget);
        if (event.key === "Escape" && selected) setSelection(null);
      }}
      onClick={event => {
        cancelRecheck();
        if (!canReadOfficialDate(date)) return;
        const trigger = event.currentTarget;
        if (selected?.isBusy()) { setSelection(null); return; }
        trigger.focus({ preventScroll: true });
        const reading = watchOfficialLookupReading(window);
        let busy = false;
        const intent: Lookup = { date, game, trigger,
          isReading: reading.isReading, canFocus: reading.canFocus, abandonFocus: reading.abandonFocus,
          isBusy: () => busy, setBusy: value => { busy = value; },
          report: phase => {
            if (phase !== "loading") reading.stop();
            setFeedback(previous => previous?.intent === intent ? { intent, phase } : previous);
          },
        };
        setFeedback({ intent, phase: "loading" });
        setSelection(intent);
      }}>{text}</button>
      {selected && feedback?.intent === selected && <span role="status" data-official-card-feedback className="block text-xs text-text-secondary">
        {feedback.phase === "loading" ? (zh ? "查找中…" : "Looking up…")
          : feedback.phase === "error" ? (zh ? "查找失败，可再按一次重试。" : "Lookup failed. Press again to retry.")
          : feedback.phase === "unverified" ? (zh ? "暂无法核对此场，上方可查看已核实终场。" : "This game could not be verified. Confirmed finals are above.")
          : (zh ? "已找到场次，请主动打开本场技术统计。" : "Game found. Open its box score to view statistics.")}
      </span>}
      {offer && canRecheckOfficialCard(offer, view, game) &&
        <OfficialRecheck offer={offer} view={view} card={game} zh={zh} dismiss={cancelRecheck} request={recheckRequest} returnFocus={returnRecheckFocus} />}
    </>;
  };
  const portalHost = lateReturn && typeof document !== "undefined"
    ? document.getElementById("late-official-return-root") : null;
  return <CardLookupContext.Provider value={{ view, lookup }}>
    {portalHost && lateReturn && isActiveLateOfficialCardReturn(lateReturn) && createPortal(<OfficialLateReturnButton offer={lateReturn} zh={zh} dismiss={dismissLateOfficialCardReturn}
      activate={(touch, inline) => returnOnRequest(lateReturn, touch, inline)} />, portalHost)}
    {dates.length > 0 && <div className="mb-4 space-y-1 rounded-xl border border-border bg-bg-card p-1">
      {dates.map(date => <OfficialDisclosure key={[view.date, view.timeZone, date, zh].join(":")}
        label={label} zh={zh} context={zh ? "美东 " + date : date + " ET"}
        external={lookup?.date === date ? lookup : null}
        onManualRead={cancelRecheck}
        clearLookup={() => { cancelRecheck(); setSelection(previous => previous?.date === date ? null : previous); }}
        failure={zh ? "暂时无法确认 NBA 官方终场。" : "NBA final scores could not be confirmed."}
        load={async (signal, reload) => {
          const [rows, value] = await Promise.all([
            import("./OfficialFinalsRows"), fetchOfficial(new URLSearchParams({ date }), signal),
          ]);
          return rows.officialDay(value, date, view.timeZone, zh, reload);
        }} />)}
    </div>}
    <LookupReadingBoundary lookup={lookup} change={feedback?.intent === lookup ? feedback.phase : "closed"}>
      {children?.(action)}
    </LookupReadingBoundary>
  </CardLookupContext.Provider>;
}
