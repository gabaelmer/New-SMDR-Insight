import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';
import {
  createContext,
  type FocusEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

export type ToastTone = 'info' | 'success' | 'error';

export interface ToastItem {
  id: number;
  tone: ToastTone;
  message: string;
}

interface ToastContextValue {
  notify: (message: string, tone?: ToastTone) => void;
  success: (message: string) => void;
  error: (message: string) => void;
  info: (message: string) => void;
  dismiss: (id: number) => void;
}

interface ToastTimerMeta {
  timerId: number | null;
  remainingMs: number;
  startedAt: number;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const NOOP_TOAST: ToastContextValue = {
  notify: () => {},
  success: () => {},
  error: () => {},
  info: () => {},
  dismiss: () => {},
};

export function useToastContext(): ToastContextValue | null {
  return useContext(ToastContext);
}

export function useToast(): ToastContextValue {
  return useContext(ToastContext) ?? NOOP_TOAST;
}

const MAX_TOASTS = 5;
const AUTO_DISMISS_MS = 4000;
const MIN_RESUME_MS = 800;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextIdRef = useRef(1);
  const activeIdsRef = useRef<number[]>([]);
  const timerMetaRef = useRef<Map<number, ToastTimerMeta>>(new Map());
  const pausedRef = useRef(false);

  const clearTimer = useCallback((id: number) => {
    const meta = timerMetaRef.current.get(id);
    if (meta?.timerId !== null && meta?.timerId !== undefined) {
      window.clearTimeout(meta.timerId);
    }
    timerMetaRef.current.delete(id);
  }, []);

  const scheduleTimer = useCallback((id: number, delayMs: number) => {
    const safeDelay = Math.max(MIN_RESUME_MS, delayMs);
    const timerId = window.setTimeout(() => {
      timerMetaRef.current.delete(id);
      activeIdsRef.current = activeIdsRef.current.filter((itemId) => itemId !== id);
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, safeDelay);
    timerMetaRef.current.set(id, {
      timerId,
      remainingMs: safeDelay,
      startedAt: Date.now(),
    });
  }, []);

  const pauseAll = useCallback(() => {
    if (pausedRef.current) return;
    pausedRef.current = true;
    const now = Date.now();
    for (const [id, meta] of timerMetaRef.current.entries()) {
      if (meta.timerId !== null) {
        window.clearTimeout(meta.timerId);
        const elapsed = Math.max(0, now - meta.startedAt);
        timerMetaRef.current.set(id, {
          timerId: null,
          remainingMs: Math.max(MIN_RESUME_MS, meta.remainingMs - elapsed),
          startedAt: 0,
        });
      }
    }
  }, []);

  const resumeAll = useCallback(() => {
    if (!pausedRef.current) return;
    pausedRef.current = false;
    for (const [id, meta] of Array.from(timerMetaRef.current.entries())) {
      if (meta.timerId === null) {
        scheduleTimer(id, meta.remainingMs);
      }
    }
  }, [scheduleTimer]);

  const dismiss = useCallback(
    (id: number) => {
      clearTimer(id);
      activeIdsRef.current = activeIdsRef.current.filter((itemId) => itemId !== id);
      setToasts((prev) => {
        const next = prev.filter((item) => item.id !== id);
        if (next.length === 0) pausedRef.current = false;
        return next;
      });
    },
    [clearTimer]
  );

  const notify = useCallback(
    (message: string, tone: ToastTone = 'info') => {
      const trimmed = message.trim();
      if (!trimmed) return;
      const id = nextIdRef.current++;
      const nextIds = [...activeIdsRef.current, id];
      const overflow = nextIds.length - MAX_TOASTS;
      if (overflow > 0) {
        const evictedIds = nextIds.splice(0, overflow);
        for (const evictedId of evictedIds) {
          clearTimer(evictedId);
        }
      }
      activeIdsRef.current = nextIds;
      setToasts((prev) => [...prev.slice(-(MAX_TOASTS - 1)), { id, tone, message: trimmed }]);
      if (tone === 'error') return;
      if (pausedRef.current) {
        timerMetaRef.current.set(id, {
          timerId: null,
          remainingMs: AUTO_DISMISS_MS,
          startedAt: 0,
        });
        return;
      }
      scheduleTimer(id, AUTO_DISMISS_MS);
    },
    [clearTimer, scheduleTimer]
  );

  useEffect(() => {
    const timers = timerMetaRef.current;
    return () => {
      for (const meta of timers.values()) {
        if (meta.timerId !== null) window.clearTimeout(meta.timerId);
      }
      timers.clear();
      activeIdsRef.current = [];
      pausedRef.current = false;
    };
  }, []);

  const value = useMemo<ToastContextValue>(
    () => ({
      notify,
      success: (message: string) => notify(message, 'success'),
      error: (message: string) => notify(message, 'error'),
      info: (message: string) => notify(message, 'info'),
      dismiss,
    }),
    [notify, dismiss]
  );

  return (
    <ToastContext.Provider value={value}>
      {children}
      <ToastRegion
        toasts={toasts}
        onDismiss={dismiss}
        onPause={pauseAll}
        onResume={resumeAll}
      />
    </ToastContext.Provider>
  );
}

function ToastRegion({
  toasts,
  onDismiss,
  onPause,
  onResume,
}: {
  toasts: ToastItem[];
  onDismiss: (id: number) => void;
  onPause: () => void;
  onResume: () => void;
}) {
  if (toasts.length === 0) return null;

  function handleBlurCapture(e: FocusEvent<HTMLDivElement>) {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      onResume();
    }
  }

  return (
    <div
      className="ui-toast-region"
      role="region"
      aria-label="Notifications"
      onMouseEnter={onPause}
      onMouseLeave={onResume}
      onFocusCapture={onPause}
      onBlurCapture={handleBlurCapture}
    >
      {toasts.map((toast) => {
        const Icon =
          toast.tone === 'success' ? CheckCircle2 : toast.tone === 'error' ? AlertCircle : Info;
        const accentClass =
          toast.tone === 'success'
            ? 'text-emerald-700 dark:text-emerald-300'
            : toast.tone === 'error'
              ? 'text-rose-700 dark:text-rose-300'
              : 'text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)]';
        return (
          <div
            key={toast.id}
            role={toast.tone === 'error' ? 'alert' : 'status'}
            className="ui-toast-item rounded-[14px] px-3.5 py-2.5 flex items-start gap-2.5 text-xs"
          >
            <Icon className={`w-4 h-4 shrink-0 mt-0.5 ${accentClass}`} aria-hidden="true" />
            <p className="flex-1 min-w-0 leading-snug text-slate-900 dark:text-slate-100 break-words">
              {toast.message}
            </p>
            <button
              type="button"
              onClick={() => onDismiss(toast.id)}
              aria-label="Dismiss notification"
              className="min-w-[32px] min-h-[32px] sm:min-w-[24px] sm:min-h-[24px] -my-1 -mr-1 inline-flex items-center justify-center rounded-md text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 transition-colors shrink-0"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
