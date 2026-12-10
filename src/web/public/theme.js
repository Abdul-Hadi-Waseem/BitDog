// Applies the stored theme before the first paint, so the window never flashes the wrong one. The page's
// Content-Security-Policy blocks inline scripts, hence a file. useTheme (src/web/theme.ts) takes over once React runs.
try {
  const theme = localStorage.getItem('bitdog.theme');
  if (theme === 'dark' || theme === 'graphite' || theme === 'light') document.documentElement.dataset.theme = theme;
} catch {
  // No storage: the system theme shows until React runs.
}
