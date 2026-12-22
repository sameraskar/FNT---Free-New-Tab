import type { ThemePreference } from '../types';

export type ResolvedTheme = 'dark' | 'light';

export function resolveTheme(pref: ThemePreference | undefined, prefersLight: boolean): ResolvedTheme {
  if (pref === 'light') return 'light';
  if (pref === 'dark') return 'dark';
  return prefersLight ? 'light' : 'dark';
}
