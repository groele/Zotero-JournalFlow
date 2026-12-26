import { webcrypto } from 'node:crypto';
import {win32 as windows} from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTsModule, toPlain } from './helpers.mjs';

const state = { schema: 'state-v1', readDois: [], starredDois: [], translations: {} };
function setup(initial = state) {
  const data = { raw: JSON.stringify(initial), writes: 0, reads: 0, copies: [], fail: false };
  const io = {
    async readUTF8() {
      data.reads++;
      if (data.readError) throw Error('denied');
      return data.raw;
    },
    async writeUTF8(path, text, options) {
      assert.equal(options.tmpPath, path + '.tmp');
      assert.equal(options.flush, true);
      if (data.fail) throw Error('disk full');
      data.raw = text;
      data.writes++;
    },
    async copy(from, to, options) {
      assert.ok(to.startsWith(from + '.damaged-') && options.noOverwrite);
      data.copies.push(data.raw);
    },
  };
  const globals = { IOUtils: io, Zotero: { DataDirectory: { dir: 'mock' } } };
  const { ReadingStateStore } = loadTsModule('src/services/readingState.ts', globals);
  return { data, store: new ReadingStateStore(), reload: () => new ReadingStateStore(), globals };
}
test('10,000 existing read and star keys survive a new click and reload', async () => {
  const keys = Array.from({length:10000}, (_,i) => 'doi:test' + i);
  const {store,reload} = setup({ ...state, readDois: keys, starredDois: keys });
  await store.toggleStarred('doi:added');
  await store.setRead('doi:added', true);
  const result = toPlain(await reload().snapshot());
  assert.deepEqual(result.starredDois, [...keys,'doi:added']);
  assert.deepEqual(result.readDois, [...keys,'doi:added']);
});
test('concurrent loads share one read and simultaneous mutations serialize', async () => {
  const {store,data} = setup({...state,starredDois:['doi:prior']});
  await Promise.all([store.ensureLoaded(),store.ensureLoaded(),store.ensureLoaded()]);
  assert.equal(data.reads,1);
  await Promise.all([store.toggleStarred('doi:prior'), store.setRead('doi:a',true),store.toggleStarred('doi:new')]);
  assert.deepEqual(toPlain(await store.snapshot()),{readDois:['doi:a'],starredDois:['doi:new']});
});
test('write failure is visible and does not leave optimistic state or poison retries', async () => {
  const {store,data} = setup();
  data.fail=true;
  await assert.rejects(store.toggleStarred('x'),/disk full/);
  await assert.rejects(store.setReadMany(['x','y'],true),/disk full/);
  assert.ok(!store.isStarred('x') && !store.isRead('x'));
  data.fail=false;
  assert.equal(await store.toggleStarred('x'),true);
  assert.deepEqual(JSON.parse(data.raw).starredDois,['x']);
});
test('malformed files are blocked and preserved until explicit protected recovery', async () => {
  const {store,data} = setup();
  data.raw='{invalid';
  await assert.rejects(store.toggleStarred('x'));
  await assert.rejects(store.snapshot());
  assert.equal(data.raw,'{invalid');
  assert.equal(data.writes,0);
  const incoming={readDois:['y'],starredDois:['x']};
  await store.recover(incoming,async () => {});
  assert.deepEqual(data.copies,['{invalid']);
  assert.deepEqual(toPlain(await store.snapshot()),incoming);
});
test('incompatible, unreadable and externally modified files are left untouched',async()=>{
  const {store,data}=setup({ ...state,schema:'future' });
  await assert.rejects(store.setRead('x',true));
  await assert.rejects(store.recover({ readDois: [], starredDois: [] }, async () => {}));
  data.raw=JSON.stringify(state);
  data.readError=true;
  await assert.rejects(store.ensureLoaded(),/denied/);
  data.readError=false;
  await store.ensureLoaded();
  data.raw=JSON.stringify({...state,readDois:['elsewhere']});
  await assert.rejects(store.setRead('new',true),/changed/);
  assert.equal(data.writes,0);
});
test('backup schema rejects malformed arrays, unexpected files and credential fields',()=>{
  const { decode }=loadTsModule('src/backup/service.ts');
  const journal={title:'Nature',issn:'0028-0836'};
  const valid={schema:1,subscriptions:[journal],readDois:[],starredDois:[]};
  const parse=obj=>decode({'journal.json':JSON.stringify(obj)});
  assert.deepEqual(toPlain(parse(valid)),valid);
  for (const changes of [{subscriptions:[{...journal,llmApiKey:'dummy'}]},{schema:2},{readDois:[null]},{starredDois:['x','x']},{secret:true}]) {
    assert.throws(()=>parse({...valid,...changes}));
  }
  assert.throws(()=>decode({'journal.json':JSON.stringify(valid),'other.json':'{}'}));
});
test('additive recovery preserves live data and rolls subscriptions back on write failure',async()=>{
  const {store,data,globals}=setup({...state,starredDois:['old']});
  const {JournalBackup}=loadTsModule('src/backup/service.ts',globals);
  const prefs=new Map([['journals','[]']]);
  const owner={getPref:k=>prefs.get(k),setPref:(k,v)=>prefs.set(k,v)};
  const api=new JournalBackup(owner,store);
  const journal={title:'Nature',issn:'0028-0836'};
  const files={'journal.json':JSON.stringify({schema:1,subscriptions:[journal],readDois:['y'],starredDois:['new']})};
  const safety=[];
  api.engine={read:async()=>files,save:async(_root,obj,kind)=>safety.push([kind,JSON.parse(obj['journal.json'])])};
  await assert.rejects(api.restore('id'));
  await api.verify('id');
  data.fail=true;
  await assert.rejects(api.restore('id'),/disk full/);
  assert.equal(prefs.get('journals'),'[]');
  data.fail=false;
  await api.verify('id');
  await api.restore('id');
  assert.deepEqual(JSON.parse(prefs.get('journals')),[journal]);
  assert.equal(safety[0][0],'pre-restore');
  assert.deepEqual(safety[0][1].starredDois,['old']);
  assert.deepEqual(toPlain(await store.snapshot()),{readDois:['y'],starredDois:['old','new']});
});

test('profile isolation, default fallback, cross-plugin exclusions, dedupe, pruning and integrity', async () => {
 const {createBackup} = loadTsModule('src/backup/snapshots.ts');
 const name='JournalFlow';
 const names=['JournalFlow','PaperFlow','AtlasFlow','MetaFlow','TaskFlow','BridgeFlow','RefFlow','MindFlow','TabFlow','CiteFlow','ViewFlow'];
 let drive=true;
 const prefs=new Map();
 const z={isWin:true,Profile:{dir:'C:\\Profiles\\Default'},DataDirectory:{dir:'D:\\Library'},Prefs:{get:k=>prefs.get(k),set:(k,v)=>prefs.set(k,v)},getMainWindow:()=>({crypto:webcrypto,Uint8Array,TextEncoder})};
 const disk=new Map();
 const io={
  exists:async p=>disk.has(p)||(drive&&p==='D:\\'),
  getChildren:async p=>[...disk.keys()].filter(q=>windows.dirname(q)===p&&q!==p),
  getFile:async p=>({path:p,target:p,fileSize:0,isSymlink:()=>false}),
  stat:async p=>({type:disk.get(p)===null?'directory':'regular',size:Buffer.byteLength(disk.get(p)??'')}),
  makeDirectory:async(p,opt)=>{
   if(!opt.ignoreExisting)assert.ok(!disk.has(p));
   while(p!==windows.dirname(p)&&!disk.has(p)){disk.set(p,null);p=windows.dirname(p)}
  },
  writeUTF8:async(p,s,opt)=>{if(opt.mode==='create')assert.ok(!disk.has(p));disk.set(p,s)},
  readUTF8:async p=>disk.get(p),
  remove:async p=>{assert.deepEqual(await io.getChildren(p),[]);disk.delete(p)},
  move:async(p,q,opt)=>{
   if(opt.noOverwrite)assert.ok(!disk.has(q));
   for(const file of [...disk.keys()])if(file===p||file.startsWith(p+'\\')){disk.set(q+file.slice(p.length),disk.get(file));disk.delete(file)}
  },
 };
 const api=createBackup({plugin:name,addonId:'journalflow@groele.org',version:'test',host:{Zotero:z,IOUtils:io,PathUtils:{join:windows.join,filename:windows.basename,parent:windows.dirname,normalize:windows.normalize}},sources:()=>[]});
 const def='D:\\Zotero Flow';
 assert.equal(api.directory(''),windows.join(def,name));
 for(const other of names)await assert.rejects(api.validateRoot(windows.join(def,other)));
 await assert.rejects(api.validateRoot(z.DataDirectory.dir));
 await assert.rejects(api.validateRoot(z.Profile.dir));
 await assert.rejects(api.validateRoot('C:\\folder\\..\\target'));
 drive=false;
 assert.equal(await api.validateRoot(''),'C:\\Profiles\\Zotero Flow');
 drive=true;
 assert.equal(api.directory(''),windows.join('C:\\Profiles\\Zotero Flow',name));
 const files={'journal.json':'{"test":1}'};
 const manual=await api.save(def,files,'manual',2);
 const id=windows.basename(manual);
 const manifest=JSON.parse(disk.get(windows.join(manual,'manifest.json')));
 assert.equal(manifest.plugin,name);
 assert.equal(manifest.format,'zotero-flow-snapshot');
 assert.equal(manifest.schema,2);
 assert.equal(manifest.files[0].sha256.length,64);
 assert.equal(windows.dirname(manual),windows.join(def,name));
 assert.match(id,/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_手动备份$/);
 assert.deepEqual(toPlain(await api.read(def,id)),files);
 assert.equal(await api.save(def,files,'auto',2),manual);
 const before=await api.save(def,files,'pre-restore',2);
 for(let i=2;i<=5;i++){
  await new Promise(r=>setTimeout(r,4));
  await api.save(def,{'journal.json':JSON.stringify({test:i})},'auto',2);
 }
 assert.equal((await api.list(def)).length,4);
 assert.ok(disk.has(before)&&disk.has(manual));
 const work=windows.join(manual,'journal.json');
 disk.set(work,'{"test":2}');
 await assert.rejects(api.read(def,id));
 z.Profile.dir+='2';
 assert.deepEqual(toPlain(await api.list(def)),[]);
 await assert.rejects(api.read(def,id));

});
