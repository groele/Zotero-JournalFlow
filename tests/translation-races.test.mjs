import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { loadTsModule } from './helpers.mjs';

const { articleMatchesSearch, ensureTranslation, toggleTranslate, toggleTranslateAll, updateArticleText } = loadTsModule('src/ui/cardTranslation.ts');
const { createInitialFeedState } = loadTsModule('src/ui/feedState.ts');

function setup(t) {
  const dom = new JSDOM('<button id="translate-all-btn"></button><h3></h3><p></p><button id="one"></button>');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const wait = Promise.withResolvers();
  const calls = [], saved = [];
  const state = createInitialFeedState();
  const a = { title: 'Old title', doi: '10.1234/work', abstract: 'Old abstract' };
  state.articles = [a];
  const ctx = { JournalFlow: {
    getString: key => key, getTranslationTarget: () => 'zh',
    translateText: async text => { calls.push(text); await wait.promise; return 'tx:' + text; },
    cacheTranslation: async (_article, _target, tx) => { saved.push(tx); },
  } };
  const one = () => toggleTranslate(doc,ctx,state,a,doc.querySelector('h3'),doc.querySelector('p'),doc.querySelector('#one'));
  const bulk = () => toggleTranslateAll(doc,ctx,state,()=>{});
  return { a, ctx, state, wait, calls, saved, doc, one, bulk };
}

test('single and bulk translation of the same paper share in-flight source text and cache once', async t => {
  const { one, bulk, calls, saved, wait, a } = setup(t);
  const jobs = [one(), bulk()];
  wait.resolve();
  await Promise.all(jobs);
  assert.deepEqual(calls, ['Old title','Old abstract']);
  assert.equal(saved.length,1);
  assert.equal(a._showTranslated,true);
});

test('a late translation cannot overwrite an enriched abstract or enter its cache', async t => {
  const { one, wait, saved, a, doc } = setup(t);
  const job = one();
  a.abstract = 'Full text now available';
  wait.resolve();
  await job;
  assert.equal(saved.length,0);
  assert.equal(a._tx?.zh,undefined);
  assert.ok(!a._showTranslated);
  assert.equal(doc.querySelector('#one').disabled,false);
  await one();
  assert.equal(a._tx.zh.abstract,'tx:Full text now available');
});

test('leaving the feed prevents stale single or bulk translation writes and UI changes', async t => {
  const { one, bulk, wait, a, saved, doc, state } = setup(t);
  const jobs = [one(),bulk()];
  state.loadGeneration++;
  doc.querySelector('h3').textContent = 'Another paper';
  wait.resolve();
  await Promise.all(jobs);
  assert.equal(saved.length,0);
  assert.ok(!a._showTranslated);
  assert.equal(doc.querySelector('h3').textContent,'Another paper');
});

test('a title-only cached translation requests only the newly available abstract', async t => {
  const { a, ctx, calls, wait, saved } = setup(t);
  a.abstract = '';
  wait.resolve();
  await ensureTranslation(ctx,a);
  calls.length = saved.length = 0;
  a.abstract = 'Old abstract';
  await ensureTranslation(ctx,a);
  assert.deepEqual(calls,['Old abstract']);
  assert.equal(a._tx.zh.title,'tx:Old title');
  assert.equal(a._tx.zh.abstract,'tx:Old abstract');
  assert.equal(saved.length,1);
});

test('a rejected shared request is released for a clean retry', async t => {
  const { a, ctx, wait, calls } = setup(t);
  const jobs = [ensureTranslation(ctx,a),ensureTranslation(ctx,a)];
  wait.reject(new Error('offline'));
  const failed = await Promise.allSettled(jobs);
  assert.ok(failed.every(x=>x.status==='rejected'));
  assert.equal(calls.length,2);
  ctx.JournalFlow.translateText = async text=>'retry:'+text;
  await ensureTranslation(ctx,a);
  assert.equal(a._tx.zh.title,'retry:Old title');
});

test('a completed translation reuses only matching fields and excludes stale matches from search and cards', async t => {
  const { a, ctx, calls, wait, state, doc } = setup(t);
  wait.resolve();
  await ensureTranslation(ctx,a);
  a._showTranslated = true;
  a.abstract = 'Revised abstract';
  assert.equal(articleMatchesSearch(a,'tx:Old abstract'),false);
  assert.equal(articleMatchesSearch(a,'tx:Old title'),true);
  updateArticleText(doc,ctx,state,a,doc.querySelector('h3'),doc.querySelector('p'),doc.querySelector('#one'));
  assert.equal(doc.querySelector('p').textContent,'Revised abstract');
  calls.length=0;
  await ensureTranslation(ctx,a);
  assert.deepEqual(calls,['Revised abstract']);
  assert.equal(a._tx.zh.abstract,'tx:Revised abstract');
  assert.equal(a._tx.zh.title,'tx:Old title');
  a.title = 'Revised title';
  assert.equal(articleMatchesSearch(a,'tx:Old title'),false);
  calls.length=0;
  await ensureTranslation(ctx,a);
  assert.deepEqual(calls,['Revised title']);
  assert.equal(a._tx.zh.title,'tx:Revised title');
  assert.equal(a._tx.zh.abstract,'tx:Revised abstract');
});

test('refreshing one DOI after restart revalidates the persisted translation against incoming text', async t => {
  const { a, ctx, calls, wait } = setup(t);
  let raw;
  const mem = { IOUtils:{
    async readUTF8(){ if(!raw) throw new Error('ENOENT'); return raw; },
    async writeUTF8(_file,value){ raw=value; },
  }};
  const { ReadingStateStore, articleStateKey } = loadTsModule('src/services/readingState.ts', {
    Zotero:{ DataDirectory:{dir:'Z:/mock'} }, IOUtils:mem.IOUtils,
  });
  const { FeedCoordinator } = loadTsModule('src/host/feedCoordinator.ts');
  const first = new ReadingStateStore();
  const key = articleStateKey(a.doi,a.title);
  ctx.JournalFlow.cacheTranslation=(_a,lang,tx)=>first.setTranslation(key,lang,tx);
  wait.resolve();
  await ensureTranslation(ctx,a);
  await first.flush();
  const next = new ReadingStateStore();
  await next.ensureLoaded();
  const coordinator = new FeedCoordinator({},next,()=>'',()=>[],()=>false);
  const same={doi:a.doi,title:a.title,abstract:a.abstract};
  const refresh={...same,abstract:'Revised abstract'};
  coordinator.stampReadingState([same,refresh]);
  assert.equal(same._tx.zh.abstract,'tx:Old abstract');
  assert.equal(refresh._tx.zh.title,'tx:Old title');
  assert.ok(!refresh._tx.zh.abstract);
  ctx.JournalFlow.getCachedTranslation=(_a,lang)=>next.getTranslation(key,lang);
  calls.length=0;
  await ensureTranslation(ctx,same);
  await ensureTranslation(ctx,refresh);
  assert.deepEqual(calls,['Revised abstract']);
  assert.equal(refresh._tx.zh.abstract,'tx:Revised abstract');
  const titleOnly={...same,_tx:undefined,title:'New title'};
  calls.length=0;
  await ensureTranslation(ctx,titleOnly);
  assert.deepEqual(calls,['New title']);
});

test('legacy translations without source evidence are ignored without discarding reading marks', async t => {
  const { a, ctx, wait, calls } = setup(t);
  const old={title:'Unverified title',abstract:'Unverified abstract'};
  const { FeedCoordinator } = loadTsModule('src/host/feedCoordinator.ts');
  const store={isRead:()=>true,isStarred:()=>true,getTranslations:()=>({zh:old})};
  new FeedCoordinator({},store,()=>'',()=>[],()=>false).stampReadingState([a]);
  assert.equal(a._read,true);
  assert.equal(a._starred,true);
  assert.equal(articleMatchesSearch(a,'Unverified'),false);
  ctx.JournalFlow.getCachedTranslation=()=>old;
  wait.resolve();
  await ensureTranslation(ctx,a);
  assert.deepEqual(calls,['Old title','Old abstract']);
  assert.equal(a._tx.zh.title,'tx:Old title');
});
