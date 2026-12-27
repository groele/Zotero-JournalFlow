import { articleStateKey } from '../services/readingState';
import type { JournalArticle } from '../types';
import { ensureTranslation, toggleTranslate, updateArticleText } from './cardTranslation';
import { copyPlainText, formatArticleBibTeX } from './citation';
import { type FeedHostContext, type FeedUIState, getString, populateCollectionSelector, showNotice } from './feedState';
import { updateFeedToolbar } from './feedToolbar';
import type { CardElement } from './figureStrip';
import { advanceFocusBeforeRemoval } from './keyboardNav';

export interface CardActionRefs {
  card: CardElement;
  body: HTMLDivElement;
  titleEl: HTMLHeadingElement;
  metaEl: HTMLDivElement;
  abstractWrap: HTMLDivElement;
  abstractEl: HTMLParagraphElement | null;
  rerender: () => void;
}

export function articleSelectionKey(article: JournalArticle): string {
  return articleStateKey(article.doi) || article.url || JSON.stringify([article.title, article.issn, article.date]);
}

export function updateBatchBar(doc: Document, ctx: FeedHostContext, state: FeedUIState): void {
  const bar = doc.getElementById('batch-import-bar');
  const btn = doc.getElementById('batch-import-btn') as HTMLButtonElement | null;
  const selectAllBtn = doc.getElementById('select-all-btn') as HTMLButtonElement | null;
  if (!bar || !btn) return;
  const count = state.selectedKeys.size;
  bar.hidden = !state.articles.length;
  bar.classList.toggle('has-selection', count > 0);
  btn.disabled = Boolean(state.batchImportRunning) || count === 0;
  btn.textContent = getString(ctx, 'batch-add').replace('{count}', String(count));
  if (selectAllBtn) {
    selectAllBtn.textContent = getString(ctx, count > 0 ? 'clear-selection' : 'select-all-visible');
  }
}

export async function runBatchImport(
  doc: Document,
  ctx: FeedHostContext,
  state: FeedUIState,
  rerender: () => void,
  signal?: AbortSignal
): Promise<void> {
  if (state.batchImportRunning || signal?.aborted) return;
  const collectionID = state.targetCollectionID;
  const targets = new Map<string, JournalArticle>();
  for (const article of state.articles) {
    const key = articleSelectionKey(article);
    if (article._libraryItemID) state.selectedKeys.delete(key);
    else if (state.selectedKeys.has(key)) targets.set(key, article);
  }
  if (!targets.size) { updateBatchBar(doc, ctx, state); return; }
  state.batchImportRunning = true;
  updateBatchBar(doc, ctx, state);
  let done = 0;
  try {
    for (const [key, article] of targets) {
      if (signal?.aborted) break;
      try {
        await importSingleArticle(ctx, state, article, collectionID);
        done++;
        state.selectedKeys.delete(key);
      } catch (e) {
        ctx.Zotero?.debug?.(`[JournalFlow] batch import failed: ${e}`);
      }
    }
  } finally {
    state.batchImportRunning = false;
  }
  if (signal?.aborted) return;
  for (const a of state.articles) {
    const id = targets.get(articleSelectionKey(a))?._libraryItemID;
    if (id) a._libraryItemID = id;
  }
  rerender();
  populateCollectionSelector(doc, ctx, state, true);
  updateBatchBar(doc, ctx, state);
  showNotice(
    doc,
    state,
    getString(ctx, 'batch-done').replace('{done}', String(done)).replace('{total}', String(targets.size)),
    done === targets.size ? 'warn' : 'error'
  );
}

export async function importSingleArticle(
  ctx: FeedHostContext,
  state: FeedUIState,
  article: JournalArticle,
  collectionID = state.targetCollectionID
): Promise<void> {
  if (article._libraryItemID) return;
  if (typeof ctx.JournalFlow.importArticleToZotero === 'function') {
    const res = await ctx.JournalFlow.importArticleToZotero(article, { collectionID });
    if (!res?.itemID || res.itemID < 1) throw new Error('Import returned no saved item');
    article._libraryItemID = res.itemID;
  } else {
    await ctx.JournalFlow.addToZoteroByDOI(article.doi);
    article._libraryItemID = -1;
  }
}

export function renderAbstractBlock(
  doc: Document,
  ctx: FeedHostContext,
  state: FeedUIState,
  article: JournalArticle,
  abstractWrap: HTMLDivElement,
  titleEl: HTMLHeadingElement,
  translateBtn: HTMLButtonElement
): HTMLParagraphElement | null {
  abstractWrap.replaceChildren();
  if (!article.abstract) {
    updateArticleText(doc, ctx, state, article, titleEl, null, translateBtn);
    return null;
  }
  const selKey = articleSelectionKey(article);
  const isExpanded = state.expandedAbstractKeys.has(selKey);
  const abstractEl = doc.createElement('p');
  abstractEl.className = isExpanded ? 'card-abstract' : 'card-abstract clamped';
  abstractWrap.appendChild(abstractEl);

  const S = (id: string) => getString(ctx, id);
  const toggle = doc.createElement('button');
  toggle.type = 'button';
  toggle.className = 'abstract-toggle';
  toggle.textContent = S(isExpanded ? 'show-less' : 'show-more');
  toggle.addEventListener('click', () => {
    const clamped = abstractEl.classList.toggle('clamped');
    if (clamped) state.expandedAbstractKeys.delete(selKey);
    else state.expandedAbstractKeys.add(selKey);
    toggle.textContent = S(clamped ? 'show-more' : 'show-less');
  });
  abstractWrap.appendChild(toggle);

  if (article.abstractSource) {
    const src = doc.createElement('span');
    src.className = 'badge-src';
    src.textContent = S('abstract-from').replace('{source}', article.abstractSource);
    abstractWrap.appendChild(src);
  }

  updateArticleText(doc, ctx, state, article, titleEl, abstractEl, translateBtn);
  return abstractEl;
}

export function buildCardActions(
  doc: Document,
  ctx: FeedHostContext,
  state: FeedUIState,
  article: JournalArticle,
  refs: CardActionRefs
): { translateBtn: HTMLButtonElement; retryBtn: HTMLButtonElement | null } {
  const S = (id: string) => getString(ctx, id);
  const actions = doc.createElement('div');
  actions.className = 'card-actions';

  const markRead = async (value: boolean) => {
    if (readBtn.disabled) return;
    readBtn.disabled = true;
    try {
      await ctx.JournalFlow.setArticleRead(article, value);
      article._read = value;
      refs.card.classList.toggle('is-read', value);
      readBtn.textContent = S(value ? 'read' : 'mark-read');
      updateFeedToolbar(doc, ctx, state);
      if (state.filterMode === 'unread' && value) {
        advanceFocusBeforeRemoval(doc, state, articleSelectionKey(article));
        refs.rerender();
      }
    } catch {
      showNotice(doc, state, S('state-write-failed'), 'error');
    } finally {
      readBtn.disabled = false;
    }
  };
  refs.titleEl.addEventListener('click', () => {
    void markRead(true);
    ctx.JournalFlow.openURL(article.url);
  });

  const addBtn = doc.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'primary';
  const syncAddLabel = () => {
    if (article._libraryItemID && article._libraryItemID > 0) {
      addBtn.textContent = S('in-zotero');
      addBtn.title = S('locate');
      addBtn.classList.add('in-library');
    } else if (article._libraryItemID === -1) {
      addBtn.textContent = S('added');
      addBtn.disabled = true;
    } else {
      addBtn.textContent = S('add');
    }
  };
  syncAddLabel();

  addBtn.addEventListener('click', async () => {
    if (article._libraryItemID && article._libraryItemID > 0) {
      ctx.JournalFlow.selectLibraryItem?.(article._libraryItemID);
      return;
    }
    addBtn.disabled = true;
    try {
      await importSingleArticle(ctx, state, article);
      state.selectedKeys.delete(articleSelectionKey(article));
      const check = refs.card.querySelector<HTMLInputElement>('.card-select');
      if (check) { check.disabled = true; check.checked = false; }
      refs.card.classList.remove('is-selected');
      updateBatchBar(doc, ctx, state);
      populateCollectionSelector(doc, ctx, state, true);
      addBtn.disabled = false;
      syncAddLabel();
      if (!article._libraryItemID || article._libraryItemID < 0) {
        addBtn.textContent = S('added');
        addBtn.disabled = true;
      }
    } catch (e) {
      ctx.Zotero?.debug?.(`[JournalFlow] add failed: ${e}`);
      addBtn.disabled = false;
      showNotice(doc, state, S('add-failed'), 'error');
    }
  });
  actions.appendChild(addBtn);

  const openBtn = doc.createElement('button');
  openBtn.type = 'button';
  openBtn.textContent = S('open-page');
  openBtn.addEventListener('click', () => {
    markRead(true);
    ctx.JournalFlow.openURL(article.url);
  });
  actions.appendChild(openBtn);

  const translateBtn = doc.createElement('button');
  translateBtn.type = 'button';
  translateBtn.dataset.action = 'translate';
  updateArticleText(doc, ctx, state, article, refs.titleEl, refs.abstractEl, translateBtn);
  translateBtn.addEventListener('click', () => {
    void toggleTranslate(doc, ctx, state, article, refs.titleEl, refs.abstractEl, translateBtn);
  });
  actions.appendChild(translateBtn);

  let retryBtn: HTMLButtonElement | null = null;
  if (!article.abstract && (article.doi || article.url) && typeof ctx.JournalFlow.enrichSingleArticle === 'function') {
    retryBtn = doc.createElement('button');
    retryBtn.type = 'button';
    retryBtn.textContent = S('retry-abstract');
    retryBtn.addEventListener('click', async () => {
      const generation = state.loadGeneration;
      const active = () => state.loadGeneration === generation;
      retryBtn!.disabled = true;
      retryBtn!.textContent = S('fetching-abstract');
      try {
        const ok = await ctx.JournalFlow.enrichSingleArticle(article);
        if (!active()) return;
        if (ok && article.abstract) {
          const wasTranslated = article._showTranslated;
          refs.abstractEl = renderAbstractBlock(doc, ctx, state, article, refs.abstractWrap, refs.titleEl, translateBtn);
          if (wasTranslated) {
            try {
              const translated = await ensureTranslation(ctx, article, active);
              if (!active()) return;
              article._showTranslated = translated;
            } catch {
              if (!active()) return;
              article._showTranslated = false;
              showNotice(doc, state, S('translate-failed'), 'warn');
            }
            updateArticleText(doc, ctx, state, article, refs.titleEl, refs.abstractEl, translateBtn);
          }
          retryBtn!.remove();
          return;
        }
        showNotice(doc, state, S('retry-abstract-none'), 'warn');
      } finally {
        if (active() && retryBtn?.isConnected) {
          retryBtn.disabled = false;
          retryBtn.textContent = S('retry-abstract');
        }
      }
    });
    actions.appendChild(retryBtn);
  }

  const bibBtn = doc.createElement('button');
  bibBtn.type = 'button';
  bibBtn.textContent = S('copy-bibtex');
  bibBtn.addEventListener('click', async () => {
    const copied = await copyPlainText(formatArticleBibTeX(article), doc);
    if (copied) {
      bibBtn.textContent = S('copied-bibtex');
      (doc.defaultView || globalThis).setTimeout(() => {
        bibBtn.textContent = S('copy-bibtex');
      }, 1500);
    }
  });
  actions.appendChild(bibBtn);

  const starBtn = doc.createElement('button');
  starBtn.type = 'button';
  starBtn.className = article._starred ? 'star-btn starred' : 'star-btn';
  starBtn.textContent = S(article._starred ? 'starred' : 'star');
  starBtn.addEventListener('click', async () => {
    starBtn.disabled = true;
    try {
      const next = await ctx.JournalFlow.toggleArticleStarred(article);
      article._starred = next;
      starBtn.classList.toggle('starred', next);
      starBtn.textContent = S(next ? 'starred' : 'star');
      updateFeedToolbar(doc, ctx, state);
      if (state.filterMode === 'starred' && !next) {
        advanceFocusBeforeRemoval(doc, state, articleSelectionKey(article));
        refs.rerender();
      }
    } catch {
      showNotice(doc, state, S('state-write-failed'), 'error');
    } finally {
      starBtn.disabled = false;
    }
  });
  actions.appendChild(starBtn);

  const readBtn = doc.createElement('button');
  readBtn.type = 'button';
  readBtn.dataset.action = 'read';
  readBtn.textContent = S(article._read ? 'read' : 'mark-read');
  readBtn.addEventListener('click', () => void markRead(!article._read));
  actions.appendChild(readBtn);

  refs.body.appendChild(actions);
  return { translateBtn, retryBtn };
}
