export interface ShortcutActions {
  respawn(): void;
  undo(): void;
  toggleUi(): void;
  fullscreen(): void;
  collapseAll(): void;
}

/** Shown in the legend (bottom-left) — keep in sync with the handler below. */
const LEGEND: [string, string][] = [
  ['R', 'Respawn particles'],
  ['Ctrl+Z', 'Undo (last 3 edits)'],
  ['H', 'Hide / show the UI'],
  ['F', 'Fullscreen'],
  ['C', 'Collapse open panel groups'],
  ['Shift+drag', 'Fine slider adjustment'],
  ['Shift+A', 'Add node'],
];

/** App-wide keyboard shortcuts and their legend. */
export function installShortcuts(actions: ShortcutActions): void {
  const legend = document.createElement('details');
  legend.id = 'shortcuts';
  const LEGEND_KEY = 'swarmcraft.shortcuts.open';
  legend.open = localStorage.getItem(LEGEND_KEY) === '1';
  legend.addEventListener('toggle', () => localStorage.setItem(LEGEND_KEY, legend.open ? '1' : '0'));
  const summary = document.createElement('summary');
  summary.textContent = 'Shortcuts';
  legend.append(summary);
  const list = document.createElement('dl');
  for (const [key, what] of LEGEND) {
    const dt = document.createElement('dt');
    dt.textContent = key;
    const dd = document.createElement('dd');
    dd.textContent = what;
    list.append(dt, dd);
  }
  legend.append(list);
  document.body.append(legend);

  window.addEventListener('keydown', (e) => {
    if (e.repeat || e.defaultPrevented) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    const key = e.key.toLowerCase();
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey && !e.shiftKey && key === 'z') {
      e.preventDefault();
      actions.undo();
      return;
    }
    if (mod || e.altKey || e.shiftKey) return;
    const run: Record<string, () => void> = {
      r: actions.respawn,
      h: actions.toggleUi,
      f: actions.fullscreen,
      c: actions.collapseAll,
    };
    if (run[key]) {
      e.preventDefault();
      run[key]();
    }
  });
}
