import { authenticatedBridge as createBridge, authenticatedFetch as fetch } from './auth-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { EventEmitter } from 'node:events';

import { mountKitsuvo } from '../embed-host.mjs';
import { APP_URI } from '../browser-app.mjs';
import { serveEmbed } from '../embed-server.mjs';
import { operationQueue } from '../operation-queue.mjs';

test('disconnecting an embedded panel cancels queued work before any tab allocation', async t => {
  const queue = operationQueue(); t.after(() => queue.close());
  let release; const first = queue.run(() => new Promise(resolve => { release = resolve; }));
  await new Promise(resolve => setImmediate(resolve)); t.after(() => release());
  let admitted; const queued = new Promise(resolve => { admitted = resolve; });
  const calls = [];
  const backend = { async callTool(params) { calls.push(params); return { content: [] }; } };
  const req = { method: 'POST', url: '/embed/action', headers: { 'content-type': 'application/json' },
    async *iterator() { yield Buffer.from(JSON.stringify({ name: 'kitsuvo_browser', arguments: {} })); } };
  const res = new EventEmitter();
  res.writeHead = () => res; res.end = () => { res.writableFinished = true; };
  const serving = serveEmbed(req, res, backend, (operation, options) => {
    const result = queue.run(operation, options); admitted(); return result;
  });
  await queued;
  const rejected = assert.rejects(serving, /disconnected/);
  res.emit('close');
  await rejected;
  release(); await first;
  assert.deepEqual(calls, []);
  assert.equal(res.listenerCount('close'), 0);
});

test('embed initialization validates its host and client before reading resources', async () => {
  await assert.rejects(mountKitsuvo(null), /DOM container/);
  await assert.rejects(mountKitsuvo({ append() {}, ownerDocument: {} }), /authorized MCP client/);
  const client = { readResource() { throw new Error('must not be called'); }, callTool() {} };
  await assert.rejects(mountKitsuvo({ append() {}, ownerDocument: {} }, { client, theme: 'unknown' }), /Theme/);
  await assert.rejects(mountKitsuvo({ append() {}, ownerDocument: {} }, { client, timeout: 0 }), /timeout/);
});

test('opt-in embed routes serve a bounded panel bridge and preserve local request restrictions', async t => {
  const calls = [];
  const backend = { callTool: async params => {
    calls.push(params);
    const text = params.name === 'browser_snapshot' ? 'Page: https://example.com/\nTitle: Example\n- link "Next" [ref=e1]'
      : params.name === 'browser_tabs' ? `${params.arguments.action === 'new' ? 'Opened tab 3.\n' : ''}- tab 3 [active]: Example (https://example.com/)` : 'Screenshots unavailable';
    return { content: [{ type: 'text', text }], isError: params.name === 'browser_take_screenshot' };
  } };
  const reservation = createBridge(backend);
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const bridge = createBridge(backend, { port, embed: true });
  await new Promise(resolve => bridge.listen(port, '127.0.0.1', resolve));
  t.after(() => { bridge.closeAllConnections(); bridge.close(); });
  const base = `http://127.0.0.1:${port}`;
  const post = (params, extra = {}) => fetch(base + '/embed/action', { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(params) });
  const page = await fetch(base + '/embed');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  assert.match(await page.text(), /Connect local browser/);
  assert.match(await (await fetch(base + '/embed/sdk.js')).text(), /mountKitsuvo/);
  const resource = await (await fetch(base + '/embed/resource')).json();
  assert.equal(resource.contents[0].uri, APP_URI);
  assert.match(resource.contents[0].text, /Content-Security-Policy/);
  assert.equal((await post({ name: 'browser_evaluate', arguments: { expression: 'document.cookie' } })).status, 403);
  assert.equal((await post({ name: 'browser_run_script', arguments: { script: 'return document.cookie' } })).status, 403);
  assert.equal(calls.length, 0);
  assert.equal((await post({ name: 'kitsuvo_browser' }, { Origin: 'https://evil.example' })).status, 403);
  const foreignHost = await new Promise((resolve, reject) => {
    const req = request(base + '/embed/action', { method: 'POST', headers: { Host: 'evil.example' } }, res => {
      res.resume(); resolve(res.statusCode);
    });
    req.on('error', reject); req.end();
  });
  assert.equal(foreignHost, 403);
  assert.equal((await fetch(base + '/embed/action', { method: 'POST', body: '{}' })).status, 415);
  assert.equal((await fetch(base + '/embed/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'invalid' })).status, 400);
  assert.equal((await post({ name: 'kitsuvo_browser', arguments: { url: 'x'.repeat(17000) } })).status, 413);
  const result = await (await post({ name: 'kitsuvo_browser', arguments: {} })).json();
  assert.equal(result.structuredContent.title, 'Example');
  assert.equal(result.structuredContent.tab, 3);
  assert.ok(result._meta.previewNote);
  const observed=await (await post({name:'kitsuvo_browser_refresh',arguments:{panelId:result.structuredContent.panelId}})).json();
  assert.equal(observed.isError,false);
  assert.equal(observed.structuredContent.tab,3);
  const disabledReservation = createBridge(backend);
  await new Promise(resolve => disabledReservation.listen(0, '127.0.0.1', resolve));
  const disabledPort = disabledReservation.address().port;
  await new Promise(resolve => disabledReservation.close(resolve));
  const disabled = createBridge(backend, { port: disabledPort });
  bridge.closeAllConnections();
  await new Promise(resolve => bridge.close(resolve));
  await new Promise(resolve => disabled.listen(disabledPort, '127.0.0.1', resolve));
  t.after(() => { disabled.closeAllConnections(); disabled.close(); });
  assert.equal((await fetch(`http://127.0.0.1:${disabledPort}/embed`)).status, 404);
});

test('oversized POST /embed/action drains and does not stall the next request on the same keep-alive socket', async t => {
  const { Agent } = await import('node:http');
  const { authorization } = await import('./auth-fixture.mjs');
  const backend = { callTool: async () => ({ content: [{ type: 'text', text: 'Page: https://example.com/\nTitle: Example' }] }) };
  const reservation = createBridge(backend);
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const bridge = createBridge(backend, { port, embed: true });
  await new Promise(resolve => bridge.listen(port, '127.0.0.1', resolve));
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => { agent.destroy(); bridge.closeAllConnections(); bridge.close(); });
  const post = body => new Promise((resolve, reject) => {
    const req = request({ agent, host: '127.0.0.1', port, method: 'POST', path: '/embed/action',
      headers: { Authorization: authorization, 'Content-Type': 'application/json' } }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('stalled keep-alive socket')));
    req.end(body);
  });
  assert.equal(await post(JSON.stringify({ name: 'kitsuvo_browser', arguments: { url: 'x'.repeat(256 * 1024) } })), 413);
  assert.equal(await post('{bad'), 400);
});

test('mountKitsuvo routes navigate through kitsuvo_browser_action and tags fresh host pushes', async t => {
  const listeners = new Set();
  const prevWindow = globalThis.window;
  globalThis.window = {
    addEventListener(type, fn) { if (type === 'message') listeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn); },
  };
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  });
  const emitFromFrame = (source, data) => { for (const fn of [...listeners]) fn({ source, data }); };
  const sent = [];
  const calls = [];
  const panelId = '12345678-1234-4234-8234-123456789012';
  const makeNode = () => {
    const node = {
      style: {}, hidden: false,
      setAttribute() {}, remove() {}, focus() {},
      addEventListener() {},
      attachShadow() {
        const elems = { help: makeNode(), done: makeNode(), skip: makeNode(), section: makeNode() };
        return {
          set innerHTML(_) {},
          querySelector: sel => elems[sel] || makeNode(),
          getElementById: id => elems[id] || makeNode(),
          addEventListener() {},
        };
      },
    };
    return node;
  };
  let frame;
  const doc = {
    defaultView: { localStorage: { getItem: () => 'dismissed', setItem() {} } },
    createElement(tag) {
      const node = makeNode();
      if (tag === 'iframe') {
        frame = node;
        const win = {
          postMessage(msg) {
            sent.push(msg);
            if (msg.id === 1 && msg.result?.protocolVersion) {
              queueMicrotask(() => emitFromFrame(win, { jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }));
            }
          },
        };
        node.contentWindow = win;
        Object.defineProperty(node, 'srcdoc', {
          set() {
            queueMicrotask(() => emitFromFrame(win, {
              jsonrpc: '2.0', id: 1, method: 'ui/initialize',
              params: { appInfo: { name: 'Kitsuvo browser', version: '0.2.3' }, appCapabilities: {}, protocolVersion: '2025-11-21' },
            }));
          },
        });
      }
      return node;
    },
  };
  const container = { ownerDocument: doc, append() {}, prepend() {} };
  const client = {
    async readResource() {
      return { contents: [{ uri: APP_URI, mimeType: 'text/html;profile=mcp-app', text: '<p>ui</p>' }] };
    },
    async callTool(req) {
      calls.push(req);
      const url = req.arguments?.url || 'https://initial.example/';
      return {
        isError: false,
        content: [{ type: 'text', text: url }],
        structuredContent: { panelId, tab: 7, url, title: url, snapshot: `Page: ${url}`, tabs: [{ tab: 7, title: url, url }] },
      };
    },
  };
  const panel = await mountKitsuvo(container, { client, initialUrl: 'https://initial.example/' });
  try {
    await panel.navigate('https://second.example/');
    await panel.refresh();
    await panel.update({
      isError: false,
      content: [{ type: 'text', text: 'pushed' }],
      structuredContent: { panelId, tab: 7, url: 'https://pushed.example/', title: 'Pushed', snapshot: 'Page: https://pushed.example/', tabs: [{ tab: 7, title: 'Pushed', url: 'https://pushed.example/' }] },
    });
    assert.equal(calls[0].name, 'kitsuvo_browser');
    assert.deepEqual(calls[1], { name: 'kitsuvo_browser_action', arguments: { action: 'navigate', panelId, tab: 7, url: 'https://second.example/' } });
    assert.deepEqual(calls[2], { name: 'kitsuvo_browser_refresh', arguments: { panelId, tab: 7 } });
    const pushes = sent.filter(m => m.method === 'ui/notifications/tool-result');
    assert.deepEqual(pushes.map(m => m.params._meta['kitsuvo/hostUpdateSeq']), [1, 2, 3, 4]);
    assert.equal(pushes[3].params.structuredContent.url, 'https://pushed.example/');
  } finally {
    await panel.destroy();
  }
});
