import type { ArticleTranslation, UILanguage } from '../types';

declare const Zotero: any;
declare const IOUtils: any;
declare const PathUtils: any;

const STATE_FILE_NAME = 'journalflow-state.json';
const MAX_TRANSLATIONS = 400;


interface PersistedReadingState {
  schema: string;
  readDois: string[];
  starredDois: string[];
  translations: Record<string, Partial<Record<UILanguage, ArticleTranslation>>>;
}

export function articleStateKey(doi?: string, title?: string): string {
  const normDoi = String(doi || '')
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .toLowerCase();
  if (normDoi) return `doi:${normDoi}`;
  const normTitle = String(title || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 120);
  return normTitle ? `title:${normTitle}` : '';
}

export type JournalMarks = Pick<PersistedReadingState, 'readDois' | 'starredDois'>;

export function validKeys(values: unknown): values is string[] {
  return Array.isArray(values) && values.every(key => typeof key === 'string' && key.length > 0) &&
    new Set(values).size === values.length;
}

class UnknownSchema extends Error {}

function parse(raw: string | null): PersistedReadingState {
  if (raw === null) return { schema: 'state-v1', readDois: [], starredDois: [], translations: {} };
  const data = JSON.parse(raw);
  if (typeof data?.schema === 'string' && data.schema !== 'state-v1') throw new UnknownSchema();
  if (data?.schema !== 'state-v1' || !validKeys(data.readDois) || !validKeys(data.starredDois) ||
      !data.translations || typeof data.translations !== 'object' || Array.isArray(data.translations) ||
      Object.keys(data).some(k => !['schema','readDois','starredDois','translations'].includes(k))) {
    throw new Error('Unsupported JournalFlow reading state');
  }
  for (const bucket of Object.values(data.translations)) {
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket) ||
        Object.entries(bucket).some(([key, tx]) => !['zh', 'en'].includes(key) ||
          typeof tx?.title !== 'string' || typeof tx?.abstract !== 'string')) {
      throw new Error('Invalid JournalFlow translation cache');
    }
  }
  return data;
}

export class ReadingStateStore {
  private loaded?: Promise<void>;
  private raw: string | null = null;
  private readSet = new Set<string>();
  private starredSet = new Set<string>();
  private translations = new Map<string, Partial<Record<UILanguage, ArticleTranslation>>>();
  private queue: Promise<void> = Promise.resolve();

  private filePath() {
    const dir = Zotero?.DataDirectory?.dir;
    if (!dir || typeof IOUtils === 'undefined' || !IOUtils?.readUTF8) throw new Error('Storage unavailable');
    return typeof PathUtils !== 'undefined' && PathUtils?.join
      ? PathUtils.join(dir, STATE_FILE_NAME) as string : `${dir}/${STATE_FILE_NAME}`;
  }

  private async read(): Promise<string | null> {
    try {
      return await IOUtils.readUTF8(this.filePath());
    } catch (error: any) {
      if (error?.name === 'NotFoundError' || error?.code === 'ENOENT' || error?.message === 'ENOENT') return null;
      throw error;
    }
  }

  private adopt(raw: string | null, data: PersistedReadingState): void {
    this.raw = raw;
    this.readSet = new Set(data.readDois);
    this.starredSet = new Set(data.starredDois);
    this.translations = new Map(Object.entries(data.translations).slice(-MAX_TRANSLATIONS));
  }

  ensureLoaded(): Promise<void> {
    if (!this.loaded) {
      this.loaded = this.read().then(raw => this.adopt(raw, parse(raw))).catch(error => {
        this.loaded = undefined;
        throw error;
      });
    }
    return this.loaded;
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run);
    this.queue = next.then(() => {}, () => {});
    return next;
  }

  private async commit(data: PersistedReadingState, previous: string | null) {
    const file = this.filePath();
    const raw = JSON.stringify(data);
    if (await this.read() !== previous) throw new Error('Reading state changed on disk');
    if (raw !== previous) {
      await IOUtils.writeUTF8(file, raw, { tmpPath: file + '.tmp', flush: true,
        ...(previous === null ? { mode: 'create' } : {}) });
    }
    this.adopt(raw, data);
    this.loaded = Promise.resolve();
  }

  private data(): PersistedReadingState {
    return { schema: 'state-v1', readDois: [...this.readSet], starredDois: [...this.starredSet],
      translations: Object.fromEntries(this.translations) };
  }

  snapshot(): Promise<JournalMarks> {
    return this.enqueue(async () => {
      await this.ensureLoaded();
      if (await this.read() !== this.raw) throw new Error('Reading state changed on disk');
      return { readDois: [...this.readSet], starredDois: [...this.starredSet] };
    });
  }

  // Only an explicitly confirmed restore may replace a damaged file. Preserve the exact bytes first.
  recover(incoming: JournalMarks, protect: (marks: JournalMarks) => Promise<void>): Promise<void> {
    return this.enqueue(async () => {
      await this.loaded?.catch(() => {});
      const raw = await this.read();
      let data: PersistedReadingState;
      try {
        data = parse(raw);
      } catch (error) {
        if (error instanceof UnknownSchema || raw === null || typeof IOUtils.copy !== 'function') throw error;
        const file = this.filePath();
        await IOUtils.copy(file, file + '.damaged-' + Date.now(), { noOverwrite: true });
        data = parse(null);
      }
      await protect({ readDois: data.readDois, starredDois: data.starredDois });
      data.readDois = [...new Set([...data.readDois, ...incoming.readDois])];
      data.starredDois = [...new Set([...data.starredDois, ...incoming.starredDois])];
      await this.commit(data, raw);
    });
  }

  isRead(key: string): boolean { return this.readSet.has(key); }
  isStarred(key: string): boolean { return this.starredSet.has(key); }

  setRead(key: string, value: boolean): Promise<void> {
    return this.setReadMany([key], value);
  }

  setReadMany(keys: string[], value: boolean): Promise<void> {
    const valid = keys.filter(Boolean);
    return this.enqueue(async () => {
      await this.ensureLoaded();
      if (!valid.some(k => this.isRead(k) !== value)) return;
      const next = new Set(this.readSet);
      for (const k of valid) value ? next.add(k) : next.delete(k);
      await this.commit({ ...this.data(), readDois: [...next] }, this.raw);
    });
  }

  toggleStarred(key: string): Promise<boolean> {
    return this.enqueue(async () => {
      if (!key) throw new Error('Missing article identity');
      await this.ensureLoaded();
      const next = new Set(this.starredSet);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      await this.commit({ ...this.data(), starredDois: [...next] }, this.raw);
      return next.has(key);
    });
  }

  getTranslations(key: string): Partial<Record<UILanguage, ArticleTranslation>> | undefined {
    const entry = this.translations.get(key);
    return entry ? { ...entry } : undefined;
  }

  getTranslation(key: string, lang: UILanguage): ArticleTranslation | undefined {
    return this.translations.get(key)?.[lang];
  }

  setTranslation(key: string, lang: UILanguage, tx: ArticleTranslation): Promise<void> {
    return this.enqueue(async () => {
      if (!key) return;
      await this.ensureLoaded();
      const next = new Map(this.translations);
      next.set(key, { ...next.get(key), [lang]: tx });
      const translations = Object.fromEntries([...next].slice(-MAX_TRANSLATIONS));
      await this.commit({ ...this.data(), translations }, this.raw);
    });
  }

  async flush(): Promise<void> { await this.queue; }
}
