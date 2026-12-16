import { useLayoutEffect, useRef, useState } from "react";
import type { LateOfficialCardReturn } from "./official-card-return";

const readingMarker = "h1,h2,h3,[role=heading],kbd,progress,[role=progressbar]";
const blocked = `a[href],button,input,select,textarea,label,[role=button],[role=link],article,nav,[tabindex]:not([tabindex='-1']),[contenteditable],iframe,footer div > p:first-child,${readingMarker}`;
const geometryProperties = /^(?:transform|translate|rotate|scale|offset[-a-z]|inset|top|right|bottom|left|(?:min|max)?(?:Width|Height)|width|height|block|inline|margin|padding|grid|gap|flex)/i;
export type LateReturnTouch = { x: number; y: number };
export const lateReturnTapMargin = 24;
const initialTabScrollWindow = 900;

export function stickyDateBandBottom(doc: Document) {
  const band = doc.querySelector("main .site-sticky-offset");
  if (!band) return 0;
  const style = getComputedStyle(band);
  const top = parseFloat(style.top), height = band.getBoundingClientRect().height;
  return style.position === "sticky" && Number.isFinite(top) && height > 0 ? top + height : 0;
}

type Bounds = Pick<DOMRect, "left" | "right" | "top" | "bottom">;

export function lateReturnOffset(
  button: Bounds, avoid: readonly Bounds[], viewportTop: number, viewportBottom = button.bottom,
) {
  const height = button.bottom - button.top;
  if (!(height > 0)) return null;
  const horizontal = avoid.filter(rect => rect.right + 8 > button.left && rect.left - 8 < button.right);
  const fits = (offset: number) => button.top - offset >= viewportTop && button.bottom - offset <= viewportBottom &&
    horizontal.every(rect => rect.bottom + 8 <= button.top - offset || rect.top - 8 >= button.bottom - offset);
  const nearby = [Math.max(0, button.bottom - viewportBottom), height + 12, 2 * (height + 12)].find(fits);
  if (nearby !== undefined) return nearby;
  // Preserve the ordinary slots and the nearest safe gap above them first.
  const above = horizontal.map(rect => button.bottom - (rect.top - 8))
    .filter(offset => offset >= 0).sort((a, b) => a - b).find(fits);
  if (above !== undefined) return above;
  // On a phone there can be a final strip below the floating-controls line
  // and above the actual bottom bar. Do not use space beyond that boundary.
  if (viewportBottom <= button.bottom) return null;
  return horizontal.map(rect => button.top - (rect.bottom + 8))
    .filter(offset => offset < 0).sort((a, b) => b - a).find(fits) ?? null;
}

const floating = "mobile-floating fixed right-3 z-30 sm:right-20";
const buttonFace = "box-border flex min-h-11 min-w-11 w-max max-w-[calc(100vw-1.5rem)] items-center rounded-xl border border-accent bg-bg-card text-left text-xs font-semibold text-text-primary";
const fullFace = "flex-wrap gap-x-2 px-3 py-2";
const compactFace = "flex-col justify-center px-2 py-1 leading-tight";
type Placement = { offset: number; compact: boolean };

export default function OfficialLateReturnButton({ offer, zh, dismiss, activate }: {
  offer: LateOfficialCardReturn; zh: boolean; dismiss: (offer: LateOfficialCardReturn) => void; activate: (touch: LateReturnTouch | null, inline: HTMLButtonElement | null) => void;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const dock = useRef<HTMLDivElement>(null);
  const touchPress = useRef(false);
  const actionButton = useRef<HTMLButtonElement>(null);
  const pendingTab = useRef<KeyboardEvent | null>(null);
  const revealUntil = useRef(0);
  const fullMeasure = useRef<HTMLSpanElement>(null);
  const compactMeasure = useRef<HTMLSpanElement>(null);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const [inlineFocus, setInlineFocus] = useState(false);
  const [inlineMargin, setInlineMargin] = useState<number | undefined>();
  useLayoutEffect(() => {
    const host = window, doc = document, anchor = surface.current, baselineDock = dock.current;
    const button = anchor?.querySelector("button");
    if (!anchor || !baselineDock || !button) return;
    let frame = 0, tabFrame = 0;
    let press: { id: number; released: boolean; obstructed: boolean; x: number; y: number } | null = null;
    const targets = new Map<Element, boolean>();
    const motions = new Map<Element, Set<string>>();
    const readingGroups = new WeakSet<Element>();
    const textParents = new Map<Element, boolean>();
    const textContainers = new WeakSet<Element>();
    let awaitingTextVisibility = false;

    function readingGroup(target: Element) {
      const parent = target.parentElement;
      return parent && target.matches(readingMarker) && !parent.matches("body,html,main,footer,section,article,nav")
        ? parent : null;
    }
    function inReadingGroup(node: Node) {
      for (let group = node.parentElement, depth = 0; group && depth < 5; group = group.parentElement, depth++) {
        if (readingGroups.has(group)) return true;
      }
      return false;
    }

    // Only while the offer exists, track blockers already in/entering the
    // viewport. An off-screen control needs no repeated geometry reads.
    const intersection = typeof IntersectionObserver === "undefined" ? null
      : new IntersectionObserver(entries => {
        for (const { target, isIntersecting } of entries) {
          if (targets.has(target)) targets.set(target, isIntersecting);
          if (textParents.has(target)) textParents.set(target, isIntersecting);
        }
        awaitingTextVisibility = false;
        schedule();
      });
    function track(target: Element) {
      if (anchor!.contains(target)) return;
      if (!targets.has(target)) intersection?.observe(target);
      const group = readingGroup(target);
      if (group) readingGroups.add(group);
      targets.set(target, true);
    }
    function trackSubtree(node: Element) {
      if (anchor!.contains(node)) return;
      if (node.matches(blocked)) track(node);
      node.querySelectorAll(blocked).forEach(track);
    }

    function trackText(node: Node, changed: boolean) {
      const parent = node.parentElement;
      if (!parent || !node.nodeValue?.trim() || anchor!.contains(parent)) return;
      if (!textParents.has(parent)) {
        if (parent.closest("script,style,template,noscript,title,desc,.sr-only")) return;
        textParents.set(parent, changed || !intersection);
        intersection?.observe(parent);
        for (let element: Element | null = parent, depth = 0; element && depth < 4; element = element.parentElement, depth++) {
          textContainers.add(element);
        }
      } else if (changed) textParents.set(parent, true);
    }

    function trackTextSubtree(node: Node, changed: boolean) {
      if (anchor!.contains(node)) return;
      if (node.nodeType === Node.TEXT_NODE) { trackText(node, changed); return; }
      const walker = doc.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) trackText(walker.currentNode, changed);
    }

    function updatePlacement(next: Placement | null) {
      // If arriving content takes the safe spot while the button is focused,
      // retain that same DOM focus, rather than hiding it or jumping back to
      // floating mode as soon as another gap opens.
      if (!next && doc.activeElement === button) setInlineFocus(true);
      setPlacement(previous => previous?.offset === next?.offset && previous?.compact === next?.compact ? previous : next);
    }
    function place() {
      if (button!.hasAttribute("data-late-official-inline") && (!press || press.released)) {
        // The calendar bar sticks independently of the page underneath it.
        // Reserve the real height of its stuck band, so collapsing this row
        // and returning to the card cannot put a date button at its old point.
        const dateBottom = stickyDateBandBottom(doc);
        const ownTop = button!.getBoundingClientRect().top + host.scrollY - parseFloat(getComputedStyle(button!).marginTop);
        if (dateBottom > 0 && Number.isFinite(ownTop)) {
          setInlineMargin(Math.max(8, Math.ceil(dateBottom + lateReturnTapMargin - ownTop)));
        }
      }
      if (awaitingTextVisibility) return;
      for (const target of motions.keys()) if (!target.isConnected) motions.delete(target);
      if (motions.size) {
        // Layout-affecting transitions can cross the whole dock region.
        // Yield for their lifetime, rather than measuring every frame.
        if (press && !press.released) press.obstructed = true;
        else updatePlacement(null);
        return;
      }
      const outer = baselineDock!.getBoundingClientRect(), rect = button!.getBoundingClientRect();
      const full = fullMeasure.current?.getBoundingClientRect(), compact = compactMeasure.current?.getBoundingClientRect();
      if (!full || !compact) return;
      const baseline = { left: full.left, right: full.right, top: outer.bottom - full.height, bottom: outer.bottom };
      const compactBaseline = { left: compact.left, right: compact.right, top: outer.bottom - compact.height, bottom: outer.bottom };
      const visualStartX = host.visualViewport?.offsetLeft ?? 0;
      const visualEndX = visualStartX + (host.visualViewport?.width ?? host.innerWidth);
      const inViewportWidth = (bounds: Bounds) => bounds.left >= visualStartX && bounds.right <= visualEndX;
      const visualEnd = (host.visualViewport?.offsetTop ?? 0) + (host.visualViewport?.height ?? host.innerHeight);
      const mobileBar = doc.querySelector("nav.safe-area-bottom")?.getBoundingClientRect();
      const lower = mobileBar && mobileBar.height > 0 && mobileBar.bottom >= visualEnd - 1
        ? Math.min(visualEnd, mobileBar.top - 8) : Math.min(visualEnd, baseline.bottom);
      const avoid: Bounds[] = [];
      const dimensions = new Map<Element, DOMRect>();
      const groupBounds = new Map<Element, DOMRect>();
      function boundsOf(target: Element) {
        let bounds = dimensions.get(target);
        if (!bounds) { bounds = target.getBoundingClientRect(); dimensions.set(target, bounds); }
        return bounds;
      }
      const focused = doc.activeElement;
      for (const [target, visible] of targets) {
        if (!target.isConnected) { targets.delete(target); intersection?.unobserve(target); continue; }
        if (!visible && target !== focused) continue;
        const bounds = boundsOf(target);
        if (!(bounds.width > 0 && bounds.height > 0)) continue;
        const group = readingGroup(target);
        if (group) {
          let region = groupBounds.get(group);
          if (!region) {
            region = boundsOf(group);
            groupBounds.set(group, region);
          }
          // Cover the progress card or the title/shortcut row, not an
          // arbitrary section that happens to contain a heading.
          const limit = target.matches("progress,[role=progressbar]") ? 144 : 80;
          if (region.height <= limit && region.width > 0 && region.height > 0) {
            if (!avoid.includes(region)) avoid.push(region);
            continue;
          }
        }
        avoid.push(bounds);
      }
      if (focused && focused !== doc.body && !anchor!.contains(focused) && !targets.has(focused)) {
        avoid.push(boundsOf(focused));
      }
      const top = (host.visualViewport?.offsetTop ?? 0) + (parseFloat(getComputedStyle(doc.documentElement).scrollPaddingTop) || 80);
      // A text node's line boxes, rather than a whole column or every span,
      // protect unmarked status/source labels in the candidate dock strip.
      const range = doc.createRange();
      for (const [parent, visible] of textParents) {
        if (!parent.isConnected) { textParents.delete(parent); intersection?.unobserve(parent); continue; }
        if (!visible) continue;
        const box = boundsOf(parent);
        if (box.width <= 1 || box.height <= 1 || box.right + 8 <= baseline.left || box.left - 8 >= baseline.right ||
            box.bottom + 8 <= top || box.top - 8 >= Math.max(baseline.bottom, lower) || getComputedStyle(parent).visibility !== "visible") continue;
        for (const node of parent.childNodes) {
          if (node.nodeType !== Node.TEXT_NODE || !node.nodeValue?.trim()) continue;
          range.selectNodeContents(node);
          for (const text of range.getClientRects()) {
            if (text.width > 0 && text.height > 0) avoid.push(text);
          }
        }
      }
      if (press && !press.released) {
        // Never slide off a contact: the same release must not act on the new
        // control underneath, nor use an offer that is now obstructing it.
        // An in-flow action may be above scroll padding and does not compete
        // for a floating slot. Still reject a release whose actual hit target
        // has been covered or moved to another control.
        if (button!.hasAttribute("data-late-official-inline")
          ? !button!.contains(doc.elementFromPoint(press.x, press.y))
          : !inViewportWidth(rect) || lateReturnOffset(rect, avoid, top, lower) !== 0) press.obstructed = true;
        return;
      }
      const offset = inViewportWidth(baseline) ? lateReturnOffset(baseline, avoid, top, lower) : null;
      const tightOffset = offset === null && inViewportWidth(compactBaseline)
        ? lateReturnOffset(compactBaseline, avoid, top, lower) : null;
      const next = offset !== null ? { offset, compact: false }
        : tightOffset !== null ? { offset: tightOffset, compact: true } : null;
      updatePlacement(next);
    }
    function schedule() {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; place(); });
    }

    const mutations = new MutationObserver(records => {
      let changed = false;
      for (const record of records) {
        if (anchor.contains(record.target)) continue; // ignore our own repositioning
        if (record.type === "characterData") {
          const control = record.target.parentElement?.closest(blocked);
          if (control) track(control);
          if (inReadingGroup(record.target) || record.target.nodeValue?.trim()) trackText(record.target, true);
        }
        changed = true;
        if (record.target instanceof Element) {
          const container = record.target.closest(blocked);
          if (container) track(container);
          if (record.type === "attributes" && record.target.matches(blocked)) track(record.target);
        }
        for (const node of record.addedNodes) {
          if (node instanceof Element) trackSubtree(node);
          trackTextSubtree(node, true);
        }
      }
      if (changed) schedule();
    });
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    doc.querySelectorAll(blocked).forEach(track);
    // One initial index and thereafter only affected subtrees, while this
    // temporary affordance exists. Geometry is event-driven, never polled.
    trackTextSubtree(doc.body, false);
    awaitingTextVisibility = !!intersection && textParents.size > 0;
    mutations.observe(doc.body, { childList: true, subtree: true, attributes: true, characterData: true,
      attributeFilter: ["class", "style", "hidden", "open", "inert", "href", "role", "tabindex", "contenteditable"] });
    resize?.observe(doc.body);
    resize?.observe(baselineDock);

    function start(event: PointerEvent) {
      if (!event.isTrusted || !event.isPrimary || event.button !== 0) return;
      revealUntil.current = 0;
      pendingTab.current = null;
      press = anchor!.contains(event.target as Node)
        ? { id: event.pointerId, released: false, obstructed: false, x: event.clientX, y: event.clientY } : null;
      if (press) place();
    }
    function release(event: PointerEvent) {
      if (!press || event.pointerId !== press.id) return;
      if (event.type === "pointercancel") press = null;
      else { press.x = event.clientX; press.y = event.clientY; place(); press.released = true; }
      schedule();
    }
    function click(event: MouseEvent) {
      if (!event.isTrusted) return;
      // Some touch browsers emit a compatibility click after pointerup even
      // when layout has already changed. Scope suppression to this press.
      if (event.detail > 0 && press?.obstructed && press.released) {
        press = null;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (!anchor!.contains(event.target as Node)) dismiss(offer);
    }
    const move = (event: TouchEvent) => {
      if (event.isTrusted && (!press || press.released) && !anchor.contains(event.target as Node)) dismiss(offer);
    };
    const wheel = (event: WheelEvent) => { if (event.isTrusted && (!press || press.released)) dismiss(offer); };
    function recordTab(event: KeyboardEvent) {
      if (!event.isTrusted) return;
      revealUntil.current = 0;
      pendingTab.current = event.key === "Tab" && !event.ctrlKey && !event.metaKey && !event.altKey
        ? event : null;
      cancelAnimationFrame(tabFrame);
      if (pendingTab.current) tabFrame = requestAnimationFrame(() => { pendingTab.current = null; });
    }
    function keyboardScroll(event: KeyboardEvent) {
      if (!event.isTrusted || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey ||
          (press && !press.released) ||
          !["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "].includes(event.key)) return;
      const target = event.target;
      if (target instanceof Element && (target.closest("input,select,textarea,[contenteditable],[role=combobox],[role=listbox]") ||
          (event.key === " " && target.closest("button,a[href],[role=button],[role=link]")))) return;
      setPlacement(null);
      dismiss(offer);
    }
    function motion(event: Event) {
      const target = event.target;
      if (!event.isTrusted || !(target instanceof Element) || anchor!.contains(target)) return;
      const name = event instanceof TransitionEvent ? "t:" + event.propertyName : "a:" + (event as AnimationEvent).animationName;
      if (event.type === "transitionrun" || event.type === "animationstart") {
        if (!textContainers.has(target) && !target.matches(blocked) && !target.querySelector(blocked)) return;
        if (event instanceof TransitionEvent) {
          if (!geometryProperties.test(event.propertyName)) return;
        } else if (!target.getAnimations().some(animation =>
          "animationName" in animation && animation.animationName === (event as AnimationEvent).animationName &&
          animation.effect instanceof KeyframeEffect && animation.effect.target === target &&
          animation.effect.getKeyframes().some(frame => Object.keys(frame).some(key => geometryProperties.test(key))))) return;
        if (!motions.has(target)) motions.set(target, new Set());
        motions.get(target)!.add(name);
      } else {
        const active = motions.get(target);
        if (!active?.delete(name)) return;
        if (!active.size) motions.delete(target);
      }
      schedule();
    }
    const motionEvents = ["transitionrun", "transitionend", "transitioncancel", "animationstart", "animationend", "animationcancel"] as const;
    place();
    host.addEventListener("resize", schedule);
    host.visualViewport?.addEventListener("resize", schedule);
    doc.addEventListener("scroll", schedule, { capture: true, passive: true });
    doc.addEventListener("focusin", schedule);
    doc.addEventListener("keydown", recordTab, true);
    doc.addEventListener("keydown", keyboardScroll);
    doc.addEventListener("pointerdown", start, true);
    doc.addEventListener("pointerup", release, true);
    doc.addEventListener("pointercancel", release, true);
    doc.addEventListener("click", click, true);
    doc.addEventListener("touchmove", move, { capture: true, passive: true });
    doc.addEventListener("wheel", wheel, { capture: true, passive: true });
    for (const event of motionEvents) doc.addEventListener(event, motion, true);
    return () => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(tabFrame);
      pendingTab.current = null;
      intersection?.disconnect();
      mutations.disconnect();
      resize?.disconnect();
      host.removeEventListener("resize", schedule);
      host.visualViewport?.removeEventListener("resize", schedule);
      doc.removeEventListener("scroll", schedule, true);
      doc.removeEventListener("focusin", schedule);
      doc.removeEventListener("keydown", recordTab, true);
      doc.removeEventListener("keydown", keyboardScroll);
      doc.removeEventListener("pointerdown", start, true);
      doc.removeEventListener("pointerup", release, true);
      doc.removeEventListener("pointercancel", release, true);
      doc.removeEventListener("click", click, true);
      doc.removeEventListener("touchmove", move, true);
      doc.removeEventListener("wheel", wheel, true);
      for (const event of motionEvents) doc.removeEventListener(event, motion, true);
    };
  }, [dismiss, offer, zh]);

  useLayoutEffect(() => {
    const button = actionButton.current;
    if (!inlineFocus || !button || revealUntil.current <= performance.now()) return;
    let frame = 0;
    const check = () => {
      frame = 0;
      if (document.activeElement !== button || revealUntil.current <= performance.now()) { stop(); return; }
      const vv = window.visualViewport, offset = vv?.offsetTop ?? 0;
      const css = getComputedStyle(document.documentElement);
      const top = offset + Math.max(parseFloat(css.scrollPaddingTop) || 0, stickyDateBandBottom(document) + lateReturnTapMargin);
      const bottom = offset + (vv?.height ?? window.innerHeight) - (parseFloat(css.scrollPaddingBottom) || 0);
      const box = button.getBoundingClientRect(), outline = 4;
      const delta = box.top < top + outline ? box.top - top - outline
        : box.bottom > bottom - outline ? box.bottom - bottom + outline : 0;
      if (!delta || box.height + 2 * outline > bottom - top) return;
      const max = (document.scrollingElement?.scrollHeight ?? window.innerHeight) - window.innerHeight;
      const shift = Math.max(0, Math.min(max, window.scrollY + delta)) - window.scrollY;
      if (Math.abs(shift) < 1) return;
      revealUntil.current = 0;
      stop();
      // This is a continuation of normal focus navigation. End any prior
      // smooth movement once, without moving focus or changing the scroll
      // behavior of subsequent events.
      window.scrollBy({ top: shift, behavior: "instant" });
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(check); };
    const stop = () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("scroll", schedule, true);
    };
    // Initial layout and native scroll may settle in different frames.
    document.addEventListener("scroll", schedule, { capture: true, passive: true });
    const timeout = window.setTimeout(stop, Math.max(0, revealUntil.current - performance.now()));
    schedule();
    return () => { window.clearTimeout(timeout); stop(); };
  }, [inlineFocus, inlineMargin]);

  const text = zh ? "回到原场" : "Return to game";
  const shortText = zh ? text : "Return";
  const matchup = `${offer.away} @ ${offer.home}`;
  const labels = (compact: boolean) => <>
    <span className="whitespace-nowrap text-accent">{compact ? shortText : text}</span>
    <span className="whitespace-nowrap">{matchup}</span>
  </>;
  return <div ref={surface} className="contents">
    <div ref={dock} className={floating + " pointer-events-none"} aria-hidden="true">
      <span ref={fullMeasure} className={`${buttonFace} ${fullFace} invisible absolute right-0 bottom-0`}>{labels(false)}</span>
      <span ref={compactMeasure} className={`${buttonFace} ${compactFace} invisible absolute right-0 bottom-0`}>{labels(true)}</span>
    </div>
    <span role="status" className="sr-only">{placement ? `${text} · ${matchup}` : ""}</span>
    <button ref={actionButton} type="button" data-late-official-return data-late-official-inline={inlineFocus ? "" : undefined} aria-label={`${text} ${matchup}`}
      onFocus={() => {
        const tab = pendingTab.current;
        pendingTab.current = null;
        revealUntil.current = tab && !tab.defaultPrevented ? performance.now() + initialTabScrollWindow : 0;
        if (!placement) setInlineFocus(true);
      }}
      onBlur={() => { revealUntil.current = 0; setInlineFocus(false); setInlineMargin(undefined); }}
      onPointerDown={event => { if (event.isPrimary) touchPress.current = event.pointerType === "touch"; }}
      onClick={event => {
        const touch = event.detail > 0 && (inlineFocus || touchPress.current) ? { x: event.clientX, y: event.clientY } : null;
        touchPress.current = false;
        activate(touch, inlineFocus ? event.currentTarget : null);
      }}
      className={`${buttonFace} ${!inlineFocus && placement?.compact ? compactFace : fullFace} focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${
        inlineFocus ? "relative mx-3 my-2 pointer-events-auto" : placement ? floating + " pointer-events-auto shadow-xl" : "sr-only pointer-events-none"
      }`}
      style={inlineFocus ? { marginTop: inlineMargin } : placement?.offset ? { transform: `translateY(${-placement.offset}px)` } : undefined}>
      {labels(!inlineFocus && (placement?.compact ?? false))}
    </button>
  </div>;
}
