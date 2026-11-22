import test from 'node:test';
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {createAppServer} from '../server.mjs';
async function client(t,backend,options){
  const server=createAppServer(backend,undefined,options),client=new Client({name:'same-client-name',version:'1'});
  const [a,b]=InMemoryTransport.createLinkedPair();await server.connect(b);await client.connect(a);
  t.after(async()=>{await client.close();await server.close();});return client;
}
test('shared bridges own distinct caller contexts and overwrite forged scope metadata',async t=>{
  const calls=[];const backend={callTool:async params=>{calls.push(params);return {content:[]};}};
  const a=await client(t,backend),b=await client(t,backend);
  await a.callTool({name:'browser_task',arguments:{action:'status'},_meta:{'kitsuvo/session':'chosen-by-caller'}});const first=calls.at(-1)._meta['kitsuvo/session'];assert.notEqual(first,'chosen-by-caller');
  await b.callTool({name:'browser_task',arguments:{action:'status'},_meta:{'kitsuvo/session':first}});const second=calls.at(-1)._meta['kitsuvo/session'];assert.notEqual(first,second);
  await a.callTool({name:'browser_task',arguments:{action:'status'},_meta:{'kitsuvo/session':second}});assert.equal(calls.at(-1)._meta['kitsuvo/session'],first);
});
test('only an explicitly trusted connector forwards the authenticated upstream context',async t=>{
  const calls=[];const backend={callTool:async params=>{calls.push(params);return {content:[]};}};
  const a=await client(t,backend,{forwardSessions:true});
  await a.callTool({name:'browser_task',arguments:{action:'status'},_meta:{'kitsuvo/session':'authenticated-upstream-owner'}});assert.equal(calls.at(-1)._meta['kitsuvo/session'],'authenticated-upstream-owner');
  await a.callTool({name:'browser_task',arguments:{action:'status'},_meta:{'kitsuvo/session':'../invalid-context'}});assert.notEqual(calls.at(-1)._meta['kitsuvo/session'],'../invalid-context');
});
test('only the trusted connector forwards the authenticated remote client name',async t=>{
  const calls=[];const backend={callTool:async params=>{calls.push(params);return {content:[]};}};
  const connector=await client(t,backend,{forwardSessions:true});
  await connector.callTool({name:'browser_task',arguments:{action:'status'},_meta:{'kitsuvo/client':' Grok Bot fixture ','kitsuvo/session':'abc123'}});
  assert.equal(calls.at(-1)._meta['kitsuvo/client'],'Grok Bot fixture');assert.equal(calls.at(-1)._meta['kitsuvo/session'],'abc123');
  await connector.callTool({name:'browser_task',arguments:{action:'status'},_meta:{'kitsuvo/client':'x'.repeat(200)}});assert.equal(calls.at(-1)._meta['kitsuvo/client'],'x'.repeat(120));
  for(const unusable of ['   ',42,undefined]){
    await connector.callTool({name:'browser_task',arguments:{action:'status'},_meta:{'kitsuvo/client':unusable}});
    assert.equal(calls.at(-1)._meta['kitsuvo/client'],'same-client-name','an unusable forwarded name falls back to the connected client');
  }
  const local=await client(t,backend);
  await local.callTool({name:'browser_task',arguments:{action:'status'},_meta:{'kitsuvo/client':'Grok Bot fixture'}});
  assert.equal(calls.at(-1)._meta['kitsuvo/client'],'same-client-name','a local caller cannot claim another client name');
});
test('client labels are cut by code points and stay well-formed for native JSON',async t=>{
  const calls=[];const backend={callTool:async params=>{calls.push(params);return {content:[]};}};
  const emoji=String.fromCodePoint(0x1F600),long='x'.repeat(119)+emoji+'tail';
  const connector=await client(t,backend,{forwardSessions:true});
  await connector.callTool({name:'browser_task',arguments:{action:'status'},_meta:{'kitsuvo/client':long}});
  assert.equal(calls.at(-1)._meta['kitsuvo/client'],'x'.repeat(119)+emoji,'a pair at the limit is kept whole, never split');
  await connector.callTool({name:'browser_task',arguments:{action:'status'},_meta:{'kitsuvo/client':'Bot \ud83d name'}});
  assert.equal(calls.at(-1)._meta['kitsuvo/client'],'Bot � name','a lone surrogate is replaced');
  // The connected client's own name gets the same treatment.
  const server=createAppServer(backend),own=new Client({name:'n'.repeat(119)+emoji+'more',version:'1'});
  const [a,b]=InMemoryTransport.createLinkedPair();await server.connect(b);await own.connect(a);
  t.after(async()=>{await own.close();await server.close();});
  await own.callTool({name:'browser_task',arguments:{action:'status'}});
  assert.equal(calls.at(-1)._meta['kitsuvo/client'],'n'.repeat(119)+emoji);
  for(const call of calls)assert.ok(call._meta['kitsuvo/client'].isWellFormed());
});
