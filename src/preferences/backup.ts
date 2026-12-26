import type { JournalBackup } from '../backup/service';
import { PREFIX } from './model';
import { updateFollowedSummary } from './dependencies';

const message = (key: string) => 'journalflow-archive-' + key;

export function bindBackup(doc: Document, win: any, signal: AbortSignal, zot: any) {
  const backup: JournalBackup | undefined = zot?.JournalFlow?.backup;
  const find = <T extends HTMLElement = HTMLButtonElement>(k: string) =>
    doc.getElementById('jf-arc-' + k) as T;
  if (!backup || !find('archive')) return;
  const history = find<HTMLSelectElement>('history');
  const automatic = find<HTMLInputElement>('auto');
  const hours = find<HTMLInputElement>('hours');
  const keep = find<HTMLInputElement>('keep');
  const status = find('archive-status');
  let proof = '';
  let busy = false;
  let root = backup.root;
  let serial = 0;

  function announce(key: string, counts?: Record<string, number>) {
    if (signal.aborted) return;
    if (counts) status.setAttribute('data-l10n-args', JSON.stringify(counts));
    else status.removeAttribute('data-l10n-args');
    status.setAttribute('data-l10n-id', message(key));
    status.toggleAttribute('data-error', key === 'failed' || key === 'range');
  }

  function updateDependencies() {
    for (const k of ['choose','default','reveal','refresh','backup']) find(k).disabled = busy;
    automatic.disabled = busy;
    hours.disabled = keep.disabled = busy || !automatic.checked;
    history.disabled = busy || !history.value;
    find('verify').disabled = history.disabled;
    find('apply').disabled = busy || !proof || history.value !== proof || root !== backup!.root;
  }

  function sync() {
    if (signal.aborted) return;
    automatic.checked = backup!.enabled;
    hours.value = String(backup!.hours);
    keep.value = String(backup!.keep);
    find('destination').textContent = backup!.folder;
    updateDependencies();
  }

  async function refresh(selected = '', result = '') {
    const generation = ++serial;
    proof = '';
    root = backup!.root;
    history.replaceChildren();
    sync();
    const list = await backup!.list();
    if (signal.aborted || generation !== serial || root !== backup!.root) return;
    if (!list.length) {
      const empty = doc.createElementNS('http://www.w3.org/1999/xhtml', 'option');
      empty.setAttribute('value', '');
      empty.setAttribute('data-l10n-id', message('empty'));
      history.appendChild(empty);
    }
    for (const id of list) {
      const option = doc.createElementNS('http://www.w3.org/1999/xhtml','option') as HTMLOptionElement;
      option.value = id;
      const stamp = id.slice(0, 16).replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z');
      option.textContent = new Date(stamp).toLocaleString() + ' · ' + id.slice(-6);
      history.appendChild(option);
    }
    if (selected && list.includes(selected)) history.value = selected;
    const last = backup!.last;
    announce(result || (last === 'failed' ? 'failed' : !list.length ? 'empty' :
      last === 'checked' || last === 'saved' ? last : 'ready'));
    updateDependencies();
  }

  function action(id: string, callback: () => Promise<void>) {
    find(id).addEventListener('click', async () => {
      if (busy || signal.aborted) return;
      busy = true;
      updateDependencies();
      try { await callback(); }
      catch { proof = ''; announce('failed'); }
      finally {
        busy = false;
        if (!signal.aborted) sync();
      }
    }, { signal });
  }

  for (const item of [automatic,hours,keep]) {
    item.addEventListener('change', () => {
      try {
        if (!hours.value || !keep.value || !hours.validity.valid || !keep.validity.valid) {
          announce('range');
          return;
        }
        backup.policy(automatic.checked, Number(hours.value), Number(keep.value));
      } catch { announce('failed'); }
      finally { sync(); }
    }, { signal });
  }
  history.addEventListener('change', () => {
    serial++;
    proof = '';
    announce('ready');
    updateDependencies();
  }, { signal });
  action('choose', async () => {
    const picker = win.Cc['@mozilla.org/filepicker;1'].createInstance(win.Ci.nsIFilePicker);
    picker.init(win.browsingContext || win, find('choose').textContent, picker.modeGetFolder);
    const code = await new Promise<number>(resolve => picker.open(resolve));
    if (signal.aborted || code !== picker.returnOK || !picker.file?.path) return;
    await backup.change(picker.file.path);
    await refresh();
  });
  action('default', async () => { await backup.change(''); await refresh(); });
  action('reveal', () => backup.reveal());
  action('refresh', () => refresh());
  action('backup', async () => {
    announce('working');
    const id = await backup.save();
    await refresh(id, 'saved');
  });
  action('verify', async () => {
    const id = history.value;
    const generation = serial;
    proof = '';
    announce('working');
    const counts = await backup.verify(id);
    if (generation === serial && id === history.value && root === backup.root) {
      proof = id;
      announce('verified', counts);
    }
  });
  action('apply', async () => {
    const id = history.value;
    const label = await (doc as any).l10n?.formatValue(message('confirm'));
    if (!label || label === message('confirm') || signal.aborted || !proof || proof !== id || !win.confirm(label)) return;
    if (signal.aborted || proof !== history.value || root !== backup.root) return;
    proof = '';
    announce('working');
    await backup.restore(id);
    if (signal.aborted) return;
    updateFollowedSummary(doc, zot);
    await refresh('', 'restored');
  });
  const token = zot.Prefs.registerObserver?.(PREFIX + 'backup.', () => {
    if (signal.aborted || busy) return;
    sync();
    if (root !== backup.root) void refresh().catch(() => announce('failed'));
    else if (backup.last === 'failed') announce('failed');
  }, true);
  if (token !== undefined) signal.addEventListener('abort', () => zot.Prefs.unregisterObserver?.(token), { once: true });
  void refresh().catch(() => announce('failed'));
}
