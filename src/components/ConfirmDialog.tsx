import { AlertTriangle, X } from 'lucide-react';
import { useId, useRef } from 'react';
import { useDialogFocus } from '../hooks/useDialogFocus.ts';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
  variant?: 'danger' | 'primary';
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel = 'Cancel',
  variant = 'danger',
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const titleId = useId();
  const descId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  useDialogFocus({
    containerRef: dialogRef,
    open,
    onClose: onCancel,
    disableEscape: busy,
    initialFocusRef: cancelBtnRef,
  });

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-y-auto bg-slate-950/55 backdrop-blur-sm"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) {
          onCancel();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        tabIndex={-1}
        className="glass-panel w-full max-w-md max-h-[90vh] overflow-y-auto rounded-[20px] p-5 shadow-2xl space-y-4 outline-none"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div
              className={`w-9 h-9 rounded-[12px] flex items-center justify-center shrink-0 border ${
                variant === 'danger'
                  ? 'bg-red-500/15 border-red-400/35 text-red-700 dark:text-red-300'
                  : 'bg-[var(--accent-soft)] border-[var(--accent-soft-border)] text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)]'
              }`}
            >
              <AlertTriangle className="w-4 h-4" />
            </div>
            <div>
              <h2
                id={titleId}
                className="text-sm font-semibold text-slate-900 dark:text-slate-100"
              >
                {title}
              </h2>
              <p
                id={descId}
                className="text-xs text-slate-600 dark:text-slate-300 mt-1 leading-relaxed"
              >
                {description}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            aria-label="Close confirmation dialog"
            className="p-1.5 min-w-[36px] min-h-[36px] sm:min-w-[28px] sm:min-h-[28px] inline-flex items-center justify-center rounded-[9px] text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            ref={cancelBtnRef}
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="glass-btn-secondary px-3.5 py-2 min-h-[40px] sm:min-h-[34px] rounded-[11px] text-xs font-medium disabled:opacity-50"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className={`px-3.5 py-2 min-h-[40px] sm:min-h-[34px] rounded-[11px] text-xs font-semibold transition-colors disabled:opacity-50 ${
              variant === 'danger'
                ? 'bg-red-600 hover:bg-red-700 text-white'
                : 'glass-btn-primary'
            }`}
          >
            {busy ? 'Working...' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
