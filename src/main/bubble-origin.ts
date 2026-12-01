/**
 * bubble-origin.ts — where the collapsed sprite goes back to when the bubble closes.
 *
 * window.ts remembers the sprite window's top-left from before the bubble
 * opened and restores it on collapse, so repeated open/close can't make Clippy
 * creep across the screen. Bug (0.24.15): anything that MOVED the window while
 * the bubble was open — the user dragging Clippy, "Center on Screen", follow
 * mode — left that remembered spot stale, so when the bubble closed (often by
 * its auto-hide timer, seconds later) Clippy jumped back to where he had been
 * before the drag. It only happened when he was moved with a bubble showing,
 * which is why it looked random.
 *
 * Fix: note where the window was right after the last resize; whatever it has
 * moved by since then is applied to the remembered spot as well.
 */

export interface Point { x: number; y: number }

/**
 * The remembered collapse origin, carried along with any move the window has
 * made since `placedAt` (its position right after the last bubble resize).
 * Returns `origin` unchanged when nothing moved or a value is missing/invalid.
 */
export function carryOrigin(origin: Point | null, placedAt: Point | null, now: Point): Point | null {
  if (!origin || !placedAt) return origin;
  const dx = now.x - placedAt.x;
  const dy = now.y - placedAt.y;
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) return origin;
  return { x: origin.x + dx, y: origin.y + dy };
}
