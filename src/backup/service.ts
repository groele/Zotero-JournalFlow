import { ADDON_ID, ADDON_VERSION } from '../config';
import { ensure } from './location';
import { createBackup } from './snapshots';
import { validKeys } from '../services/readingState';
import type { ReadingStateStore, JournalMarks } from '../services/readingState';
import type { JournalSubscription } from '../types';

declare const Zotero: any;
declare const IOUtils: any;
declare const PathUtils: any;

type Owner = {
  getPref(key: string): unknown;
  setPref(key: string, value: unknown): void;
};
interface Payload extends JournalMarks { schema: 1; subscriptions: JournalSubscription[] }
const validISSN = (s: unknown) => typeof s === 'string' && /^\d{4}-?\d{3}[\dX]$/i.test(s);
export function subscriptions(raw: unknown): JournalSubscription[] {
  const entries = typeof raw === 'string' ? JSON.parse(raw) : raw;
  ensure(Array.isArray(entries));
  for (const j of entries) {
    ensure(j && typeof j === 'object' && validISSN(j.issn) && typeof j.title === 'string' &&
      j.title.trim() && Object.keys(j).every(k => ['issn','title','publisher','altIssns'].includes(k)) &&
      (j.publisher === undefined || typeof j.publisher === 'string') &&
      (j.altIssns === undefined || Array.isArray(j.altIssns) && j.altIssns.every(validISSN)));
  }
  return entries;
}

export function decode(files: Record<string, string>): Payload {
  ensure(Object.keys(files).length === 1);
  const data = JSON.parse(files['journal.json']);
  ensure(data?.schema === 1 && Object.keys(data).length === 4 && Array.isArray(data.subscriptions) &&
    validKeys(data.readDois) && validKeys(data.starredDois));
  subscriptions(data.subscriptions);
  return data;
}

function encode(journals: JournalSubscription[], marks: JournalMarks) {
  return { 'journal.json': JSON.stringify({ schema: 1, subscriptions: journals, ...marks }) };
}

export class JournalBackup {
  private timer?: { win: Window; id: number };
  private jobs: Promise<void> = Promise.resolve();
  private proof?: { root: string; id: string; text: string };
  private stopped = false;
  private locked = false;
  private engine?: ReturnType<typeof createBackup>;
  constructor(private owner: Owner, private state: ReadingStateStore) {}

  private get archive() {
    return this.engine ??= createBackup({ plugin: 'JournalFlow', addonId: ADDON_ID,
      version: ADDON_VERSION, host: { Zotero, IOUtils, PathUtils }, sources: () => [] });
  }
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const job = this.jobs.then(() => {
      ensure(!this.stopped);
      return run();
    });
    this.jobs = job.then(() => {}, () => {});
    return job;
  }
  private read(key: string) { return this.owner.getPref('backup.' + key); }
  private set(key: string, value: unknown) { this.owner.setPref('backup.' + key, value); }
  get root() { return String(this.read('root') || ''); }
  get folder() { return this.archive.directory(this.root); }
  get enabled() { return this.read('auto') !== false; }
  get hours() { return this.range('hours', 1, 168, 24); }
  get keep() { return this.range('keep', 2, 100, 11); }
  get last() { return String(this.read('last') || ''); }
  private range(key: string, min: number, max: number, fallback: number) {
    const n = Number(this.read(key));
    return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
  }

  updateJournals(value: JournalSubscription[]) {
    ensure(!this.locked);
    subscriptions(this.owner.getPref('journals'));
    this.setJournals(JSON.stringify(subscriptions(value)));
  }

  private setJournals(json: string) {
    this.owner.setPref('journals', json);
    ensure(this.owner.getPref('journals') === json, 'Subscriptions not saved');
  }

  policy(auto: boolean, hours: number, keep: number) {
    ensure(Number.isInteger(hours) && hours >= 1 && hours <= 168 &&
      Number.isInteger(keep) && keep >= 2 && keep <= 100);
    this.set('hours', hours);
    this.set('keep', keep);
    this.set('auto', auto);
    if (auto) this.start();
  }

  change(root: string) {
    return this.enqueue(async () => {
      const path = await this.archive.validateRoot(root);
      this.proof = undefined;
      this.set('root', root ? path : '');
      this.set('last', '');
      this.set('checked', '');
    });
  }
  async reveal() {
    const root = await this.archive.validateRoot(this.root);
    Zotero.launchFile(this.archive.directory(root));
  }
  async list() { return this.archive.list(this.root); }
  verify(id: string) {
    return this.enqueue(async () => {
      this.proof = undefined;
      const root = this.root;
      const files = await this.archive.read(root, id);
      const data = decode(files);
      ensure(this.root === root);
      this.proof = { root, id, text: files['journal.json'] };
      return { journals: data.subscriptions.length, stars: data.starredDois.length, read: data.readDois.length };
    });
  }

  restore(id: string) {
    return this.enqueue(async () => {
      const root = this.root;
      const proof = this.proof;
      this.proof = undefined;
      ensure(proof && proof.root === root && proof.id === id);
      const files = await this.archive.read(root, id);
      ensure(files['journal.json'] === proof.text && this.root === root);
      const data = decode(files);
      this.locked = true;
      const original = String(this.owner.getPref('journals'));
      let changed: string | undefined;
      try {
        let current: JournalSubscription[];
        try { current = subscriptions(original); }
        catch {
          const key = 'damagedSubscriptions.' + Date.now();
          this.set(key, original);
          ensure(this.read(key) === original);
          current = [];
        }
        await this.state.recover(data, async marks => {
          await this.archive.save(root, encode(current, marks), 'pre-restore', this.keep);
          ensure(this.owner.getPref('journals') === original && this.root === root && !this.stopped);
          const known = new Set(current.map(j => j.issn.replace('-', '').toUpperCase()));
          const missing = data.subscriptions.filter(j => !known.has(j.issn.replace('-', '').toUpperCase()));
          changed = JSON.stringify([...current, ...missing]);
          this.setJournals(changed);
        });
      } catch (e) {
        if (changed !== undefined && this.owner.getPref('journals') === changed) this.setJournals(original);
        throw e;
      } finally {
        this.locked = false;
      }
    });
  }
  save(auto = false) {
    return this.enqueue(async () => {
      const now = Date.now();
      if (auto) {
        const elapsed = now - Number(this.read('checked') || 0);
        if (!this.enabled || (elapsed >= 0 && elapsed < this.hours * 3600000)) return;
      }
      try {
        const root = this.root;
        const marks = await this.state.snapshot();
        if (auto && !this.enabled) return;
        const payload = encode(subscriptions(this.owner.getPref('journals')), marks);
        const dir = await this.archive.save(root, payload, auto ? 'auto' : 'manual', this.keep);
        if (root === this.root) {
          this.set('last', auto ? 'checked' : 'saved');
          if (auto) this.set('checked', String(now));
        }
        return PathUtils.filename(dir);
      } catch (error) {
        this.set('last', 'failed');
        throw error;
      }
    });
  }
  start(target?: Window) {
    if (this.stopped || typeof Zotero === 'undefined' || typeof IOUtils === 'undefined') return;
    const win = target ?? Zotero.getMainWindow?.();
    if (!win?.setInterval || !Zotero.Profile?.dir) return;
    if (!this.timer || this.timer.win.closed) {
      this.timer = { win, id: win.setInterval(() => this.schedule(), 60_000) };
    }
    this.schedule();
  }
  detach(win: Window) {
    if (this.timer?.win !== win) return;
    win.clearInterval(this.timer.id);
    this.timer = undefined;
    const replacement = Zotero.getMainWindows?.().find((w: Window) => w !== win && !w.closed);
    if (replacement && !this.stopped) this.start(replacement);
  }
  private schedule() {
    if (this.enabled) void this.save(true).catch(() => Zotero.logError?.('JournalFlow automatic backup failed'));
  }
  async shutdown() {
    this.stopped = true;
    if (this.timer) this.timer.win.clearInterval(this.timer.id);
    this.timer = undefined;
    this.proof = undefined;
    await this.jobs;
  }
}
