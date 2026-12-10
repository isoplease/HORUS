import { DEFAULT_THEME } from './model';
import type { ThemeSettings } from './types';

export function EmptyState({ text }: { text: string }) { return <div className="empty-state"><span>⌁</span><p>{text}</p></div>; }

export function EyeIcon({ crossed = false }: { crossed?: boolean }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z" /><circle cx="12" cy="12" r="2.5" />{crossed && <path d="m4 4 16 16" />}</svg>;
}

export function WindowControlIcon({ type }: { type: 'minimize' | 'maximize' | 'close' }) {
  if (type === 'minimize') return <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 11.5h10" /></svg>;
  if (type === 'maximize') return <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" /></svg>;
  return <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" /></svg>;
}


export interface SettingsPanelProps { open: boolean; onClose: () => void; theme: ThemeSettings; setTheme: (value: ThemeSettings) => void; decorations: boolean; setDecorations: (value: boolean) => void; settingsBlur: boolean; setSettingsBlur: (value: boolean) => void; hieroglyphMotion: boolean; setHieroglyphMotion: (value: boolean) => void; hieroglyphSpeed: number; setHieroglyphSpeed: (value: number) => void; autostart: boolean; autostartBusy: boolean; onAutostartChange: (value: boolean) => void; }
export function SettingsPanel({ open, onClose, theme, setTheme, decorations, setDecorations, settingsBlur, setSettingsBlur, hieroglyphMotion, setHieroglyphMotion, hieroglyphSpeed, setHieroglyphSpeed, autostart, autostartBusy, onAutostartChange }: SettingsPanelProps) {
  const update = <K extends keyof ThemeSettings>(key: K, value: ThemeSettings[K]) => setTheme({ ...theme, [key]: value });
  const colors: Array<[keyof ThemeSettings, string]> = [['heading', 'Headings'], ['line', 'Window lines'], ['card', 'Cards']];
  return <aside className={`settings-panel ${open ? 'is-open' : ''}`} aria-hidden={!open}>
    <div className="settings-title"><div><span className="eyebrow">CONTROL / APPEARANCE</span><h2>Interface Matrix</h2></div><button className="icon-button" onClick={onClose}>×</button></div>
    <section><h3>Color channels</h3><div className="color-grid">{colors.map(([key, label]) => <label key={key}><span>{label}</span><input type="color" value={String(theme[key])} onChange={(event) => update(key, event.target.value as never)} /></label>)}</div></section>
    <section className="range-stack"><h3>Surface density</h3><label className={decorations ? 'is-disabled' : ''}><span>Background transparency <output>{theme.backgroundTransparency}%</output></span><input type="range" min="0" max="70" value={theme.backgroundTransparency} disabled={decorations} onChange={(event) => update('backgroundTransparency', Number(event.target.value))} /></label><label><span>Surface opacity <output>{theme.cardOpacity}%</output></span><input type="range" min="55" max="100" value={theme.cardOpacity} onChange={(event) => update('cardOpacity', Number(event.target.value))} /></label><label><span>Glow intensity <output>{theme.glow}%</output></span><input type="range" min="0" max="100" value={theme.glow} onChange={(event) => update('glow', Number(event.target.value))} /></label><label><span>Corner radius <output>{theme.radius}px</output></span><input type="range" min="0" max="20" value={theme.radius} onChange={(event) => update('radius', Number(event.target.value))} /></label></section>
    <section className="module-toggles"><h3>Window</h3><label><span>Start with Windows</span><input type="checkbox" checked={autostart} disabled={autostartBusy} onChange={(event) => onAutostartChange(event.target.checked)} /></label><label><span>Windows frame</span><input type="checkbox" checked={decorations} onChange={(event) => setDecorations(event.target.checked)} /></label><label><span>Control Matrix background blur</span><input type="checkbox" checked={settingsBlur} onChange={(event) => setSettingsBlur(event.target.checked)} /></label><label><span>Hieroglyph flow</span><input type="checkbox" checked={hieroglyphMotion} onChange={(event) => setHieroglyphMotion(event.target.checked)} /></label></section>
    <section className="range-stack"><h3>Window chrome</h3><label className={!hieroglyphMotion ? 'is-disabled' : ''}><span>Hieroglyph flow speed <output>{hieroglyphSpeed}%</output></span><input type="range" min="25" max="200" step="5" value={hieroglyphSpeed} disabled={!hieroglyphMotion} onChange={(event) => setHieroglyphSpeed(Number(event.target.value))} /></label></section>
    <div className="settings-actions"><button onClick={() => setTheme(DEFAULT_THEME)}>Reset theme</button></div>
  </aside>;
}
