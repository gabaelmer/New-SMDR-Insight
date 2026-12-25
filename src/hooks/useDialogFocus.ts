import { type RefObject, useEffect, useRef } from 'react';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute('aria-hidden') && el.getClientRects().length > 0
  );
}

export interface UseDialogFocusOptions {
  containerRef: RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  disableEscape?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  lockScroll?: boolean;
}

/**
 * Manages accessible dialog/drawer focus:
 * - Moves focus inside when opened (or to initialFocusRef if provided)
 * - Traps Tab and Shift+Tab within the container
 * - Closes on Escape unless disableEscape is true (e.g. while saving)
 * - Restores focus to the previously focused element on close
 * - Locks body scroll while open
 */
export function useDialogFocus({
  containerRef,
  open,
  onClose,
  disableEscape = false,
  initialFocusRef,
  lockScroll = true,
}: UseDialogFocusOptions): void {
  const onCloseRef = useRef(onClose);
  const disableEscapeRef = useRef(disableEscape);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    disableEscapeRef.current = disableEscape;
  }, [disableEscape]);

  useEffect(() => {
    if (!open) return;
    const prevFocused = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    if (lockScroll) {
      document.body.style.overflow = 'hidden';
    }

    const focusTimer = window.setTimeout(() => {
      if (initialFocusRef?.current && !initialFocusRef.current.hasAttribute('disabled')) {
        initialFocusRef.current.focus();
        return;
      }
      const container = containerRef.current;
      if (!container) return;
      const focusable = getFocusableElements(container);
      if (focusable.length > 0) {
        focusable[0].focus();
      } else {
        container.focus();
      }
    }, 0);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (!disableEscapeRef.current) {
          e.preventDefault();
          onCloseRef.current();
        }
        return;
      }
      if (e.key !== 'Tab') return;
      const container = containerRef.current;
      if (!container) return;
      const focusable = getFocusableElements(container);
      if (focusable.length === 0) {
        e.preventDefault();
        container.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement as HTMLElement | null;

      if (e.shiftKey) {
        if (!active || active === first || !container.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (!active || active === last || !container.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('keydown', handleKeyDown);
      if (lockScroll) {
        document.body.style.overflow = prevOverflow;
      }
      if (prevFocused && typeof prevFocused.focus === 'function' && document.body.contains(prevFocused)) {
        prevFocused.focus();
      }
    };
  }, [open, containerRef, initialFocusRef, lockScroll]);
}
