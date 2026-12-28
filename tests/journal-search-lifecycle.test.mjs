import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { loadTsModule } from './helpers.mjs';

function fixture(t) {
  const { window } = new JSDOM('<div id="add-journal"><input id="journal-search-input"><ul id="journal-search-results" hidden></ul></div>');
  const doc = window.document;
  const input = doc.querySelector('input');
  const results = doc.querySelector('ul');
  const owner = new window.AbortController();
  const pending = [], followed = [], timers = new Map();
  let sequence = 0;
  const { initJournalSearch } = loadTsModule('src/ui/journalSearch.ts', {
    AbortController: window.AbortController,
    setTimeout(fn) { timers.set(++sequence, fn); return sequence; },
    clearTimeout(id) { timers.delete(id); },
  });
  const request = (query, signal) => new Promise((resolve, reject) => pending.push({ query, signal, resolve, reject }));
  const api = {
    getString: id => id, searchJournals: request, getJournalByISSN: request,
    followJournal: journal => { followed.push(journal); return []; },
  };
  initJournalSearch(doc, { JournalFlow: api }, {}, owner.signal, () => {});
  t.after(() => { owner.abort(); window.close(); });
  return {
    owner, input, results, pending, followed,
    type(query) { input.value = query; input.dispatchEvent(new window.Event('input')); },
    fire() { for (const [id, fn] of timers) { timers.delete(id); fn(); } },
    escape() { input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' })); },
    outside() { doc.body.click(); },
  };
}

const journal = title => ({ issn: '1234-567X', title, publisher: 'Example' });
const flush = () => new Promise(resolve => setImmediate(resolve));

test('dismiss, clear and unload cancel scheduled lookups before dispatch', t => {
  const ui = fixture(t);
  for (const stop of [ui.escape, ui.outside, () => ui.type(''), () => ui.owner.abort()]) {
    ui.type('Physics'); stop(); ui.fire();
  }
  assert.equal(ui.pending.length, 0);
  assert.equal(ui.results.hidden, true);
});

test('a stale title response cannot replace a newer ISSN selection', async t => {
  const ui = fixture(t);
  ui.type('Old'); ui.fire();
  ui.type('1234567x'); ui.fire();
  assert.equal(ui.pending[1].query, '1234-567X');
  ui.pending[1].resolve(journal('New'));
  await flush();
  ui.pending[0].resolve([journal('Old')]);
  await flush();
  assert.equal(ui.results.querySelector('span').textContent, 'New');
  assert.equal(ui.pending[0].signal.aborted, true);
  const stale = ui.results.firstChild;
  ui.type('Different');
  assert.equal(ui.results.hidden, true);
  stale.click();
  assert.equal(ui.followed.length, 0);
});

test('opening an unchanged query after Escape is a fresh search, duplicate inputs share it', async t => {
  const ui = fixture(t);
  ui.input.focus(); ui.type('Optics'); ui.fire(); ui.escape();
  ui.input.focus(); ui.fire(); ui.type('Optics  '); ui.fire();
  assert.equal(ui.pending.length, 2);
  ui.pending[1].resolve([journal('Latest')]);
  await flush();
  ui.pending[0].reject(new Error('Old failure'));
  await flush();
  assert.equal(ui.results.querySelector('span')?.textContent, 'Latest');
  ui.owner.abort();
  assert.equal(ui.results.hidden, true);
  assert.equal(ui.pending[1].signal.aborted, true);
});

test('both providers cancel even when a native canceller arrives late', async () => {
  const calls = [];
  const Zotero = { HTTP: { request: (_method, url, options) =>
    new Promise((resolve, reject) => calls.push({ url, options, resolve, reject })) } };
  const api = loadTsModule('src/services/crossref.ts', { Zotero });
  const controller = new AbortController();
  const done = api.searchJournals('Physics', controller.signal);
  assert.equal(calls.length, 2);
  let cancelled = 0;
  const register = call => call.options.cancellerReceiver(() => { cancelled++; call.reject(new Error('cancelled')); });
  register(calls[0]);
  controller.abort();
  register(calls[1]);
  await assert.rejects(done, { name: 'AbortError' });
  assert.equal(cancelled, 2);
});

test('cancelled ISSN queries do not fall back to a second provider', async () => {
  let calls = 0;
  const controller = new AbortController();
  const Zotero = { HTTP: { request: async () => { calls++; controller.abort(); throw new Error('closed'); } } };
  const api = loadTsModule('src/services/crossref.ts', { Zotero });
  await assert.rejects(api.getJournalByISSN('1234-567X', controller.signal), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('the fetch fallback rejects a stale body even if the transport ignores cancellation', async () => {
  const controller = new AbortController();
  const { httpGetJSON } = loadTsModule('src/services/http.ts', {
    fetch: async () => ({
      ok: true, status: 200,
      text: async () => { controller.abort(); return '{}'; },
    }),
  });
  await assert.rejects(httpGetJSON('https://search.invalid/', { signal: controller.signal }), { name: 'AbortError' });
});

test('closing during a retry delay clears the timer and makes no further request', async () => {
  const controller = new AbortController();
  let attempts = 0, scheduled = 0;
  const { httpGetJSON } = loadTsModule('src/services/http.ts', {
    Zotero: { HTTP: { request: async () => { attempts++; throw { status: 503 }; } } },
    setTimeout() { scheduled++; return 0; },
    clearTimeout(id) { assert.equal(id, 0); scheduled--; },
  });
  const pending = httpGetJSON('https://search.invalid/', { signal: controller.signal });
  await flush();
  assert.equal(scheduled, 1);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(scheduled, 0);
  assert.equal(attempts, 1);
});
