import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Syncs a string state value with a URL query parameter via history.replaceState
 * so tabs and filters survive reloads without polluting browser back history.
 */
export function useUrlState<T extends string>(
  key: string,
  defaultValue: T,
  allowedValues?: readonly T[]
): [T, (next: T) => void] {
  const allowedRef = useRef(allowedValues);
  allowedRef.current = allowedValues;

  const readValue = useCallback((): T => {
    if (typeof window === 'undefined') return defaultValue;
    const raw = new URLSearchParams(window.location.search).get(key);
    if (raw === null) return defaultValue;
    const allowed = allowedRef.current;
    if (allowed && !allowed.includes(raw as T)) return defaultValue;
    return raw as T;
  }, [key, defaultValue]);

  const [value, setValueState] = useState<T>(readValue);

  useEffect(() => {
    const onPopState = () => {
      setValueState(readValue());
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [readValue]);

  const setValue = useCallback(
    (next: T) => {
      setValueState(next);
      if (typeof window === 'undefined') return;
      const url = new URL(window.location.href);
      if (!next || next === defaultValue) {
        url.searchParams.delete(key);
      } else {
        url.searchParams.set(key, next);
      }
      const nextUrl = `${url.pathname}${url.search}${url.hash}`;
      const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (nextUrl !== currentUrl) {
        window.history.replaceState(null, '', nextUrl);
      }
    },
    [key, defaultValue]
  );

  return [value, setValue];
}
