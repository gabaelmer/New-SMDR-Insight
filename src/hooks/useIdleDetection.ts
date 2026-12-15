import { useCallback, useEffect, useState } from 'react';

interface UseIdleDetectionOptions {
  enabled: boolean;
  suppressed: boolean;
  timeoutMs?: number;
}

export function useIdleDetection({
  enabled,
  suppressed,
  timeoutMs = 60000,
}: UseIdleDetectionOptions) {
  const [isSleeping, setIsSleeping] = useState(false);

  const wake = useCallback(() => {
    setIsSleeping(false);
  }, []);

  const triggerSleep = useCallback(() => {
    if (!suppressed) {
      setIsSleeping(true);
    }
  }, [suppressed]);

  useEffect(() => {
    if (suppressed) {
      setIsSleeping(false);
    }
  }, [suppressed]);

  useEffect(() => {
    if (!enabled || suppressed) {
      if (!enabled) setIsSleeping(false);
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        setIsSleeping(true);
      }, timeoutMs);
    };

    const handleActivity = () => {
      setIsSleeping(false);
      schedule();
    };

    schedule();
    window.addEventListener('pointerdown', handleActivity, { passive: true });
    window.addEventListener('keydown', handleActivity, { passive: true });
    window.addEventListener('touchstart', handleActivity, { passive: true });

    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('pointerdown', handleActivity);
      window.removeEventListener('keydown', handleActivity);
      window.removeEventListener('touchstart', handleActivity);
    };
  }, [enabled, suppressed, timeoutMs]);

  return {
    isSleeping,
    wake,
    triggerSleep,
  };
}
