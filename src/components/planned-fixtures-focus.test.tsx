import { expect, it, vi } from 'vitest';
import * as Planned from './PlannedFixtures';

function movement(options: { before?: number; after?: number; relation?: number; remains?: boolean; keyboard?: boolean; ready?: boolean; pointer?: boolean; keyAfterPointer?: boolean; beforeLift?: number; afterLift?: number; scale?: boolean } = {}) {
  const Boundary = (Planned as typeof Planned & { UpcomingFocusBoundary?: unknown }).UpcomingFocusBoundary;
  expect(Boundary).toBeDefined();
  type BoundaryInstance = {
    props: { revealed: boolean };
    boundary: { current: unknown };
    componentDidMount?: () => void;
    componentWillUnmount?: () => void;
    getSnapshotBeforeUpdate(previous: { revealed: boolean }): unknown;
    componentDidUpdate(previous: { revealed: boolean }, state: unknown, snapshot: unknown): void;
  };
  const instance = new (Boundary as unknown as new (props: { revealed: boolean }) => BoundaryInstance)({ revealed: false });
  const scrollBy = vi.fn();
  let top = options.before ?? 475, lift = options.beforeLift ?? 0;
  const rect = () => ({ top, bottom: top + 44, left: 80, right: 240, width: 160, height: 44 });
  const focus = {
    isConnected: true, matches: () => options.keyboard ?? true, contains: (point: unknown) => point === focus,
    getBoundingClientRect: rect,
  };
  const nav = { getBoundingClientRect: () => ({ top: 755, left: 0, right: 375, width: 375, height: 57 }) };
  const doc = {
    visibilityState: 'visible', hasFocus: () => true, activeElement: focus as unknown, elementFromPoint: () => focus,
    querySelector: (selector: string) => selector.includes('Mobile navigation') ? nav : null,
    defaultView: {
      innerHeight: 812, innerWidth: 375, scrollBy,
      getComputedStyle: () => ({
        outlineWidth: '2px', outlineOffset: '2px', transform: lift ? `matrix(1, 0, 0, 1, 0, ${-lift})` : 'none',
      }),
      DOMMatrixReadOnly: class {
        is2D = true; a = options.scale ? 1.2 : 1; b = 0; c = 0; d = 1; e = 0; f = -lift;
      },
    },
  };
  const listeners = new Map<string, (event: { isTrusted: boolean }) => void>();
  const scope = {
    addEventListener: (type: string, listener: (event: { isTrusted: boolean }) => void) => listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
  };
  instance.boundary.current = { ownerDocument: doc, closest: () => scope, contains: () => false, compareDocumentPosition: () => options.relation ?? 4 };
  instance.componentDidMount?.();
  if (options.pointer) listeners.get('pointerdown')?.({ isTrusted: true });
  if (options.keyAfterPointer) listeners.get('keydown')?.({ isTrusted: true });
  instance.props = { revealed: options.ready ?? true };
  const snapshot = instance.getSnapshotBeforeUpdate({ revealed: false });
  top = options.after ?? 1261; lift = options.afterLift ?? 0;
  if (options.remains === false) doc.activeElement = {};
  instance.componentDidUpdate({ revealed: false }, null, snapshot);
  if (options.ready !== false) expect(listeners.size).toBe(0);
  instance.componentWillUnmount?.();
  expect(listeners.size).toBe(0);
  return scrollBy;
}
it('scrolls the minimum distance after expansion obscures the same visible keyboard focus', () => {
  expect(movement()).toHaveBeenCalledExactlyOnceWith({ top: 554, behavior: 'instant' });
});
it.each([
  { before: -200 }, { after: 650 }, { relation: 2 }, { remains: false }, { keyboard: false }, { ready: false },
])('does not intervene in the negative focus case %j', options => {
  expect(movement(options)).not.toHaveBeenCalled();
});


it('does not scroll for pointer selection on the same keyboard-styled element', () => {
  expect(movement({ pointer: true })).not.toHaveBeenCalled();
});
it('honors a new trusted keyboard interaction after pointer selection', () => {
  expect(movement({ pointer: true, keyAfterPointer: true })).toHaveBeenCalledTimes(1);
});

it.each([false, true])('keeps the resting outline visible after a lifted control moves (pointer then keyboard=%s)', pointer => {
  expect(movement({ pointer, keyAfterPointer: pointer, beforeLift: 1.5, afterLift: 2, after: 1260.5 }))
    .toHaveBeenCalledExactlyOnceWith({ top: 556, behavior: 'instant' });
});
it('does not add movement if browser anchoring already keeps the resting outline in place', () => {
  expect(movement({ before: 707, after: 709, beforeLift: 2, afterLift: 0 })).not.toHaveBeenCalled();
});
it('does not treat a scaled transform as a pure vertical lift', () => {
  expect(movement({ afterLift: 2, scale: true })).toHaveBeenCalledExactlyOnceWith({ top: 554, behavior: 'instant' });
});
