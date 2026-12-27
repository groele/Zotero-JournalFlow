import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { loadTsModule } from './helpers.mjs';

const actions = loadTsModule('src/ui/cardActions.ts');
const { createInitialFeedState } = loadTsModule('src/ui/feedState.ts');
const { toggleSelectAllVisible } = loadTsModule('src/ui/cards.ts');
const paper = doi => ({ doi, title: doi, journal: 'Journal', issn: '1111-1111', date: '2026-12-01' });
function batch(t, importArticleToZotero) {
  const dom = new JSDOM('<div id="batch-import-bar"><button id="batch-import-btn"></button></div>');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const state = createInitialFeedState();
  const ctx = { JournalFlow: { getString: key => key, importArticleToZotero } };
  const articles = state.articles = [paper('10.1234/already'), paper('10.1234/new'), paper('10.1234/retry')];
  articles[0]._libraryItemID = 9;
  state.targetCollectionID = 37;
  toggleSelectAllVisible(doc, ctx, state);
  const start = signal => actions.runBatchImport(doc, ctx, state, () => {}, signal);
  return { ctx, state, articles, doc, start };
}

test('selection excludes saved items, locks the batch destination and retains only failed entries', async t => {
  const wait = Promise.withResolvers(), calls = [];
  const { ctx, state, articles, doc, start } = batch(t, async (article, opts) => {
    calls.push([article.doi, opts.collectionID]);
    if (calls.length === 1) await wait.promise;
    return { itemID: calls.length === 2 ? null : 22 };
  });
  assert.equal(state.selectedKeys.size, 2);
  state.selectedKeys.add(actions.articleSelectionKey(articles[0]));
  const job = start();
  state.targetCollectionID = 99;
  actions.updateBatchBar(doc, ctx, state);
  assert.equal(doc.querySelector('button').disabled, true);
  await start();
  wait.resolve();
  await job;
  assert.deepEqual(calls, [['10.1234/new', 37], ['10.1234/retry', 37]]);
  assert.deepEqual([...state.selectedKeys], ['doi:10.1234/retry']);
  assert.equal(doc.querySelector('button').disabled, false);
  await start();
  assert.deepEqual(calls[2], ['10.1234/retry', 99]);
  assert.equal(state.selectedKeys.size, 0);
});

test('closing the workbench starts no additional writes after a running import finishes', async t => {
  const signal = new AbortController();
  let calls = 0;
  const { start, state } = batch(t, async () => {
    calls++;
    signal.abort();
    return { itemID: 10 };
  });
  await start(signal.signal);
  assert.equal(calls, 1);
  assert.equal(state.batchImportRunning, false);
});

test('concurrent DOI aliases share one translation and reuse a parent saved before an attachment failure', async () => {
  let requests = 0, existing = [];
  const Zotero = {
    Libraries: { userLibraryID: 1 }, ItemFields: { getID: () => 1 },
    DB: { queryAsync: async () => existing },
    Translate: { Search: class {
      setIdentifier({ DOI }) { this.doi = DOI; }
      async getTranslators() { return ['test']; }
      setTranslator() {}
      async translate() {
        requests++;
        existing = [{ value: this.doi, itemID: 75 }];
        throw Error('attachment failed after parent save');
      }
    } },
  };
  const { importArticleToZotero } = loadTsModule('src/host/zoteroImport.ts', { Zotero });
  const ids = await Promise.all(['10.1234/test', 'https://doi.org/10.1234/TEST'].map(doi => importArticleToZotero(paper(doi))));
  assert.deepEqual(ids.map(result => result.itemID), [75, 75]);
  assert.equal((await importArticleToZotero(paper('10.1234/test'))).itemID, 75);
  assert.equal(requests, 1);
  Zotero.DB.queryAsync = async () => { throw Error('library unavailable'); };
  await assert.rejects(importArticleToZotero(paper('10.1234/other')), /library unavailable/);
  assert.equal(requests, 1);
});

test('a forced refresh that fails online leaves the prior cache intact', async () => {
  const Zotero = { HTTP: { request: async () => { throw Error('offline'); } } };
  const { FeedCoordinator } = loadTsModule('src/host/feedCoordinator.ts', { Zotero });
  const changed = [];
  const cache = {
    deleteByISSN: async () => changed.push('deleted'), setMemory: () => changed.push('memory'),
    setPersisted: async () => changed.push('disk'),
  };
  const service = new FeedCoordinator(cache, { ensureLoaded: async () => {} }, () => undefined, () => [], () => false);
  await assert.rejects(service.getFeed('0028-0836', { force: true }), /offline/);
  assert.deepEqual(changed, []);
});
