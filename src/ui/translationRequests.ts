import { matchingTranslation, translationSource } from '../services/translationSource';
import type { ArticleTranslation, JournalArticle, UILanguage } from '../types';
import type { FeedHostContext } from './feedState';

interface PendingTranslation {
  service: FeedHostContext['JournalFlow'];
  title: string;
  abstract: string;
  doi: string;
  target: UILanguage;
  result: Promise<ArticleTranslation>;
  committed: boolean;
}

const requests = new WeakMap<JournalArticle, PendingTranslation>();

/** A card and the batch can share a request. Each consumer checks its own view
 * before committing. An enriched abstract must never receive an older answer. */
export async function ensureTranslation(
  ctx: FeedHostContext,
  article: JournalArticle,
  active: () => boolean = () => true
): Promise<boolean> {
  if (!active()) return false;
  const service = ctx.JournalFlow;
  const { title, doi } = article;
  const abstract = article.abstract || '';
  const target = service.getTranslationTarget(title);
  const cached = matchingTranslation(article, article._tx?.[target]) ||
    matchingTranslation(article, service.getCachedTranslation?.(article, target));
  if (cached?.title && (!abstract || cached.abstract)) {
    (article._tx ??= {})[target] = cached;
    article._translationTarget = target;
    return true;
  }

  let job = requests.get(article);
  if (!job || job.service !== service || job.title !== title || job.abstract !== abstract ||
      job.doi !== doi || job.target !== target) {
    const source = translationSource(article);
    const result = Promise.all([
      cached?.title || service.translateText(title, target),
      abstract ? cached?.abstract || service.translateText(abstract, target) : '',
    ]).then(([title, abstract]) => ({ title, abstract, source }));
    const pending: PendingTranslation = { service, title, abstract, doi, target, result, committed: false };
    requests.set(article, pending);
    const release = () => {
      if (requests.get(article) === pending) requests.delete(article);
    };
    result.then(release, release);
    job = pending;
  }
  const tx = await job.result;
  if (!active() || article.title !== title || (article.abstract || '') !== abstract ||
      article.doi !== doi || service.getTranslationTarget(title) !== target) return false;
  if (!job.committed) {
    job.committed = true;
    (article._tx ??= {})[target] = tx;
    void service.cacheTranslation?.(article, target, tx)?.catch?.(() => {});
  }
  article._translationTarget = target;
  return true;
}
