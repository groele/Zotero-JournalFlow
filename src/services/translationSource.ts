import type { ArticleTranslation, JournalArticle } from '../types';

type Source = Pick<JournalArticle, 'title' | 'abstract'>;
type Keys = NonNullable<ArticleTranslation['source']>;

// Local cache key only. Keep the original abstract out of the reading-state
// file. Remember the keys while a card is alive to avoid rescanning on search.
const memo = new WeakMap<Source, { title: string; abstract: string; keys: Keys }>();

function textKey(text: string): string {
  let left = 2166136261;
  let right = 5381;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    left = Math.imul(left ^ code, 16777619);
    right = Math.imul(right, 33) ^ code;
  }
  return [text.length, left >>> 0, right >>> 0].join('-');
}

export function translationSource(article: Source): Keys {
  const title = article.title || '';
  const abstract = article.abstract || '';
  const last = memo.get(article);
  if (last && last.title === title && last.abstract === abstract) return last.keys;
  const keys = { title: textKey(title), abstract: textKey(abstract) };
  memo.set(article, { title, abstract, keys });
  return keys;
}

/** Records from older installations remain on disk. Since they carry no
 * source keys, a new translation requires an explicit user action. */
export function matchingTranslation(
  article: Source,
  tx?: ArticleTranslation
): ArticleTranslation | undefined {
  if (!tx?.source) return undefined;
  const keys = translationSource(article);
  const title = keys.title === tx.source.title;
  const abstract = keys.abstract === tx.source.abstract;
  if (title && abstract) return tx;
  if (!title && !abstract) return undefined;
  return { title: title ? tx.title : '', abstract: abstract ? tx.abstract : '', source: tx.source };
}
