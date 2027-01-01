import { X } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';
import { useToastContext } from './ui/ToastRegion.tsx';

export interface NoticeProps {
  variant: 'success' | 'error' | 'info';
  onDismiss?: () => void;
  className?: string;
  children: ReactNode;
}

export function Notice({ variant, onDismiss, className = '', children }: NoticeProps) {
  const toast = useToastContext();
  const isError = variant === 'error';
  const textChild = typeof children === 'string' ? children.trim() : '';
  const shouldToast = Boolean(toast && variant === 'success' && onDismiss && textChild);
  const onDismissRef = useRef(onDismiss);
  const lastToastedRef = useRef<string | null>(null);

  useEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);

  useEffect(() => {
    if (!shouldToast || !toast) {
      lastToastedRef.current = null;
      return;
    }
    if (lastToastedRef.current === textChild) return;
    lastToastedRef.current = textChild;
    toast.success(textChild);
    onDismissRef.current?.();
  }, [shouldToast, toast, textChild]);

  if (!children || shouldToast) return null;

  return (
    <div
      role={isError ? 'alert' : 'status'}
      className={`px-4 py-2.5 text-xs rounded-[14px] flex items-center justify-between gap-3 ${
        isError
          ? 'border border-red-400/40 bg-red-500/15 backdrop-blur-sm text-red-900 dark:text-red-200'
          : 'glass-notice text-slate-900 dark:text-slate-100'
      } ${className}`}
    >
      <span className="min-w-0 break-words">{children}</span>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label={isError ? 'Dismiss error' : 'Dismiss message'}
          className={`p-1 min-w-[36px] min-h-[36px] sm:min-w-[28px] sm:min-h-[28px] inline-flex items-center justify-center rounded-md shrink-0 ${
            isError
              ? 'text-red-800 hover:text-red-950 dark:text-red-200 dark:hover:text-white'
              : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
          }`}
        >
          <X className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
}
