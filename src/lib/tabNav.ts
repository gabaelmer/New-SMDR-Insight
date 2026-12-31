import type { KeyboardEvent } from 'react';

/**
 * Handles WAI-ARIA horizontal tablist keyboard navigation (ArrowLeft, ArrowRight, Home, End)
 * and moves DOM focus to the newly selected tab button.
 */
export function handleTabListKeyDown<T extends string | number>(
  e: KeyboardEvent<HTMLElement>,
  order: readonly T[],
  activeId: T | undefined,
  onSelect: (nextId: T) => void
): void {
  if (order.length === 0) return;
  const activeIdx = activeId !== undefined ? order.indexOf(activeId) : -1;
  const buttons = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
  const focusedIdx = Array.from(buttons).findIndex((btn) => btn === document.activeElement);
  const idx = focusedIdx >= 0 ? focusedIdx : activeIdx >= 0 ? activeIdx : 0;

  let nextIdx = -1;
  if (e.key === 'ArrowRight') nextIdx = (idx + 1) % order.length;
  else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + order.length) % order.length;
  else if (e.key === 'Home') nextIdx = 0;
  else if (e.key === 'End') nextIdx = order.length - 1;

  if (nextIdx < 0) return;
  e.preventDefault();
  onSelect(order[nextIdx]);
  buttons[nextIdx]?.focus();
}
