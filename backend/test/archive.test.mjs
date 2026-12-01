import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import assert from 'node:assert/strict';import {createArchive} from '../src/notion-archive.js';
const root=mkdtempSync(join(tmpdir(),'asr-archive-test-'));let page=null,blocks=[],creates=0,ambiguous=true;
const fetcher=async(url,o)=>{const body=o.body?JSON.parse(o.body):null;let data;
 if(url.endsWith('/query'))data={results:page?[page]:[]};
 else if(url.endsWith('/pages')){page={id:'page',url:'https://notion.so/test'};creates++;data=page;}
 else if(o.method==='GET')data={results:blocks,has_more:false};
 else if(o.method==='PATCH'){blocks.push(...body.children);if(ambiguous){ambiguous=false;throw Error('response lost after write')}data={};}
 else throw Error('unexpected request');return {ok:true,json:async()=>data};};
const a=createArchive({root,fetcher});const events=Array.from({length:110},(_,i)=>({type:'final',text:'字幕'+i,audioOffsetMs:i*800}));
a.enqueue({id:'test-1',title:'测试',events});assert.equal(JSON.parse(readFileSync(join(root,'archives/test-1.json'))).status,'pending');assert.equal(creates,0);
writeFileSync(join(root,'notion.json'),JSON.stringify({token:'fake',dataSourceId:'test'}));await a.drain();assert.equal(blocks.length,50);await a.drain();assert.equal(blocks.length,110);assert.equal(creates,1);assert.equal(JSON.parse(readFileSync(join(root,'archives/test-1.json'))).status,'saved');a.enqueue({id:'test-1',events});await a.drain();assert.equal(creates,1);assert.equal(blocks.length,110);assert.equal(a.enqueue({id:'empty',events:[]}),null);console.log('PASS: 无配置持久化、110段长文、写入后断线重试、正文不重复、空文稿跳过');
