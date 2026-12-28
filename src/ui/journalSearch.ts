import type { JournalSubscription } from '../types';
import { type FeedHostContext, type FeedUIState, getString, showNotice, setScope } from './feedState';
import { renderJournalListTree } from './sidebarTree';

export function hideSearchResults(doc: Document): void {
  const results = doc.getElementById('journal-search-results');
  if (!results) return;
  results.hidden = true;
  results.replaceChildren();
}

export function initJournalSearch(
  doc: Document,
  ctx: FeedHostContext,
  state: FeedUIState,
  signal: AbortSignal,
  onFollow: () => void,
  onRetryJournal?: (issn: string) => void
): void {
  const input = doc.getElementById('journal-search-input') as HTMLInputElement | null;
  if (!input) return;

  let active: { query: string; controller: AbortController } | undefined;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  const dismiss = () => {
    if (searchTimer !== undefined) clearTimeout(searchTimer);
    searchTimer = undefined;
    active?.controller.abort();
    active = undefined;
    hideSearchResults(doc);
  };
  signal.addEventListener('abort', dismiss, { once: true });

  const schedule = () => {
    const query = input.value.trim();
    if (active?.query === query) return;
    dismiss();
    if (!query || signal.aborted) return;
    // A reopened search for the same text has a new lifetime. A late
    // provider must never insert a selectable row into that new search.
    const controller = new AbortController();
    active = { query, controller };
    searchTimer = setTimeout(() => {
      searchTimer = undefined;
      void runJournalSearch(doc, ctx, state, query, controller.signal, dismiss, onFollow, onRetryJournal);
    }, 400);
  };
  input.addEventListener('input', schedule, { signal });
  input.addEventListener('focus', schedule, { signal });

  input.addEventListener(
    'keydown',
    (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        dismiss();
        input.blur();
      }
    },
    { signal }
  );

  const addJournalBox = doc.getElementById('add-journal');
  doc.addEventListener(
    'click',
    (event: MouseEvent) => {
      if (addJournalBox && !addJournalBox.contains(event.target as Node)) {
        dismiss();
      }
    },
    { signal }
  );
}

async function runJournalSearch(
  doc: Document,
  ctx: FeedHostContext,
  state: FeedUIState,
  query: string,
  signal: AbortSignal,
  dismiss: () => void,
  onFollow: () => void,
  onRetryJournal?: (issn: string) => void
): Promise<void> {
  if (signal.aborted) return;
  const results = doc.getElementById('journal-search-results');
  const input = doc.getElementById('journal-search-input') as HTMLInputElement | null;
  if (!results) return;

  const S = (id: string) => getString(ctx, id);
  results.hidden = false;
  results.replaceChildren();
  const loadingLi = doc.createElement('li');
  loadingLi.textContent = S('searching');
  results.appendChild(loadingLi);

  let found: JournalSubscription[] = [];
  try {
    if (/^\d{4}-?\d{3}[\dXx]$/.test(query)) {
      const issn = (query.length === 8 ? `${query.slice(0, 4)}-${query.slice(4)}` : query).toUpperCase();
      found = [await ctx.JournalFlow.getJournalByISSN(issn, signal)];
    } else {
      found = await ctx.JournalFlow.searchJournals(query, signal);
    }
  } catch (e) {
    if (signal.aborted) return;
    ctx.Zotero?.debug?.(`[JournalFlow] journal search failed: ${e}`);
  }

  if (signal.aborted) return;
  results.replaceChildren();
  if (!found.length) {
    const empty = doc.createElement('li');
    empty.textContent = S('no-results');
    results.appendChild(empty);
    return;
  }

  for (const journal of found) {
    const item = doc.createElement('li');
    const name = doc.createElement('span');
    name.textContent = journal.title;
    item.appendChild(name);

    const publisher = doc.createElement('span');
    publisher.className = 'publisher';
    publisher.textContent = `${journal.publisher || ''} · ${journal.issn}`;
    item.appendChild(publisher);

    item.addEventListener('click', () => {
      try { state.journals = ctx.JournalFlow.followJournal(journal); }
        catch { showNotice(doc, state, getString(ctx, 'subscription-write-failed')); return; }
      if (input) input.value = '';
      dismiss();
      setScope(state, { type: 'issn', id: journal.issn });
      renderJournalListTree(doc, ctx, state, onFollow, onRetryJournal);
      onFollow();
    }, { signal });
    results.appendChild(item);
  }
}
