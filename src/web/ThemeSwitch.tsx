import { ToggleButton, ToggleButtonGroup } from 'react-aria-components';
import { THEMES, type Theme } from './theme.ts';

const LABEL: Readonly<Record<Theme, string>> = { system: 'Auto', dark: 'Dark', graphite: 'Graphite', light: 'Light' };

/** Auto follows macOS; the others hold whatever the system does. */
export function ThemeSwitch({ theme, onChange }: { theme: Theme; onChange: (theme: Theme) => void }) {
  return (
    <ToggleButtonGroup aria-label="Appearance" disallowEmptySelection selectedKeys={[theme]} onSelectionChange={([key]) => onChange(key as Theme)} className="flex rounded border border-line text-[11px]">
      {THEMES.map((t) => <ToggleButton key={t} id={t} className="flex-1 px-1.5 py-0.5 text-muted selected:bg-accent-soft selected:text-text">{LABEL[t]}</ToggleButton>)}
    </ToggleButtonGroup>
  );
}
