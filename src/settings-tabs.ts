export function bindSettingsTabs(root: Element, signal: AbortSignal) {
  const tabs = Array.from(root.querySelectorAll?.<HTMLButtonElement>('.flow-tabs > button') ?? []);
  const panels = tabs.map(tab => root.ownerDocument.getElementById(tab.getAttribute('aria-controls')!));
  function activate(index: number, focus = false) {
    tabs.forEach((tab, i) => {
      const selected = i === index;
      tab.tabIndex = selected ? 0 : -1;
      tab.setAttribute('aria-selected', String(selected));
      const panel = panels[i];
      if (!panel) return;
      panel.hidden = !selected;
      if (selected && !panel.hasAttribute('data-visited')) {
        const first = panel.querySelector('details');
        if (first) first.open = true;
        panel.setAttribute('data-visited', 'true');
      }
    });
    if (focus) tabs[index]?.focus();
  }
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => activate(i), { signal });
    tab.addEventListener('keydown', event => {
      const next = new Map([['Home', 0], ['End', tabs.length - 1],
        ['ArrowLeft', (i + tabs.length - 1) % tabs.length], ['ArrowRight', (i + 1) % tabs.length]]);
      const index = next.get(event.key);
      if (index === undefined) return;
      event.preventDefault();
      activate(index, true);
    }, { signal });
  });
  activate(Math.max(0, tabs.findIndex(tab => tab.getAttribute('aria-selected') === 'true')));
}
