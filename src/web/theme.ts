import { useEffect, useState, useSyncExternalStore } from 'react';

/** System follows macOS; the others override it. */
export const Theme = { System: 'system', Dark: 'dark', Graphite: 'graphite', Light: 'light' } as const;
export type Theme = (typeof Theme)[keyof typeof Theme];
export const THEMES: readonly Theme[] = Object.values(Theme);

const STORAGE_KEY = 'bitdog.theme';
const DARK_QUERY = '(prefers-color-scheme: dark)';

const systemDark = () => matchMedia(DARK_QUERY).matches;
const onSystemChange = (notify: () => void) => {
  const query = matchMedia(DARK_QUERY);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
};

/** The chosen theme, kept between launches, and whether the screen is dark right now. */
export function useTheme(): { theme: Theme; setTheme: (theme: Theme) => void; dark: boolean } {
  const [theme, setTheme] = useState<Theme>(() => {
    const stored = localStorage.getItem(STORAGE_KEY);
    return THEMES.includes(stored as Theme) ? (stored as Theme) : Theme.System;
  });
  const system = useSyncExternalStore(onSystemChange, systemDark);
  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, theme);
    if (theme === Theme.System) delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
  }, [theme]);
  return { theme, setTheme, dark: theme === Theme.System ? system : theme !== Theme.Light };
}
