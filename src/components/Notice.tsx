import { X } from 'lucide-react';
import type { ReactNode } from 'react';

export interface NoticeProps {
  variant: 'success' | 'error' | 'info';
  onDismiss?: () => void;
  className?: string;
  children: ReactNode;
}

export function Notice({ variant, onDismiss, className = '', children }: NoticeProps) {
  if (!children) return null;
  const isError = variant === 'error';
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
          className={`p-1 min-w-[24px] min-h-[24px] inline-flex items-center justify-center rounded-md shrink-0 ${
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
