import { authenticatedBridge as createBridge, authenticatedFetch as fetch } from './auth-fixture.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { request, createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { AuthenticatedTransport as StreamableHTTPClientTransport } from './auth-fixture.mjs';
import { readConfig, nativeEnvironment, checkPort, listenError } from '../server.mjs';
import { APP_URI, APP_MIME, appTools } from '../browser-app.mjs';

test('port configuration rejects invalid values', () => {
  for (const value of ['0', '-1', '65536', 'abc', '1.5']) {
    assert.throws(() => readConfig({ KITSUVO_MCP_PORT: value }));
  }
  assert.equal(readConfig({ KITSUVO_BINARY: 'C:/Program Files/Kitsuvo/kitsuvo.exe' }).binary,
    'C:/Program Files/Kitsuvo/kitsuvo.exe');
});

test('a busy or forbidden port is reported with the port and the setting that changes it', async t => {
  const occupied = createServer();
  await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  t.after(() => occupied.close());
  const port = occupied.address().port;
  await assert.rejects(checkPort(port), new RegExp(`Port ${port} on 127\\.0\\.0\\.1 is already in use.*KITSUVO_MCP_PORT`));
  // The bridge's own listen (a process that took the port after the check) uses the same wording.
  assert.match(listenError(Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' }), 8787).message, /Port 8787 .*already in use/);
  assert.match(listenError(Object.assign(new Error('listen EACCES'), { code: 'EACCES' }), 80).message, /above 1024/);
  const other = new Error('other'); assert.equal(listenError(other, 1), other);
  occupied.close(); await new Promise(resolve => occupied.once('close', resolve));
  await checkPort(port);
});

test('design discovery, schema and structured errors survive the HTTP bridge', async t => {
  const data = {schema_version:1,ok:false,code:'NOT_FOUND',error:'No target',hint:'Query again'};
  const definition = {name:'browser_design',description:'Read design measurements',inputSchema:{type:'object',properties:{op:{type:'string'}}},outputSchema:{type:'object',required:['schema_version','ok'],properties:{schema_version:{type:'integer'},ok:{type:'boolean'}}}};
  const success = {schema_version:1,ok:true,units:'CSS px',coordinate_space:'viewport',rect:{x:10,y:20,width:100,height:50}};
  const backend = {listTools:async()=>({tools:[definition]}),callTool:async params=>{const value=params.arguments.selector==='#missing'?data:success;return {content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value,isError:!value.ok}}};
  const reservation = createServer();
  await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));
  const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));
  const bridge=createBridge(backend,{port});await new Promise(resolve=>bridge.listen(port,'127.0.0.1',resolve));
  t.after(()=>{bridge.closeAllConnections();bridge.close()});
  const client=new Client({name:'model-agnostic-design-test',version:'1'});t.after(()=>client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  const tool=(await client.listTools()).tools.find(tool=>tool.name==='browser_design');
  assert.deepEqual(tool.outputSchema,definition.outputSchema);
  const response=await client.callTool({name:'browser_design',arguments:{op:'inspect',selector:'#missing'}});
  assert.equal(response.isError,true);assert.deepEqual(response.structuredContent,data);
  assert.deepEqual(JSON.parse(response.content[0].text),data);
  const read=await client.callTool({name:'browser_design',arguments:{op:'inspect',selector:'#card'}});
  assert.equal(read.isError,false);assert.deepEqual(read.structuredContent,success);
});

test('HTTP MCP negotiates, forwards tools and results, and rejects untrusted requests', async t => {
  const calls = [];
  const tool = { name: 'kitsuvo_report', description: 'Detection evidence',
    inputSchema: { type: 'object', properties: { tab: { type: 'integer' } } },
    annotations: { readOnlyHint: true, openWorldHint: true } };
  const backend = {
    listTools: async () => ({ tools: [tool] }),
    callTool: async params => {
      calls.push(params);
      if (params.name === 'browser_snapshot') {
        await new Promise(resolve => setTimeout(resolve, 15));
        return { content: [{ type: 'text', text: 'Page: https://example.com/\nTitle: Example\n- link "Next" [ref=e1]' }] };
      }
      if (params.name === 'browser_tabs') return { content: [{ type: 'text', text: `${params.arguments.action === 'new' ? 'Opened tab 3.\n' : ''}- tab 3 [active]: Example (https://example.com/)` }] };
      if (params.name === 'browser_take_screenshot') return { content: [{ type: 'image', mimeType: 'image/png', data: 'cG5n' }] };
      return { content: [{ type: 'text', text: 'evidence' }], isError: params.arguments.tab === 99 };
    },
  };
  // Choose an OS-assigned port, then construct the bridge for that exact Host.
  const reservation = createBridge(backend);
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const bridge = createBridge(backend, { port });
  await new Promise(resolve => bridge.listen(port, '127.0.0.1', resolve));
  t.after(() => { bridge.closeAllConnections(); bridge.close(); });
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  const client = new Client({ name: 'test', title: 'Test Agent', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(url));
  assert.match(client.getInstructions(), /Preserve any supplied browser target/);
  assert.deepEqual((await client.listTools()).tools, [tool, ...appTools]);
  assert.equal((await client.listResources()).resources[0].uri, APP_URI);
  const resource = (await client.readResource({ uri: APP_URI })).contents[0];
  assert.equal(resource.mimeType, APP_MIME);
  assert.ok(resource.text.includes('id="navigate"'));
  assert.ok(!resource.text.includes('/* BROWSER_APP */'));
  assert.deepEqual(resource._meta.ui.csp.connectDomains, []);
  await assert.rejects(client.readResource({ uri: 'ui://foreign/page.html' }));
  const result = await client.callTool({ name: 'kitsuvo_report', arguments: { tab: 3 } });
  assert.equal(result.content[0].text, 'evidence');
  assert.equal(calls[0].name,'kitsuvo_report');
  assert.deepEqual(calls[0].arguments,{tab:3});
  assert.ok(calls[0]._meta['kitsuvo/deadlineMs'] > 0 && calls[0]._meta['kitsuvo/deadlineMs'] <= 180000);
  assert.equal(calls[0]._meta['kitsuvo/client'], 'Test Agent', 'the shared native connection learns the upstream client');
  assert.equal((await client.callTool({ name: 'kitsuvo_report', arguments: { tab: 99 } })).isError, true);
  calls.length = 0;
  const panel = client.callTool({ name: 'kitsuvo_browser', arguments: {} });
  const native = client.callTool({ name: 'kitsuvo_report', arguments: { tab: 3 } });
  const [panelResult] = await Promise.all([panel, native]);
  assert.equal(panelResult.structuredContent.tab, 3);
  assert.equal(panelResult._meta.preview.data, 'cG5n');
  assert.ok(calls.every(call => call._meta?.['kitsuvo/client'] === 'Test Agent'), 'panel calls name the upstream client too');
  const names = calls.map(call => call.name);
  const start = names.indexOf('browser_snapshot');
  assert.deepEqual(names.slice(start, start + 3), ['browser_snapshot', 'browser_tabs', 'browser_take_screenshot'],
    'panel state collection runs as one transaction alongside native tool calls');
  assert.equal((await fetch(url, { method: 'POST', headers: { Origin: 'https://evil.example' } })).status, 403);
  const foreignHostStatus = await new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers: { Host: 'evil.example' } }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(foreignHostStatus, 403);
  assert.equal((await fetch(url)).status, 405);
  assert.equal((await fetch(new URL('/wrong', url))).status, 404);
});


test('HTTP preserves closed native schemas and tool refusals', async t => {
  const calls = [];
  const schema = { type: 'object', properties: { action: { type: 'string' }, background: { type: 'boolean' } },
    required: ['action'], additionalProperties: false };
  const backend = {
    listTools: async () => ({ tools: [{ name: 'browser_tabs', inputSchema: schema }] }),
    callTool: async params => {
      calls.push(params);
      return { isError: true, content: [{ type: 'text', text: 'Unknown argument "backgroud" for browser_tabs.' }] };
    },
  };
  const reservation = createBridge(backend);
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const bridge = createBridge(backend, { port });
  await new Promise(resolve => bridge.listen(port, '127.0.0.1', resolve));
  t.after(() => { bridge.closeAllConnections(); bridge.close(); });
  const client = new Client({ name: 'client-contract-fixture', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  assert.deepEqual((await client.listTools()).tools.find(tool => tool.name === 'browser_tabs').inputSchema, schema);
  const args = { action: 'select', backgroud: true };
  const result = await client.callTool({ name: 'browser_tabs', arguments: args });
  assert.deepEqual(calls[0].arguments, args, 'leave native validation in charge of refusing extra arguments');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /backgroud/);
  await assert.rejects(client.callTool({ name: 'browser_tabs', arguments: [] }), { code: -32602 });
  assert.equal(calls.length, 1, 'a malformed arguments envelope never reaches the backend');
});

test('native environment keeps the Codex thread only when asked', () => {
  const env = nativeEnvironment({ CODEX_THREAD_ID: 'thread-1', KITSUVO_PROFILE_DIR: '/profile', KITSUVO_MCP_ISOLATED_ONLY:'1', SECRET_TOKEN: 'no' });
  assert.equal(env.CODEX_THREAD_ID, 'thread-1');
  assert.equal(env.KITSUVO_PROFILE_DIR, '/profile');
  assert.equal(env.SECRET_TOKEN, undefined);
  assert.equal(env.KITSUVO_MCP_ISOLATED_ONLY,'1');
  assert.equal(env.KITSUVO_MCP_SCOPE, 'isolated');
  assert.equal(nativeEnvironment({KITSUVO_MCP_SCOPE:'normal'}).KITSUVO_MCP_SCOPE,'isolated');
  const shared = nativeEnvironment({ CODEX_THREAD_ID: 'thread-1', KITSUVO_PROFILE_DIR: '/profile' }, { thread: false });
  assert.equal(shared.CODEX_THREAD_ID, undefined, 'backends for other clients are not the launching thread');
  assert.equal(shared.KITSUVO_PROFILE_DIR, '/profile');
  assert.equal(shared.KITSUVO_MCP_SCOPE, 'isolated');
});

test('headless configuration is explicit and disabled by default', () => {
  assert.equal(readConfig({}).headless, false);
  assert.equal(readConfig({ KITSUVO_HEADLESS: '1' }).headless, true);
  assert.equal(readConfig({ KITSUVO_HEADLESS: 'true' }).headless, false);
});
