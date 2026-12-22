import { useState } from 'react';

// The theme of the whole site is the data-theme attribute on <html>. index.html sets it from localStorage before the first paint; the colours are tokens in styles.css.
type Theme = 'dark' | 'light';
const THEMES: [Theme, string][] = [['dark', 'Dark'], ['light', 'Light']];

export default function ThemeSwitch() {
  const [theme, setTheme] = useState<Theme>(() => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'));
  const choose = (t: Theme) => {
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem('fa_theme', t); } catch { /* storage is blocked: the choice lasts until the page is closed */ }
    setTheme(t);
  };
  return (
    <div className="tabs theme-switch" role="group" aria-label="Theme">
      {THEMES.map(([t, label]) => <button key={t} className={theme === t ? 'on' : ''} aria-pressed={theme === t} onClick={() => choose(t)}>{label}</button>)}
    </div>
  );
}
