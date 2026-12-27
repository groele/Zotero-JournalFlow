import { matchingTranslation } from '../services/translationSource';
import { ensureTranslation } from './translationRequests';
export { ensureTranslation } from './translationRequests';
import { articleMatchesFilterMode } from '../services/filtering';
import type { JournalArticle } from '../types';
import { type FeedHostContext, type FeedUIState, getString, showNotice } from './feedState';

export function articleMatchesSearch(article: JournalArticle, query: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  const zh = matchingTranslation(article, article._tx?.zh);
  const en = matchingTranslation(article, article._tx?.en);
  const haystack = [
    article.title,
    article.abstract,
    zh?.title,
    zh?.abstract,
    en?.title,
    en?.abstract,
  ]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
  return haystack.includes(q);
}

export function setHighlightedText(
  doc: Document,
  el: Element,
  text: string,
  query: string
): void {
  el.replaceChildren();
  if (!query) {
    el.textContent = text || '';
    return;
  }
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(${escaped})`, 'ig');
  for (const part of String(text || '').split(re)) {
    if (!part) continue;
    if (part.toLowerCase() === query.toLowerCase()) {
      const mark = doc.createElement('mark');
      mark.className = 'article-match';
      mark.textContent = part;
      el.appendChild(mark);
    } else {
      el.appendChild(doc.createTextNode(part));
    }
  }
}

function getScopedTranslateTargets(state: FeedUIState): JournalArticle[] {
  return state.articles.filter(
    (a) =>
      Boolean(a?.title) &&
      articleMatchesFilterMode(a, state.filterMode) &&
      articleMatchesSearch(a, state.articleQuery)
  );
}

export function updateBulkTranslateButton(
  doc: Document,
  ctx: FeedHostContext,
  state: FeedUIState
): void {
  const btn = doc.getElementById('translate-all-btn') as HTMLButtonElement | null;
  if (!btn) return;
  const articles = getScopedTranslateTargets(state);
  btn.disabled = state.bulkTranslationRunning || !articles.length;
  if (state.bulkTranslationRunning) return;
  const allShown = articles.length > 0 && articles.every((a) => a._showTranslated);
  btn.textContent = getString(ctx, allShown ? 'original-all' : 'translate-all');
}

function syncBilingualOriginalPanel(
  doc: Document,
  ctx: FeedHostContext,
  article: JournalArticle,
  titleEl: Element,
  translated?: { title: string; abstract: string }
): void {
  const body = titleEl.closest('.card-body');
  if (!body) return;
  let panel = body.querySelector('.card-bilingual-orig') as HTMLDivElement | null;
  if (!article._showTranslated || !translated) {
    panel?.remove();
    return;
  }
  if (!panel) {
    panel = doc.createElement('div');
    panel.className = 'card-bilingual-orig';
    const anchor = body.querySelector('.figures, .card-actions');
    if (anchor) body.insertBefore(panel, anchor);
    else body.appendChild(panel);
  }
  panel.replaceChildren();
  const tag = doc.createElement('span');
  tag.className = 'bilingual-orig-tag';
  const tagText = getString(ctx, 'bilingual-orig');
  tag.textContent = tagText !== 'bilingual-orig' ? tagText : 'Original';

  const origTitle = doc.createElement('div');
  origTitle.className = 'bilingual-orig-title';
  origTitle.textContent = article.title;
  panel.append(tag, origTitle);

  if (article.abstract) {
    const origAbs = doc.createElement('p');
    origAbs.className = 'bilingual-orig-abstract';
    origAbs.textContent = article.abstract;
    panel.appendChild(origAbs);
  }
}

export function updateArticleText(
  doc: Document,
  ctx: FeedHostContext,
  state: FeedUIState,
  article: JournalArticle,
  titleEl: Element,
  absEl: Element | null,
  btn: HTMLButtonElement
): void {
  const target = article._translationTarget;
  const match = article._showTranslated && target ? matchingTranslation(article, article._tx?.[target]) : undefined;
  const translated = match?.title && (!article.abstract || match.abstract) ? match : undefined;
  if (article._showTranslated && !translated) article._showTranslated = false;
  setHighlightedText(doc, titleEl, translated ? translated.title : article.title, state.articleQuery);
  if (absEl) {
    setHighlightedText(
      doc,
      absEl,
      translated?.abstract || article.abstract,
      state.articleQuery
    );
  }
  syncBilingualOriginalPanel(doc, ctx, article, titleEl, translated);
  if (article._showTranslated) {
    btn.textContent = getString(ctx, 'original');
  } else {
    const nextTarget = ctx.JournalFlow.getTranslationTarget(article.title);
    btn.textContent = getString(ctx, nextTarget === 'zh' ? 'translate-to-zh' : 'translate-to-en');
  }
  btn.disabled = state.bulkTranslationRunning;
}

export async function toggleTranslate(
  doc: Document,
  ctx: FeedHostContext,
  state: FeedUIState,
  article: JournalArticle,
  titleEl: Element,
  absEl: Element | null,
  btn: HTMLButtonElement
): Promise<void> {
  if (article._showTranslated) {
    article._showTranslated = false;
    updateArticleText(doc, ctx, state, article, titleEl, absEl, btn);
    updateBulkTranslateButton(doc, ctx, state);
    return;
  }
  const generation = state.loadGeneration;
  const active = () => state.loadGeneration === generation;
  btn.disabled = true;
  btn.textContent = getString(ctx, 'translating');
  try {
    const translated = await ensureTranslation(ctx, article, active);
    if (!active()) return;
    if (translated) article._showTranslated = true;
  } catch (e) {
    if (!active()) return;
    ctx.Zotero?.debug?.(`[JournalFlow] translate failed: ${e}`);
    showNotice(doc, state, getString(ctx, 'translate-failed'), 'warn');
  }
  updateArticleText(doc, ctx, state, article, titleEl, absEl, btn);
  updateBulkTranslateButton(doc, ctx, state);
}

export async function toggleTranslateAll(
  doc: Document,
  ctx: FeedHostContext,
  state: FeedUIState,
  rerender: () => void
): Promise<void> {
  const articles = getScopedTranslateTargets(state);
  if (!articles.length || state.bulkTranslationRunning) return;

  if (articles.every((a) => a._showTranslated)) {
    for (const a of articles) a._showTranslated = false;
    rerender();
    return;
  }

  const startGen = state.loadGeneration;
  const btn = doc.getElementById('translate-all-btn') as HTMLButtonElement | null;
  let done = 0;
  let failed = 0;
  let next = 0;
  const total = articles.length;
  const concurrency = Math.min(3, total);
  state.bulkTranslationRunning = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = getString(ctx, 'translating-all')
      .replace('{done}', '0')
      .replace('{total}', String(total));
  }
  rerender();

  const worker = async () => {
    while (next < total && state.loadGeneration === startGen) {
      const article = articles[next++];
      try {
        const translated = await ensureTranslation(ctx, article, () => state.loadGeneration === startGen);
        if (state.loadGeneration !== startGen) break;
        if (translated) article._showTranslated = true;
      } catch (e) {
        if (state.loadGeneration !== startGen) break;
        failed++;
        ctx.Zotero?.debug?.(`[JournalFlow] bulk translate failed: ${e}`);
      }
      done++;
      if (state.loadGeneration !== startGen) break;
      if (btn) {
        btn.textContent = getString(ctx, 'translating-all')
          .replace('{done}', String(done))
          .replace('{total}', String(total));
      }
      if (done === total || done % concurrency === 0) {
        rerender();
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    if (state.loadGeneration === startGen) {
      state.bulkTranslationRunning = false;
      rerender();
      if (failed) {
        showNotice(
          doc,
          state,
          getString(ctx, 'translate-all-failed').replace('{count}', String(failed)),
          'warn'
        );
      }
    }
  }
}
