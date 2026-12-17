import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { randomBytes, createHash } from 'node:crypto';
import { createRelay, limits } from '../server.mjs';
import { durableStore } from '../durable-store.mjs';
import { connectBrowser, browserTransportConfig, nativeArguments } from '../connect.mjs';
import { mkdtemp, mkdir, readFile, stat, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import WebSocket from 'ws';
import { remoteInstructions } from '../agent-contract.mjs';

const cardVersion = JSON.parse(await readFile(new URL('../server-card.json', import.meta.url), 'utf8')).serverInfo.version;
const fetch = (url, options = {}) => globalThis.fetch(url, {...options, headers:{...options.headers, Connection:'close'}});

test('relay delivers browser safety instructions and forwards the actual upstream client', async t => {
  const f = await fixture(t), calls = [];
  const browser = await f.browser('identity fixture', false, { async callTool(params) {
    calls.push(params); return { content: [{ type: 'text', text: 'observed' }] };
  } });
  t.after(() => browser.socket.terminate());
  const registered = await f.client(), auth = await f.authorize(registered, browser);
  const tokens = await (await f.exchange(registered, auth)).json();
  const client = new Client({ name: 'grokbot-fixture', title: 'Grok Bot fixture', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(f.origin + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + tokens.access_token } },
  }));
  assert.equal(client.getInstructions(), remoteInstructions);
  await client.callTool({ name: 'fixture', arguments: { browser: 'task-bound-target' },
    _meta: { 'kitsuvo/client': 'forged display name', 'kitsuvo/session': 'forged owner' } });
  assert.equal(calls[0]._meta['kitsuvo/client'], 'Grok Bot fixture');
  assert.equal(calls[0].arguments.browser, 'task-bound-target');
  const owner = calls[0]._meta['kitsuvo/session'];
  assert.match(owner, /^[a-f0-9]{64}$/);
  assert.notEqual(owner, 'forged owner');
  await client.close();
  const reconnect = new Client({ name: 'another display name', version: '1' });
  t.after(() => reconnect.close());
  await reconnect.connect(new StreamableHTTPClientTransport(new URL(f.origin + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + tokens.access_token } },
  }));
  await reconnect.callTool({ name: 'fixture', arguments: {} });
  assert.equal(calls[1]._meta['kitsuvo/session'], owner, 'same authenticated client cannot reset task restrictions by reconnecting');
  const other = await f.client(), otherAuth = await f.authorize(other, browser);
  const otherToken = await (await f.exchange(other, otherAuth)).json();
  const different = new Client({ name: 'grokbot-fixture', version: '1' });
  t.after(() => different.close());
  await different.connect(new StreamableHTTPClientTransport(new URL(f.origin + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + otherToken.access_token } },
  }));
  await different.callTool({ name: 'fixture', arguments: {}, _meta: { 'kitsuvo/session': owner } });
  assert.notEqual(calls[2]._meta['kitsuvo/session'], owner, 'another authenticated client cannot borrow the task owner');
});
test('relay cuts the forwarded client label by code points and keeps it well-formed', async t => {
  const f = await fixture(t), calls = [];
  const browser = await f.browser('label fixture', false, { async callTool(params) {
    calls.push(params); return { content: [{ type: 'text', text: 'observed' }] };
  } });
  t.after(() => browser.socket.terminate());
  const registered = await f.client(), auth = await f.authorize(registered, browser);
  const tokens = await (await f.exchange(registered, auth)).json();
  const emoji = String.fromCodePoint(0x1F600);
  for (const [title, expected] of [['x'.repeat(119) + emoji + 'tail', 'x'.repeat(119) + emoji], ['Bot \ud83d name', 'Bot � name']]) {
    const client = new Client({ name: 'label-fixture', title, version: '1' });
    t.after(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(f.origin + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + tokens.access_token } },
    }));
    await client.callTool({ name: 'fixture', arguments: {} });
    const label = calls.at(-1)._meta['kitsuvo/client'];
    assert.equal(label, expected, 'a surrogate pair is never split and a lone surrogate is replaced');
    assert.ok(label.isWellFormed());
    await client.close();
  }
});
test('authorized relay preserves closed native schemas and tool refusals', async t => {
  const f = await fixture(t), calls = [];
  const schema = { type: 'object', properties: { browser: { type: 'string' }, action: { type: 'string' }, background: { type: 'boolean' } },
    required: ['action'], additionalProperties: false };
  const browser = await f.browser('strict native fixture', false, {
    async listTools() { return { tools: [{ name: 'browser_tabs', inputSchema: schema }] }; },
    async callTool(params) {
      calls.push(params);
      return { isError: true, content: [{ type: 'text', text: 'Unknown argument "backgroud" for browser_tabs.' }] };
    },
  });
  t.after(() => browser.socket.terminate());
  const registered = await f.client(), auth = await f.authorize(registered, browser);
  const tokens = await (await f.exchange(registered, auth)).json();
  const client = new Client({ name: 'strict-relay-client-fixture', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(f.origin + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + tokens.access_token } },
  }));
  assert.deepEqual((await client.listTools()).tools[0].inputSchema, schema);
  const args = { browser: 'task-bound-target', action: 'select', backgroud: true };
  const result = await client.callTool({ name: 'browser_tabs', arguments: args });
  assert.deepEqual(calls[0].arguments, args);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /backgroud/);
  await assert.rejects(client.callTool({ name: 'browser_tabs', arguments: [] }), { code: -32602 });
  assert.equal(calls.length, 1, 'a malformed arguments envelope never reaches the connector');
});

async function offline(f, headers) {
  let status;
  // The relay sees a closed connector socket asynchronously; allow a loaded runner up to 5 s rather than 50 polls.
  for (const deadline = Date.now() + 5000; Date.now() < deadline;) { status=(await fetch(f.origin+'/mcp',{headers})).status; if(status===503) return; await new Promise(r=>setTimeout(r,10)); }
  assert.equal(status,503);
}

async function fixture(t, durable = false, { telemetry, trustedProxyHops=0, clock } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'kitsuvo-relay-'));
  let relay;
  // close() flushes the last write, including after a fixture restart.
  // Removing the directory first can race that flush or strand the server.
  t.after(async () => {
    try { await relay?.close(); }
    finally { await rm(directory, {recursive:true,force:true}); }
  });
  const stateFile = durable ? path.join(directory, 'state.json') : undefined;
  const reserve = createServer();
  await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${reserve.address().port}`;
  await new Promise(resolve => reserve.close(resolve));
  relay = createRelay({ origin, stateFile, telemetry, trustedProxyHops, clock });
  await new Promise(resolve => relay.http.listen(new URL(origin).port, '127.0.0.1', resolve));
  const post = (path, values) => fetch(origin + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(values) });
  async function browser(label, app = false, overrides = {}, connectorKey) {
    const events = new EventEmitter();
    const connection = connectBrowser({ origin, connectorKey, backend: {
      getServerCapabilities() { return app ? { resources: {} } : {}; },
      async listTools() { return { tools: [{ name: 'fixture', description: label, inputSchema: { type: 'object' }, ...(app ? { _meta: { ui: { resourceUri: 'ui://kitsuvo/browser.html' } } } : {}) }] }; },
      async callTool() { return { content: [{ type: 'text', text: label }] }; },
      async listResources() { return { resources: [{ uri: 'ui://kitsuvo/browser.html', name: 'browser', mimeType: 'text/html;profile=mcp-app' }] }; },
      async readResource({ uri }) { return { contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: `<p>${label}</p>` }] }; },
      ...overrides,
    }, onMessage: message => events.emit(message.type, message) });
    connection.socket.on('error', error => events.emit('error', error));
    await once(events, 'connected');
    return { ...connection, events };
  }
  async function client(metadata = {}) {
    const response = await fetch(origin + '/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Fixture client', redirect_uris: ['http://127.0.0.1/callback'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], ...metadata }) });
    assert.equal(response.status, 201);
    return response.json();
  }
  async function authorize(client, browser) {
    const verifier = randomBytes(32).toString('base64url');
    const params = new URLSearchParams({ client_id: client.client_id, response_type: 'code', redirect_uri: client.redirect_uris[0], code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', scope: 'browser', resource: origin + '/mcp', state: 'fixture-state' });
    const url = origin + '/authorize?' + params;
    const page = await fetch(url);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    const id = (await page.text()).match(/approve ([A-Za-z0-9_-]{43})/)[1];
    const reviewed = once(browser.events, 'review'); browser.review(id);
    const [review] = await reviewed;
    assert.equal(review.clientName, client.client_name);
    const approved = once(browser.events, 'approved'); browser.approve(id); await approved;
    const redirect = await fetch(url, { redirect: 'manual' });
    assert.equal(redirect.status, 302);
    const location = new URL(redirect.headers.get('location'));
    assert.equal(location.origin, new URL(client.redirect_uris[0]).origin);
    assert.equal(location.searchParams.get('state'), 'fixture-state');
    return { code: location.searchParams.get('code'), verifier, id, review };
  }
  const exchange = (client, auth, overrides = {}) => post('/token', { grant_type: 'authorization_code', client_id: client.client_id, redirect_uri: client.redirect_uris[0], code: auth.code, code_verifier: auth.verifier, resource: origin + '/mcp', ...overrides });
  return { get relay() { return relay; }, origin, post, browser, client, authorize, exchange, stateFile,
    async restart() { await relay.close(); relay = createRelay({origin, stateFile, telemetry, trustedProxyHops, clock}); await new Promise(resolve => relay.http.listen(new URL(origin).port, '127.0.0.1', resolve)); }
  };
}

test('remote control page is same-origin, script-only from self and never framed', async t => {
  const f = await fixture(t);
  const page = await fetch(f.origin + '/remote');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  const csp = page.headers.get('content-security-policy');
  for (const directive of ["default-src 'none'", "script-src 'self'", "connect-src 'self'", "img-src data:", "frame-ancestors 'none'", "form-action 'none'"]) assert.ok(csp.includes(directive), directive);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const html = await page.text();
  assert.ok(html.includes('src="/remote.js"') && !/<script>[^<]/.test(html) && !/https?:\/\//.test(html.replace(/<meta[^>]*>/g, '')));
  for (const [route, type] of [['/remote.js', /^text\/javascript/], ['/remote.css', /^text\/css/]]) {
    const asset = await fetch(f.origin + route);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), type);
  }
  // The page registers itself with its own address as the redirect.
  const registered = await fetch(f.origin + '/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Kitsuvo remote control', redirect_uris: [f.origin + '/remote'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
  assert.equal(registered.status, 201);
});

test('invalid WebSocket protocol messages are reported through injected telemetry', async t => {
  const reported = [];
  const f = await fixture(t, false, { telemetry: { captureException(error, context) { reported.push({ error, context }); } } });
  const socket = new WebSocket(f.origin.replace('http:', 'ws:') + '/connect');
  await once(socket, 'open');
  socket.send('{not json');
  await once(socket, 'close');
  assert.equal(reported.length, 1);
  assert.equal(reported[0].context.source, 'websocket-message');
  assert.ok(reported[0].error instanceof Error);
});

test('OAuth PKCE, resource binding, replay, rotation and revocation fail closed', { timeout: 20000 }, async t => {
  const f = await fixture(t), browser = await f.browser('owner'), client = await f.client(), other = await f.client();
  const unauthenticated = await fetch(f.origin + '/mcp', { method: 'POST' });
  assert.equal(unauthenticated.status, 401);
  assert.match(unauthenticated.headers.get('www-authenticate'), /resource_metadata/);
  const metadata = await (await fetch(f.origin + '/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(metadata.resource, f.origin + '/mcp');
  const auth = await f.authorize(client, browser);
  assert.equal((await f.exchange(client, auth, { code_verifier: randomBytes(32).toString('base64url') })).status, 400);
  assert.equal((await f.exchange(other, auth)).status, 400);
  assert.equal((await f.exchange(client, auth, { resource: 'https://other.invalid/mcp' })).status, 400);
  assert.equal((await f.exchange(client, auth, { redirect_uri: 'http://127.0.0.1/wrong' })).status, 400);
  const response = await f.exchange(client, auth); assert.equal(response.status, 200);
  const tokens = await response.json();
  // A spent code presented by another client is refused without revoking anything.
  assert.equal((await f.exchange(other, auth)).status, 400);
  const refresh = await f.post('/token', { grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token, resource: f.origin + '/mcp' });
  assert.equal(refresh.status, 200); const rotated = await refresh.json();
  assert.notEqual(rotated.refresh_token, tokens.refresh_token);
  assert.equal((await f.post('/token', { grant_type: 'refresh_token', client_id: other.client_id, refresh_token: tokens.refresh_token })).status, 400);
  assert.equal((await fetch(f.origin + '/userinfo', { headers: { Authorization: 'Bearer ' + tokens.access_token } })).status, 401);
  const user = await fetch(f.origin + '/userinfo', { headers: { Authorization: 'Bearer ' + rotated.access_token } });
  assert.equal(user.status, 200); assert.equal((await user.json()).email_verified, undefined);
  await f.post('/revoke', { client_id: client.client_id, token: rotated.refresh_token });
  assert.equal((await fetch(f.origin + '/userinfo', { headers: { Authorization: 'Bearer ' + rotated.access_token } })).status, 401);
});

test('MCP tools and App resources route only to the consenting browser; disconnect revokes access', { timeout: 20000 }, async t => {
  const f = await fixture(t), a = await f.browser('browser-a', true), b = await f.browser('browser-b', true);
  const clients = await Promise.all([f.client(), f.client()]);
  const auth = await Promise.all([f.authorize(clients[0], a), f.authorize(clients[1], b)]);
  const tokens = await Promise.all(clients.map(async (client, index) => (await f.exchange(client, auth[index])).json()));
  const sdk = await Promise.all(tokens.map(async token => {
    const client = new Client({ name: 'fixture', version: '1' });
    const transport = new StreamableHTTPClientTransport(new URL(f.origin + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + token.access_token } } });
    await client.connect(transport); t.after(() => client.close());
    assert.equal(client.getServerVersion().title, 'Kitsuvo');
    assert.equal(client.getServerVersion().version, cardVersion);
    assert.equal(client.getServerVersion().icons[0].mimeType, 'image/png');
    assert.match(client.getServerVersion().icons[0].src, /^data:image\/png;base64,iVBOR/);
    return client;
  }));
  assert.equal((await sdk[0].listTools()).tools[0].description, 'browser-a');
  assert.equal((await sdk[1].callTool({ name: 'fixture', arguments: {} })).content[0].text, 'browser-b');
  assert.deepEqual((await sdk[0].listTools()).tools[0]._meta.securitySchemes, [{ type: 'oauth2', scopes: ['browser'] }]);
  assert.equal((await sdk[0].listTools()).tools[0]._meta.ui.resourceUri, 'ui://kitsuvo/browser.html');
  assert.equal((await sdk[0].listResources()).resources[0].uri, 'ui://kitsuvo/browser.html');
  assert.equal((await sdk[0].readResource({ uri: 'ui://kitsuvo/browser.html' })).contents[0].text, '<p>browser-a</p>');
  assert.equal((await sdk[1].readResource({ uri: 'ui://kitsuvo/browser.html' })).contents[0].text, '<p>browser-b</p>');
  await assert.rejects(sdk[0].readResource({ uri: 'file:///private/config' }));
  const closed = once(a.socket, 'close'); a.socket.close(); await closed;
  // Client close fires before the relay necessarily processes the close frame.
  let disconnectedStatus;
  const deadline = Date.now() + 1000;
  do {
    disconnectedStatus = (await fetch(f.origin + '/userinfo', { headers: { Authorization: 'Bearer ' + tokens[0].access_token } })).status;
    if (disconnectedStatus !== 401) await new Promise(resolve => setTimeout(resolve, 10));
  } while (disconnectedStatus !== 401 && Date.now() < deadline);
  assert.equal(disconnectedStatus, 401);
  assert.equal((await sdk[1].listTools()).tools[0].description, 'browser-b');
  await assert.rejects(sdk[0].listResources());
});

test('connector App mode uses the fixed stdio bridge and preserves an isolated profile', () => {
  const config = browserTransportConfig({ KITSUVO_BINARY: 'C:/Program Files/Kitsuvo/kitsuvo.exe', KITSUVO_PROFILE_DIR: '/tmp/isolated-profile' }, true);
  assert.equal(config.command, process.execPath);
  assert.ok(config.args[0].endsWith('server.mjs'));
  assert.equal(config.args[1], '--stdio');
  assert.equal(config.env.KITSUVO_BINARY, 'C:/Program Files/Kitsuvo/kitsuvo.exe');
  assert.equal(config.env.KITSUVO_PROFILE_DIR, '/tmp/isolated-profile');
  assert.equal(config.env.KITSUVO_MCP_ISOLATED_ONLY, '1');
  assert.equal(browserTransportConfig({KITSUVO_MCP_ISOLATED_ONLY:'0'},false).env.KITSUVO_MCP_ISOLATED_ONLY,'1');
  assert.deepEqual(browserTransportConfig({}, false).args, ['mcp', '--separate-profile']);
});

test('unsafe relay URLs, redirects, hosts, origins and scopes are rejected', { timeout: 20000 }, async t => {
  assert.throws(() => createRelay({ origin: 'http://public.invalid' }));
  assert.throws(() => connectBrowser({ origin: 'https://user:secret@public.invalid', backend: {} }));
  const f = await fixture(t);
  assert.equal((await fetch(f.origin + '/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['http://public.invalid/callback'] }) })).status, 400);
  assert.equal((await fetch(f.origin + '/mcp', { headers: { Origin: 'https://other.invalid' } })).status, 403);
  const foreignHost = await new Promise((resolve, reject) => {
    const request = httpRequest(f.origin + '/mcp', { headers: { Host: 'other.invalid' } }, response => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject); request.end();
  });
  assert.equal(foreignHost, 403);
  const client = await f.client();
  const params = new URLSearchParams({ client_id: client.client_id, response_type: 'code', redirect_uri: client.redirect_uris[0], code_challenge: randomBytes(32).toString('base64url'), code_challenge_method: 'S256', scope: 'admin' });
  const denied = await fetch(f.origin + '/authorize?' + params, { redirect: 'manual' });
  assert.equal(denied.status, 302);
  assert.equal(new URL(denied.headers.get('location')).searchParams.get('error'), 'invalid_scope');
});

 test('public directory card exposes schemas, never browser state or authorization', async t => {
  const { origin } = await fixture(t);
  {
    const response = await fetch(origin + '/.well-known/mcp/server-card.json');
    assert.equal(response.status, 200);
    const card=await response.json();
    assert.equal(card.authentication.required, true);
    assert.deepEqual(card.authentication.schemes, ['oauth2']);
    assert.ok(card.tools.some(tool => tool.name === 'browser_snapshot'));
    assert.ok(card.tools.some(tool => tool.name === 'browser_run_script' && tool.annotations.readOnlyHint === false));
    assert.ok(card.tools.every(tool => typeof tool.name === 'string' && tool.inputSchema.type === 'object'
      && tool.inputSchema.additionalProperties === false));
    const tabs = card.tools.find(tool => tool.name === 'browser_tabs').inputSchema.properties;
    assert.equal(tabs.background.type, 'boolean');
    assert.equal(tabs.timeout_ms.type, 'integer');
    assert.deepEqual(Object.keys(card).sort(), ['authentication','serverInfo','tools']);
  }
  // server-card.json is the single version source for every relay surface.
  const health = await (await fetch(origin + '/health')).json();
  assert.equal(health.version, cardVersion);
  assert.equal(JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version, cardVersion);
 });

 test('Glama ownership proof is public metadata and absent without deployment configuration', async t => {
  const f = await fixture(t);
  const previous = process.env.KITSUVO_GLAMA_CLAIM;
  t.after(() => { if (previous === undefined) delete process.env.KITSUVO_GLAMA_CLAIM; else process.env.KITSUVO_GLAMA_CLAIM = previous; });
  delete process.env.KITSUVO_GLAMA_CLAIM;
  assert.equal((await fetch(f.origin + '/.well-known/glama.json')).status, 404);
  process.env.KITSUVO_GLAMA_CLAIM = 'glama_claim_publicOwnershipTest';
  const response = await fetch(f.origin + '/.well-known/glama.json');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { $schema: 'https://glama.ai/mcp/schemas/connector.json', claim: 'glama_claim_publicOwnershipTest' });
 });


test('headless selection reaches both native and MCP App transports', () => {
  const env = { KITSUVO_HEADLESS: '1', KITSUVO_BINARY: '/fixture/kitsuvo' };
  const native = browserTransportConfig(env);
  assert.deepEqual(native.args, ['mcp', '--separate-profile', '--headless']);
  assert.equal(native.env.KITSUVO_HEADLESS, '1');
  const app = browserTransportConfig(env, true);
  assert.ok(app.args.includes('--stdio'));
  assert.equal(app.env.KITSUVO_HEADLESS, '1');
  assert.deepEqual(browserTransportConfig({}).args, ['mcp', '--separate-profile']);
});

test('the terminal connector requests the isolated profile it discloses, like the HTTP bridge', () => {
  // `kitsuvo mcp` alone uses the normal signed-in profile; cloud access promises isolation.
  const current = 'Usage:\n  kitsuvo mcp [--separate-profile] [--headless]\n';
  assert.deepEqual(browserTransportConfig({}, false, current).args, ['mcp', '--separate-profile']);
  assert.deepEqual(nativeArguments(current, true), ['mcp', '--separate-profile', '--headless']);
  // Older builds isolated MCP by default and reject the later flag.
  const legacy = 'Usage:\n  --agent    Start agent mode with a separate profile\n  --headless\n';
  assert.deepEqual(browserTransportConfig({}, false, legacy).args, ['mcp']);
  assert.throws(() => nativeArguments('  --agent  separate profile\n', true), /headless/);
});

test('client deadlines expire in the relay queue and cannot dispatch a stale mutation', {timeout:10000}, async t => {
  const f = await fixture(t), effects = [];
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const began = new Promise(resolve => { started = resolve; });
  t.after(() => release());
  const browser = await f.browser('deadline-fixture', false, { async callTool(params) {
    effects.push(params.arguments.id);
    if (params.arguments.id === 0) { started(); await gate; }
    return { content: [{ type: 'text', text: 'done' }] };
  } });
  const registration = await f.client(), auth = await f.authorize(registration, browser);
  const token = await (await f.exchange(registration, auth)).json();
  const client = new Client({ name: 'deadline-fixture', version: '1' }); t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(f.origin + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + token.access_token } },
  }));
  const first = client.callTool({ name: 'fixture', arguments: { id: 0 } }); await began;
  const fallback = setTimeout(() => release(), 300); t.after(() => clearTimeout(fallback));
  // The SDK timeout is long enough that only the server-side deadline can
  // cause rejection. The second mutation must expire while the first is held.
  await assert.rejects(client.callTool({ name: 'fixture', arguments: { id: 1 }, _meta: { 'kitsuvo/deadlineMs': 20 } }), /deadline/i);
  assert.deepEqual(effects, [0]);
  release(); await first;
  await client.callTool({ name: 'fixture', arguments: { id: 2 } });
  assert.deepEqual(effects, [0, 2]);
});

test('relay cancellation reaches the backend and cancelled queued tools never run; catalogue is cached', {timeout:10000},async t=>{
  const f=await fixture(t), effects=[];
  let release, started, activeStarted, activeAborted, catalogues=0;
  const gate=new Promise(r=>release=r), began=new Promise(r=>started=r);
  const activeBegan=new Promise(r=>activeStarted=r), abortedBackend=new Promise(r=>activeAborted=r);
  const browser=await f.browser('cancel-fixture',false,{
    async listTools(){catalogues++;return {tools:[{name:'fixture',inputSchema:{type:'object',properties:{id:{type:'integer'}}}}]};},
    async callTool(params,_,options){
      const id=params.arguments.id;effects.push(id);
      if(id===0){started();await gate;}
      if(id===3){activeStarted();await new Promise((_,reject)=>options.signal.addEventListener('abort',()=>{activeAborted();reject(options.signal.reason);},{once:true}));}
      return {content:[{type:'text',text:String(id)}]};
    },
  });
  const registration=await f.client(), auth=await f.authorize(registration,browser);
  const token=await (await f.exchange(registration,auth)).json();
  const c=new Client({name:'cancellation-fixture',version:'1'});t.after(()=>c.close());
  await c.connect(new StreamableHTTPClientTransport(new URL(f.origin+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token.access_token}}}));
  const first=c.callTool({name:'fixture',arguments:{id:0}});await began;
  const queuedController=new AbortController();
  const queued=c.callTool({name:'fixture',arguments:{id:1}},undefined,{signal:queuedController.signal});
  const rejected=assert.rejects(queued);await new Promise(r=>setTimeout(r,30));queuedController.abort();await rejected;
  await new Promise(r=>setTimeout(r,30));release();await first;
  await c.callTool({name:'fixture',arguments:{id:2}});assert.deepEqual(effects,[0,2]);
  const activeController=new AbortController();
  const active=c.callTool({name:'fixture',arguments:{id:3}},undefined,{signal:activeController.signal});
  const activeRejected=assert.rejects(active);await activeBegan;activeController.abort();await activeRejected;await abortedBackend;
  await c.callTool({name:'fixture',arguments:{id:4}});
  assert.deepEqual(effects,[0,2,3,4]);assert.equal(catalogues,1);
});


for (const [invalidation, method] of [['revoke','tools/call'], ['rotate','tools/list'], ['expire','resources/read'], ['revoke','resources/list']]) {
test(`${invalidation} prevents queued ${method}; rotated credentials work in the same session`, {timeout:10000}, async t => {
  const clock = fakeClock(), f = await fixture(t, false, {clock}), effects = [];
  let release, started;
  const gate = new Promise(resolve => release = resolve), began = new Promise(resolve => started = resolve);
  t.after(() => release());
  const browser = await f.browser('revocation-fixture', true, {
    async callTool(params) {
      effects.push(params.arguments.id);
      if (params.arguments.id === 0) { started(); await gate; }
      return {content:[{type:'text',text:'completed'}]};
    },
  });
  const registration = await f.client();
  const token = await (await f.exchange(registration, await f.authorize(registration, browser))).json();
  const c = new Client({name:'revocation-fixture',version:'1'}); t.after(() => c.close());
  const transport = new StreamableHTTPClientTransport(new URL(f.origin+'/mcp'), {requestInit:{headers:{Authorization:'Bearer '+token.access_token}}});
  await c.connect(transport);
  const first = c.callTool({name:'fixture',arguments:{id:0}}); await began;
  const admitted = new Promise(resolve => f.relay.http.on('request', req => {
    if (req.headers['x-test-queued']) req.once('end', () => setImmediate(resolve));
  }));
  const call = (access, id, queued = false) => fetch(f.origin+'/mcp', {
    method:'POST', headers:{Authorization:'Bearer '+access, 'Content-Type':'application/json', Accept:'application/json, text/event-stream', 'mcp-session-id':transport.sessionId, ...(queued ? {'x-test-queued':'1'} : {})},
    body:JSON.stringify({jsonrpc:'2.0',id:100+id,method:queued ? method : 'tools/call',params:queued && method === 'resources/read' ? {uri:'ui://kitsuvo/browser.html'} : {name:'fixture',arguments:{id}}}),
  }).then(response => response.json());
  const queued = call(token.access_token, 1, true); await admitted;
  if (invalidation === 'expire') clock.advance(601000);
  else if (invalidation === 'rotate') assert.equal((await f.post('/token', {grant_type:'refresh_token',client_id:registration.client_id,refresh_token:token.refresh_token,resource:f.origin+'/mcp'})).status, 200);
  else assert.equal((await f.post('/revoke', {client_id:registration.client_id, token:token.refresh_token})).status, 200);
  release(); await first;
  const denied = await queued;
  assert.ok(denied.error, 'queued operation must fail after credential invalidation');
  assert.deepEqual(effects, [0]);

  const renewed = await (await f.exchange(registration, await f.authorize(registration, browser))).json();
  const rotated = await (await f.post('/token', {grant_type:'refresh_token',client_id:registration.client_id,refresh_token:renewed.refresh_token,resource:f.origin+'/mcp'})).json();
  assert.ok((await call(rotated.access_token, 2)).result);
  assert.deepEqual(effects, [0,2], 'a session uses each request credential, not its initialization token');
});
}

test('approved durable connector survives offline refresh, socket and relay restart without new authorization', {timeout:20000}, async t => {
  const f = await fixture(t, true), key = randomBytes(32).toString('base64url');
  let browser = await f.browser('original', true, {}, key);
  const registration = await f.client(), auth = await f.authorize(registration, browser);
  const token = await (await f.exchange(registration, auth)).json();
  const headers = { Authorization: 'Bearer ' + token.access_token };
  const subject = (await (await fetch(f.origin+'/userinfo', {headers})).json()).sub;
  const sdk = new Client({name:'restart-fixture',version:'1'}); t.after(() => sdk.close());
  await sdk.connect(new StreamableHTTPClientTransport(new URL(f.origin+'/mcp'),{requestInit:{headers}}));
  assert.equal((await sdk.callTool({name:'fixture',arguments:{}})).content[0].text, 'original');
  const closed = once(browser.socket, 'close'); browser.socket.close(); await closed;
  assert.equal((await fetch(f.origin+'/userinfo',{headers})).status,200);
  await offline(f,headers);
  browser = await f.browser('same-session-resumed',true,{},key);
  assert.equal((await sdk.callTool({name:'fixture',arguments:{}})).content[0].text,'same-session-resumed');
  const disconnectedAgain = once(browser.socket,'close'); browser.socket.close(); await disconnectedAgain;
  await offline(f,headers);
  const refresh = await f.post('/token',{grant_type:'refresh_token',client_id:registration.client_id,refresh_token:token.refresh_token});
  assert.equal(refresh.status,200); const rotated = await refresh.json();
  browser = await f.browser('resumed', true, {}, key);
  // Existing MCP session resolves the resumed socket, not a stale closure.
  const freshSdk = new Client({name:'resumed-fixture',version:'1'}); t.after(() => freshSdk.close());
  await freshSdk.connect(new StreamableHTTPClientTransport(new URL(f.origin+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+rotated.access_token}}}));
  assert.equal((await freshSdk.callTool({name:'fixture',arguments:{}})).content[0].text,'resumed');
  const second = randomBytes(32).toString('base64url');
  const foreign = await f.browser('other-identity', true, {}, second);
  assert.notEqual((await (await fetch(f.origin+'/userinfo',{headers:{Authorization:'Bearer '+rotated.access_token}})).json()).sub, undefined);
  const persisted = await readFile(f.stateFile,'utf8');
  for (const secret of [key,second,token.access_token,token.refresh_token,rotated.access_token,rotated.refresh_token]) assert.ok(!persisted.includes(secret));
  assert.equal((await stat(f.stateFile)).mode & 0o777, 0o600);
  await f.restart();
  const restoredHeaders = {Authorization:'Bearer '+rotated.access_token};
  assert.equal((await fetch(f.origin+'/userinfo',{headers:restoredHeaders})).status,200);
  assert.equal((await fetch(f.origin+'/mcp',{headers:restoredHeaders})).status,503);
  browser = await f.browser('after-relay-restart',true,{},key);
  assert.equal((await (await fetch(f.origin+'/userinfo',{headers:restoredHeaders})).json()).sub,subject);
  const restoredSdk = new Client({name:'restored-fixture',version:'1'}); t.after(() => restoredSdk.close());
  await restoredSdk.connect(new StreamableHTTPClientTransport(new URL(f.origin+'/mcp'),{requestInit:{headers:restoredHeaders}}));
  assert.equal((await restoredSdk.callTool({name:'fixture',arguments:{}})).content[0].text,'after-relay-restart');
  assert.equal((await f.post('/token',{grant_type:'refresh_token',client_id:registration.client_id,refresh_token:token.refresh_token})).status,400);
  const revoked = once(browser.events,'revoked'); browser.revoke(); await revoked;
  await f.restart();
  browser = await f.browser('revoked-connector',true,{},key);
  assert.equal((await fetch(f.origin+'/userinfo',{headers:restoredHeaders})).status,401);
  assert.equal((await f.post('/token',{grant_type:'refresh_token',client_id:registration.client_id,refresh_token:rotated.refresh_token})).status,400);
});

test('durable identity cannot replace an active connector; corrupt persisted grants fail closed', {timeout:10000}, async t => {
  const f = await fixture(t,true), key = randomBytes(32).toString('base64url');
  const browser = await f.browser('owner',false,{},key);
  const duplicate = connectBrowser({origin:f.origin,connectorKey:key,backend:{}});
  assert.match((await once(duplicate.socket,'error'))[0].message,/409/);
  const registration = await f.client(), auth = await f.authorize(registration,browser);
  const token = await (await f.exchange(registration,auth)).json();
  const other = await f.browser('wrong-key',false,{},randomBytes(32).toString('base64url'));
  const closed = once(browser.socket,'close'); browser.socket.close(); await closed;
  await offline(f,{Authorization:'Bearer '+token.access_token});
  await writeFile(f.stateFile,'{"version":1,"origin":"foreign"}');
  assert.throws(() => createRelay({origin:f.origin,stateFile:f.stateFile}),/Invalid relay/);
});


test('durable grants refresh after a month offline and expire after 90 days of inactivity', {timeout:10000}, async t => {
  const f=await fixture(t,true), key=randomBytes(32).toString('base64url');
  const browser=await f.browser('long-offline',false,{},key), registration=await f.client();
  const auth=await f.authorize(registration,browser), token=await (await f.exchange(registration,auth)).json();
  const closed=once(browser.socket,'close'); browser.socket.close(); await closed;
  await offline(f,{Authorization:'Bearer '+token.access_token});
  const original=Date.now, start=original(); t.after(()=>{Date.now=original;});
  Date.now=()=>start+31*86400000;
  await f.restart();
  assert.equal((await fetch(f.origin+'/userinfo',{headers:{Authorization:'Bearer '+token.access_token}})).status,401);
  const refreshed=await f.post('/token',{grant_type:'refresh_token',client_id:registration.client_id,refresh_token:token.refresh_token});
  assert.equal(refreshed.status,200); const rotated=await refreshed.json();
  Date.now=()=>start+122*86400000;
  await f.restart();
  assert.equal((await f.post('/token',{grant_type:'refresh_token',client_id:registration.client_id,refresh_token:rotated.refresh_token})).status,400);
});

test('connector revocation works offline, is identity-scoped and persists across restart', {timeout:10000}, async t => {
  const f=await fixture(t,true), keys=[randomBytes(32).toString('base64url'),randomBytes(32).toString('base64url')];
  const browsers=await Promise.all(keys.map((key,i)=>f.browser('owner-'+i,false,{},key)));
  const clients=await Promise.all([f.client(),f.client()]);
  const tokens=[];
  for(let i=0;i<2;i++) tokens.push(await (await f.exchange(clients[i],await f.authorize(clients[i],browsers[i]))).json());
  const closed=once(browsers[0].socket,'close'); browsers[0].socket.close(); await closed;
  assert.equal((await fetch(f.origin+'/connector/revoke',{method:'POST'})).status,403);
  assert.equal((await fetch(f.origin+'/connector/revoke',{method:'POST',headers:{'X-Kitsuvo-Connector-Key':randomBytes(32).toString('base64url')}})).status,404);
  assert.equal((await fetch(f.origin+'/connector/revoke',{method:'POST',headers:{'X-Kitsuvo-Connector-Key':keys[0]}})).status,200);
  await f.restart();
  assert.equal((await fetch(f.origin+'/userinfo',{headers:{Authorization:'Bearer '+tokens[0].access_token}})).status,401);
  assert.equal((await fetch(f.origin+'/userinfo',{headers:{Authorization:'Bearer '+tokens[1].access_token}})).status,200);
});

test('persistence failure denies authorization rather than silently losing revocation', {timeout:10000}, async t => {
  const f=await fixture(t,true), key=randomBytes(32).toString('base64url');
  const browser=await f.browser('storage-failure',false,{},key), registration=await f.client();
  const token=await (await f.exchange(registration,await f.authorize(registration,browser))).json();
  const directory=path.dirname(f.stateFile); await rm(directory,{recursive:true,force:true}); await writeFile(directory,'blocked');
  assert.equal((await fetch(f.origin+'/connector/revoke',{method:'POST',headers:{'X-Kitsuvo-Connector-Key':key}})).status,503);
  assert.equal((await fetch(f.origin+'/userinfo',{headers:{Authorization:'Bearer '+token.access_token}})).status,401);
  assert.throws(()=>createRelay({origin:f.origin,stateFile:f.stateFile}),/Invalid relay authorization store/);
});

test('failed upgrades and unapproved connectors reserve no durable identity records',async t=>{
 const f=await fixture(t,true);
 for(let i=0;i<3;i++){
  const status=await new Promise((resolve,reject)=>{
   const request=httpRequest(f.origin+'/connect',{headers:{Connection:'Upgrade',Upgrade:'websocket','Sec-WebSocket-Version':'13','Sec-WebSocket-Key':'invalid','X-Kitsuvo-Connector-Key':randomBytes(32).toString('base64url')}},response=>{response.resume();resolve(response.statusCode);});request.on('error',reject);request.end();
  });assert.equal(status,400);
 }
 assert.equal(JSON.parse(await readFile(f.stateFile,'utf8')).identities.length,0);
 const browser=await f.browser('pending',false,{},randomBytes(32).toString('base64url'));
 assert.equal(JSON.parse(await readFile(f.stateFile,'utf8')).identities.length,0);
 const client=await f.client(),auth=await f.authorize(client,browser);assert.equal((await f.exchange(client,auth)).status,200);
 assert.equal(JSON.parse(await readFile(f.stateFile,'utf8')).identities.length,1);
});

test('an approved connector can reconnect after anonymous enrollment exhausts its source budget',async t=>{
 const f=await fixture(t,true),key=randomBytes(32).toString('base64url'),browser=await f.browser('approved',false,{},key),client=await f.client();
 const auth=await f.authorize(client,browser);assert.equal((await f.exchange(client,auth)).status,200);
 const closed=once(browser.socket,'close');browser.socket.close();await closed;
 for(let i=0;i<21;i++)await new Promise((resolve,reject)=>{
  const request=httpRequest(f.origin+'/connect',{headers:{Connection:'Upgrade',Upgrade:'websocket','Sec-WebSocket-Version':'13','Sec-WebSocket-Key':'invalid'}},response=>{response.resume();resolve(response.statusCode);});request.on('error',reject);request.end();
 });
 const restored=await f.browser('restored',false,{},key);assert.equal(restored.socket.readyState,WebSocket.OPEN);
});

test('anonymous bucket capacity cannot exclude an approved reconnect from a fresh address',async t=>{
 const f=await fixture(t,true,{trustedProxyHops:1}),key=randomBytes(32).toString('base64url'),browser=await f.browser('approved',false,{},key),client=await f.client();
 assert.equal((await f.exchange(client,await f.authorize(client,browser))).status,200);
 const closed=once(browser.socket,'close');browser.socket.close();await closed;
 for(let i=0;i<500;i++)await new Promise((resolve,reject)=>{
  const request=httpRequest(f.origin+'/connect',{headers:{Connection:'Upgrade',Upgrade:'websocket','Sec-WebSocket-Version':'13','Sec-WebSocket-Key':'invalid','X-Forwarded-For':`198.18.${Math.floor(i/250)}.${i%250+1}`}},response=>{response.resume();resolve();});request.on('error',reject);request.end();
 });
 const restored=await f.browser('restored',false,{},key);assert.equal(restored.socket.readyState,WebSocket.OPEN);
});

test('restart removes legacy orphan identities while retaining approved grants',async t=>{
 const f=await fixture(t,true),key=randomBytes(32).toString('base64url'),browser=await f.browser('approved',false,{},key),client=await f.client();
 const token=await (await f.exchange(client,await f.authorize(client,browser))).json();
 const state=JSON.parse(await readFile(f.stateFile,'utf8'));state.identities.push(['f'.repeat(64),{browserId:randomBytes(32).toString('base64url'),expiresAt:Math.floor(Date.now()/1000)+86400}]);
 await writeFile(f.stateFile,JSON.stringify(state));await f.restart();
 const clean=JSON.parse(await readFile(f.stateFile,'utf8'));assert.equal(clean.identities.length,1);
 assert.equal((await fetch(f.origin+'/userinfo',{headers:{Authorization:'Bearer '+token.access_token}})).status,200);
});

test('authorization without a scope parameter defaults to browser scope', async t => {
  const f = await fixture(t);
  const client = await f.client();
  const params = new URLSearchParams({ client_id: client.client_id, response_type: 'code', redirect_uri: client.redirect_uris[0], code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', resource: f.origin + '/mcp' });
  const page = await fetch(f.origin + '/authorize?' + params, { redirect: 'manual' });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /approve [A-Za-z0-9_-]{43}/);
  const wrong = await fetch(f.origin + '/authorize?' + params + '&scope=admin', { redirect: 'manual' });
  assert.equal(new URL(wrong.headers.get('location')).searchParams.get('error'), 'invalid_scope');
});

test('malformed JSON bodies return a short 400 instead of a server error', async t => {
  const reported = [];
  const f = await fixture(t, false, { telemetry: { captureException(error) { reported.push(error); } } });
  const response = await fetch(f.origin + '/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' });
  assert.equal(response.status, 400);
  const body = await response.text();
  assert.doesNotMatch(body, /<html|at \w+ \(|node_modules/i);
  assert.equal(JSON.parse(body).error, 'invalid_request');
  assert.equal(reported.length, 0);
});

test('confidential client secret expiry matches the registration lifetime', async t => {
  const f = await fixture(t);
  const response = await fetch(f.origin + '/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Confidential', redirect_uris: ['https://example.com/callback'] }) });
  assert.equal(response.status, 201);
  const client = await response.json();
  assert.ok(client.client_secret);
  assert.equal(client.client_secret_expires_at - client.client_id_issued_at, 86400);
});

// Abuse helpers: every request can claim a forwarded source (trustedProxyHops: 1).
function sourced(f) {
  const json = { 'Content-Type': 'application/json' };
  const register = async ip => {
    const response = await fetch(f.origin + '/register', { method: 'POST', headers: { ...json, 'X-Forwarded-For': ip }, body: JSON.stringify({ client_name: 'Abuse', redirect_uris: ['http://127.0.0.1/cb'], token_endpoint_auth_method: 'none' }) });
    return { status: response.status, client: response.status === 201 ? await response.json() : undefined };
  };
  const authorize = async (client, ip, state = randomBytes(6).toString('hex')) => {
    const params = new URLSearchParams({ client_id: client.client_id, response_type: 'code', redirect_uri: 'http://127.0.0.1/cb', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', state });
    const response = await fetch(f.origin + '/authorize?' + params, { headers: { 'X-Forwarded-For': ip }, redirect: 'manual' });
    const text = await response.text();
    return { status: response.status, location: response.headers.get('location'), id: text.match(/approve ([A-Za-z0-9_-]{43})/)?.[1] };
  };
  const socket = (ip, key) => new Promise(resolve => {
    const ws = new WebSocket(f.origin.replace('http:', 'ws:') + '/connect', { headers: { 'X-Forwarded-For': ip, ...(key ? { 'X-Kitsuvo-Connector-Key': key } : {}) } });
    const events = new EventEmitter(), connected = once(events, 'connected');
    ws.on('message', data => { const message = JSON.parse(data); events.emit(message.type, message); });
    ws.once('open', () => resolve({ status: 101, ws, events, connected }));
    ws.once('unexpected-response', (_request, response) => resolve({ status: response.statusCode }));
  });
  // Opens a connector and approves one fresh client on it; resolves 'approved' or 'rejected'.
  const enroll = async (ip, key) => {
    const opened = await socket(ip, key);
    if (opened.status !== 101) return { ...opened, outcome: 'refused' };
    const { client } = await register(ip), { id } = await authorize(client, ip);
    const outcome = Promise.race([once(opened.events, 'approved').then(() => 'approved'), once(opened.events, 'rejected').then(() => 'rejected')]);
    opened.ws.send(JSON.stringify({ type: 'approve', id }));
    return { ...opened, outcome: await outcome };
  };
  return { register, authorize, socket, enroll };
}

test('anonymous self-approvals cannot exhaust capacity for installed connectors', { timeout: 30000 }, async t => {
  const f = await fixture(t, true, { trustedProxyHops: 1 }), abuse = sourced(f), key = randomBytes(32).toString('base64url');
  const installed = await abuse.enroll('10.0.0.1', key);
  assert.equal(installed.outcome, 'approved');
  const closed = once(installed.ws, 'close'); installed.ws.close(); await closed;
  const held = [];
  t.after(() => { for (const item of held) item.ws?.terminate(); });
  // One source holds at most a few temporary slots.
  for (let i = 0; i < limits.temporaryPerSource; i++) { const item = await abuse.enroll('10.1.0.1'); held.push(item); assert.equal(item.outcome, 'approved'); }
  const extra = await abuse.enroll('10.1.0.1'); held.push(extra); assert.equal(extra.outcome, 'rejected');
  extra.ws.terminate();
  // Many sources together can fill only the temporary budget.
  for (let i = 0; held.filter(item => item.outcome === 'approved').length < limits.temporaryConnectors; i++) {
    const item = await abuse.enroll(`10.2.${i}.1`); held.push(item); assert.equal(item.outcome, 'approved');
  }
  const overflow = await abuse.enroll('10.3.0.1'); held.push(overflow); assert.equal(overflow.outcome, 'rejected');
  overflow.ws.terminate();
  const back = await abuse.socket('10.0.0.1', key); held.push(back);
  assert.equal(back.status, 101);
  assert.equal((await back.connected)[0].durable, true);
});

test('installed connectors are capped per source, at reconnect and at approval', { timeout: 30000 }, async t => {
  const f = await fixture(t, true, { trustedProxyHops: 1 }), abuse = sourced(f), held = [];
  t.after(() => { for (const item of held) item.ws?.terminate(); });
  for (let i = 0; i < limits.installedPerSource; i++) {
    const item = await abuse.enroll('10.4.0.1', randomBytes(32).toString('base64url')); held.push(item); assert.equal(item.outcome, 'approved');
  }
  const extra = await abuse.enroll('10.4.0.1', randomBytes(32).toString('base64url')); held.push(extra);
  assert.equal(extra.outcome, 'rejected');
  assert.equal((await abuse.enroll('10.4.0.2', randomBytes(32).toString('base64url'))).outcome, 'approved');
});

test('pending connectors are capped per source and globally larger', { timeout: 10000 }, async t => {
  const f = await fixture(t, true, { trustedProxyHops: 1 }), abuse = sourced(f), held = [];
  t.after(() => { for (const item of held) item.ws?.terminate(); });
  for (let i = 0; i < limits.pendingPerSource; i++) { const item = await abuse.socket('10.5.0.1'); held.push(item); assert.equal(item.status, 101); }
  assert.equal((await abuse.socket('10.5.0.1')).status, 429);
  assert.equal((await abuse.socket('10.5.0.1', randomBytes(32).toString('base64url'))).status, 429);
  const other = await abuse.socket('10.5.0.2'); held.push(other); assert.equal(other.status, 101);
  assert.ok(limits.pendingConnectors > 20);
});

test('unapproved sockets may only send small messages; approval raises the limit', { timeout: 10000 }, async t => {
  const f = await fixture(t, false, { trustedProxyHops: 1 }), abuse = sourced(f);
  const pending = await abuse.socket('10.6.0.1');
  const closed = once(pending.ws, 'close');
  pending.ws.send(JSON.stringify({ type: 'review', id: 'x'.repeat(limits.pendingMessageBytes) }));
  assert.equal((await closed)[0], 1009);
  const approved = await abuse.enroll('10.6.0.2'); t.after(() => approved.ws.terminate());
  assert.equal(approved.outcome, 'approved');
  approved.ws.send(JSON.stringify({ type: 'result', id: 'unknown', result: { padding: 'x'.repeat(limits.pendingMessageBytes * 4) } }));
  approved.ws.send(JSON.stringify({ type: 'review', id: 'missing' }));
  await once(approved.events, 'rejected');
  assert.equal(approved.ws.readyState, WebSocket.OPEN);
});

test('one source cannot fill the client registry or pending approval requests', { timeout: 10000 }, async t => {
  const f = await fixture(t, false, { trustedProxyHops: 1 }), abuse = sourced(f), clients = [];
  for (let i = 0; i < limits.unapprovedClientsPerSource; i++) { const item = await abuse.register('10.7.0.1'); assert.equal(item.status, 201); clients.push(item.client); }
  const refused = await abuse.register('10.7.0.1');
  assert.equal(refused.status, 429);
  assert.equal((await abuse.register('10.7.0.2')).status, 201);
  for (let i = 0; i < limits.pendingRequestsPerSource; i++) assert.ok((await abuse.authorize(clients[i % clients.length], '10.7.0.3', 's' + i)).id);
  const blocked = await abuse.authorize(clients[0], '10.7.0.3', 'overflow');
  assert.equal(new URL(blocked.location).searchParams.get('error'), 'temporarily_unavailable');
  assert.ok((await abuse.authorize(clients[0], '10.7.0.4', 'other')).id);
});

test('grant caps evict a browser or client\'s own oldest grants instead of exhausting the store', { timeout: 30000 }, async t => {
  const f = await fixture(t), browser = await f.browser('greedy');
  const userinfo = token => fetch(f.origin + '/userinfo', { headers: { Authorization: 'Bearer ' + token } }).then(response => response.status);
  const mint = async client => (await f.exchange(client, await f.authorize(client, browser))).json();
  const single = await f.client(), grants = [];
  for (let i = 0; i < limits.grantsPerClient + 2; i++) grants.push(await mint(single));
  assert.deepEqual(await Promise.all(grants.map(grant => userinfo(grant.access_token))), [401, 401, 200, 200, 200, 200]);
  const all = [...grants.slice(2)];
  for (let i = 0; i < 2; i++) { const client = await f.client(); for (let j = 0; j < limits.grantsPerClient; j++) all.push(await mint(client)); }
  const statuses = await Promise.all(all.map(grant => userinfo(grant.access_token)));
  assert.equal(statuses.filter(status => status === 200).length, limits.grantsPerBrowser);
  assert.deepEqual(statuses.slice(-limits.grantsPerBrowser), Array(limits.grantsPerBrowser).fill(200));
  const other = await f.browser('other'), client = await f.client();
  assert.equal((await f.exchange(client, await f.authorize(client, other))).status, 200);
});

test('refreshing a grant at the per-client or per-browser cap keeps every other grant', { timeout: 30000 }, async t => {
  const f = await fixture(t), browser = await f.browser('full');
  const userinfo = token => fetch(f.origin + '/userinfo', { headers: { Authorization: 'Bearer ' + token } }).then(response => response.status);
  const mint = async client => (await f.exchange(client, await f.authorize(client, browser))).json();
  const refresh = async (client, grant) => (await f.post('/token', { grant_type: 'refresh_token', client_id: client.client_id, refresh_token: grant.refresh_token, resource: f.origin + '/mcp' })).json();
  const clients = [await f.client(), await f.client()], grants = [];
  for (const client of clients) for (let i = 0; i < limits.grantsPerClient; i++) grants.push({ client, tokens: await mint(client) });
  assert.equal(grants.length, limits.grantsPerBrowser);
  // Rotation renews an existing family; it must not count as a new grant.
  for (let round = 0; round < 2; round++) for (const grant of grants) grant.tokens = await refresh(grant.client, grant.tokens);
  assert.deepEqual(await Promise.all(grants.map(grant => userinfo(grant.tokens.access_token))), Array(limits.grantsPerBrowser).fill(200));
});

test('authorization code and refresh token replay revoke the grant family', { timeout: 20000 }, async t => {
  const f = await fixture(t), browser = await f.browser('replay'), client = await f.client();
  const userinfo = token => fetch(f.origin + '/userinfo', { headers: { Authorization: 'Bearer ' + token } }).then(response => response.status);
  const refresh = token => f.post('/token', { grant_type: 'refresh_token', client_id: client.client_id, refresh_token: token, resource: f.origin + '/mcp' });
  const auth = await f.authorize(client, browser);
  const first = await (await f.exchange(client, auth)).json();
  const rotated = await (await refresh(first.refresh_token)).json();
  const unrelated = await (await f.exchange(client, await f.authorize(client, browser))).json();
  assert.equal(await userinfo(rotated.access_token), 200);
  const replay = await f.exchange(client, auth);
  assert.equal(replay.status, 400);
  assert.equal(await userinfo(rotated.access_token), 401);
  assert.equal((await refresh(rotated.refresh_token)).status, 400);
  assert.equal(await userinfo(unrelated.access_token), 200);
  // A rotated refresh token presented again revokes its newest successor.
  const next = await (await refresh(unrelated.refresh_token)).json();
  assert.equal(await userinfo(next.access_token), 200);
  assert.equal((await refresh(unrelated.refresh_token)).status, 400);
  assert.equal(await userinfo(next.access_token), 401);
  assert.equal((await refresh(next.refresh_token)).status, 400);
});

test('invalid tools/call params are -32602 and local refusals are isError tool results', { timeout: 10000 }, async t => {
  const f = await fixture(t), browser = await f.browser('tools', false, { async callTool() { throw new Error('refused'); } }), client = await f.client();
  const token = await (await f.exchange(client, await f.authorize(client, browser))).json();
  const sdk = new Client({ name: 'tool-errors', version: '1' }); t.after(() => sdk.close());
  await sdk.connect(new StreamableHTTPClientTransport(new URL(f.origin + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + token.access_token } } }));
  for (const params of [{ name: 5 }, {}, { name: 'fixture', arguments: 'nope' }]) {
    await assert.rejects(sdk.request({ method: 'tools/call', params }, CallToolResultSchema), error => error.code === -32602);
  }
  const result = await sdk.callTool({ name: 'nope', arguments: {} });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, 'Browser request failed.');
});

test('a failed state write recovers on the next successful write', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'kitsuvo-store-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const parent = path.join(directory, 'state'), file = path.join(parent, 'state.json');
  const errors = []; t.mock.method(console, 'error', line => errors.push(line));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const store = durableStore(file, 'https://relay.example');
  await rm(parent, { recursive: true }); await writeFile(parent, 'blocked');
  await assert.rejects(store.save(), /unavailable/);
  assert.throws(() => store.check(), /unavailable/);
  // Node may emit its experimental MockTimers warning through console.error.
  // Require the store event without assuming it is the first captured log line.
  assert.match(errors.join('\n'), /"event":"state_write_failed"/);
  await rm(parent); await mkdir(parent);
  assert.throws(() => store.check(), /unavailable/, 'retries are throttled');
  t.mock.timers.tick(5000);
  // The retry runs in the background; authorization stays closed until it lands.
  assert.throws(() => store.check(), /unavailable/);
  await store.persist();
  store.check();
  await store.save();
  assert.match(errors.join('\n'), /"event":"state_write_recovered"/);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 1);
});

test('persist skips an unchanged authorization document; save and changes still write', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'kitsuvo-store-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'state.json');
  const store = durableStore(file, 'https://relay.example');
  const inode = async () => (await stat(file)).ino;
  const first = await inode();
  // Temporary connectors' grants are not part of the stored document.
  store.tokens.set('a'.repeat(64), { clientId: 'c'.repeat(43), browserId: 'b'.repeat(43), grantId: 'g'.repeat(43), kind: 'access', expiresAt: Math.floor(Date.now() / 1000) + 600 });
  await store.persist();
  assert.equal(await inode(), first, 'no rewrite for an identical document');
  store.identities.set('d'.repeat(64), { browserId: 'b'.repeat(43), expiresAt: Math.floor(Date.now() / 1000) + 600 });
  await store.persist();
  const second = await inode();
  assert.notEqual(second, first);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).tokens.length, 1);
  await store.save();
  assert.notEqual(await inode(), second, 'save() always writes');
});

test('client registrations are size-capped so a full registry still restarts', { timeout: 30000 }, async t => {
  const f = await fixture(t, true);
  const register = metadata => fetch(f.origin + '/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'x', redirect_uris: ['http://127.0.0.1/cb'], token_endpoint_auth_method: 'none', ...metadata }) });
  const large = await register({ software_statement: 'a'.repeat(limits.clientMetadataBytes) });
  assert.equal(large.status, 400);
  assert.equal((await large.json()).error, 'invalid_client_metadata');
  assert.equal((await register({ software_statement: 'a'.repeat(limits.clientMetadataBytes - 512) })).status, 201);
  // Worst case: every slot holds a maximal registration, plus the durable token store.
  assert.ok(500 * limits.clientMetadataBytes + limits.tokenRecords * 300 < 4 * 1024 * 1024);
  await f.restart();
  assert.equal((await register({})).status, 201);
});

test('one browser cannot exhaust global MCP session capacity; it evicts its own oldest', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const a = await f.browser('a'), b = await f.browser('b');
  const ca = await f.client(), cb = await f.client();
  const ta = await (await f.exchange(ca, await f.authorize(ca, a))).json();
  const tb = await (await f.exchange(cb, await f.authorize(cb, b))).json();
  const headers = token => ({ Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' });
  const init = async token => { const r = await fetch(f.origin + '/mcp', { method: 'POST', headers: headers(token), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'p', version: '1' } } }) }); await r.text(); return r; };
  const list = (token, id) => fetch(f.origin + '/mcp', { method: 'POST', headers: { ...headers(token), 'Mcp-Session-Id': id, 'Mcp-Protocol-Version': '2025-06-18' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) });
  const victim = (await init(tb.access_token)).headers.get('mcp-session-id');
  // Parallel initializations cannot overshoot the per-browser reservation either.
  const burst = await Promise.all(Array.from({ length: limits.sessionsPerBrowser + 8 }, () => init(ta.access_token)));
  assert.ok(burst.filter(r => r.status === 200).length >= limits.sessionsPerBrowser);
  const first = [];
  for (let i = 0; i < 520; i++) { const r = await init(ta.access_token); assert.equal(r.status, 200); first.push(r.headers.get('mcp-session-id')); }
  assert.equal((await list(ta.access_token, first[0])).status, 404, 'the oldest session of the same browser was evicted');
  assert.equal((await list(ta.access_token, first.at(-1))).status, 200);
  assert.equal((await list(tb.access_token, victim)).status, 200, 'another browser keeps its session');
  assert.equal((await init(tb.access_token)).status, 200);
});

test('failed state writes leave no private temporary files and startup removes crash leftovers', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'kitsuvo-store-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'state.json'), { readdir } = await import('node:fs/promises');
  t.mock.method(console, 'error', () => {});
  const leftover = path.join(directory, 'state.json.0b8c4a52-6f1e-4c2d-9a7b-3e5f6d7c8b9a');
  await writeFile(leftover, '{"partial":');
  await writeFile(path.join(directory, 'state.json.keep'), 'unrelated');
  const store = durableStore(file, 'https://relay.example');
  assert.deepEqual((await readdir(directory)).sort(), ['state.json', 'state.json.keep']);
  // Renaming over a directory fails after the temporary file was fully written.
  await rm(file); await mkdir(file); await writeFile(path.join(file, 'x'), '');
  for (let i = 0; i < 3; i++) await assert.rejects(store.save(), /unavailable/);
  assert.deepEqual((await readdir(directory)).sort(), ['state.json', 'state.json.keep']);
});

test('SIGTERM-style shutdown drains in-flight calls, refuses new work, asks connectors to reconnect and flushes state', { timeout: 20000 }, async t => {
  const f = await fixture(t, true), key = randomBytes(32).toString('base64url');
  let release, started; const gate = new Promise(r => release = r), began = new Promise(r => started = r);
  const browser = await f.browser('draining', false, { async callTool() { started(); await gate; return { content: [{ type: 'text', text: 'finished' }] }; } }, key);
  const registration = await f.client(), auth = await f.authorize(registration, browser);
  const token = await (await f.exchange(registration, auth)).json();
  const c = new Client({ name: 'drain-fixture', version: '1' }); t.after(() => c.close());
  await c.connect(new StreamableHTTPClientTransport(new URL(f.origin + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + token.access_token } } }));
  const inFlight = c.callTool({ name: 'fixture', arguments: {} }); await began;
  const closeCode = new Promise(resolve => browser.socket.once('close', code => resolve(code)));
  let done = false; const stopping = f.relay.shutdown({ graceMs: 5000 }).then(() => { done = true; });
  await new Promise(r => setTimeout(r, 50));
  const fresh = await fetch(f.origin + '/health').then(r => r.status, () => 'refused');
  assert.ok(fresh === 503 || fresh === 'refused', `new work is not accepted while draining (${fresh})`);
  assert.equal(done, false, 'shutdown waits for the in-flight call');
  release();
  assert.equal((await inFlight).content[0].text, 'finished', 'the in-flight call completes');
  await stopping;
  assert.equal(await closeCode, 1012, 'connectors are told the relay is restarting');
  const state = JSON.parse(await readFile(f.stateFile, 'utf8'));
  assert.ok(state.tokens.some(([, item]) => item.clientId === registration.client_id), 'the durable grant was flushed');
});

test('shutdown is bounded: a call that never finishes cannot hold the relay past its grace period', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  let started; const began = new Promise(r => started = r);
  const browser = await f.browser('stuck', false, { async callTool() { started(); return new Promise(() => {}); } });
  const registration = await f.client(), token = await (await f.exchange(registration, await f.authorize(registration, browser))).json();
  const c = new Client({ name: 'stuck-fixture', version: '1' }); t.after(() => c.close());
  await c.connect(new StreamableHTTPClientTransport(new URL(f.origin + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + token.access_token } } }));
  const stuck = c.callTool({ name: 'fixture', arguments: {} }).catch(() => 'failed'); await began;
  const begin = performance.now(); await f.relay.shutdown({ graceMs: 300, socketMs: 300 });
  assert.ok(performance.now() - begin < 3000);
  assert.equal(await stuck, 'failed');
});

test(process.platform === 'win32' ? 'the relay process is forcibly terminated by SIGTERM on Windows' : 'the relay process exits cleanly on SIGTERM after draining', { timeout: 30000 }, async t => {
  const { spawn } = await import('node:child_process');
  const reserve = createServer(); await new Promise(r => reserve.listen(0, '127.0.0.1', r)); const port = reserve.address().port; await new Promise(r => reserve.close(r));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server.mjs', import.meta.url))], { env: { ...process.env, PORT: String(port), KITSUVO_CLOUD_ORIGIN: `http://127.0.0.1:${port}`, KITSUVO_SHUTDOWN_GRACE_MS: '500', KITSUVO_CLOUD_STATE_FILE: '', POSTHOG_API_KEY: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '', status, launchError;
  child.stdout.on('data', d => { out = (out + d).slice(-8192); });
  child.stderr.on('data', d => { err = (err + d).slice(-8192); });
  child.on('error', error => { launchError = error.message; });
  // Register before startup/termination so early exits and stdio closure are observed.
  const closed = new Promise(resolve => child.once('close', (code, signal) => { status = { code, signal }; resolve([code, signal]); }));
  const diagnostic = () => JSON.stringify({ status, launchError, stdout: out, stderr: err });
  const bounded = async (promise, ms, stage) => {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${stage} timed out: ${diagnostic()}`)), ms); })]);
    } finally { clearTimeout(timer); }
  };
  t.after(async () => {
    if (!status) {
      assert.equal(child.kill('SIGKILL'), true, diagnostic());
      await bounded(closed, 2000, 'cleanup');
    }
  });
  // Keep the event-driven startup and cold-runner allowance from the newer main fix;
  // do not restore the old five-second startup poll or lose early-exit stderr.
  const listening = new Promise((resolve, reject) => {
    child.stdout.on('data', () => { if (/"event":"listening"/.test(out)) resolve(); });
    child.once('error', error => reject(new Error(`launch failed: ${error.message}; ${diagnostic()}`)));
    child.once('close', () => reject(new Error(`closed before startup completed: ${diagnostic()}`)));
  });
  await bounded(listening, 20000, 'startup');
  assert.equal(child.kill('SIGTERM'), true, diagnostic());
  const [code, signal] = await bounded(closed, 5000, 'termination');
  t.diagnostic(`relay subprocess ${diagnostic()}`);
  if (process.platform === 'win32') {
    assert.equal(code, null, diagnostic());
    assert.equal(signal, 'SIGTERM', diagnostic());
    assert.doesNotMatch(out, /"event":"(?:draining|stopped)"/);
  } else {
    assert.equal(code, 0, diagnostic());
    assert.equal(signal, null, diagnostic());
    assert.match(out, /"event":"draining"/);
    assert.match(out, /"event":"stopped"/);
  }
});

test('relay responses carry anti-framing and no-sniff headers; the approval page declares its language', async t => {
  const f = await fixture(t), registration = await f.client();
  const params = new URLSearchParams({ client_id: registration.client_id, response_type: 'code', redirect_uri: registration.redirect_uris[0], code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', scope: 'browser', resource: f.origin + '/mcp' });
  const page = await fetch(f.origin + '/authorize?' + params);
  assert.equal(page.status, 200); assert.match(page.headers.get('content-type'), /^text\/plain; charset=utf-8/); assert.equal(page.headers.get('content-language'), 'en');
  for (const response of [page, await fetch(f.origin + '/health'), await fetch(f.origin + '/nowhere'), await fetch(f.origin + '/register', { headers: { Origin: 'https://evil.example' } })]) {
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  }
});

test('a wall-clock jump while running neither expires live tokens nor prunes persisted grants', { timeout: 10000 }, async t => {
  const f = await fixture(t, true), key = randomBytes(32).toString('base64url');
  const browser = await f.browser('clock', false, {}, key);
  const registration = await f.client(), token = await (await f.exchange(registration, await f.authorize(registration, browser))).json();
  const original = Date.now, start = original(); t.after(() => { Date.now = original; });
  Date.now = () => start + 200 * 86400000;
  const headers = { Authorization: 'Bearer ' + token.access_token };
  assert.equal((await fetch(f.origin + '/userinfo', { headers })).status, 200, 'a forward step does not expire the access token');
  const refreshed = await f.post('/token', { grant_type: 'refresh_token', client_id: registration.client_id, refresh_token: token.refresh_token });
  assert.equal(refreshed.status, 200, 'nor the refresh token');
  Date.now = () => start - 86400000;
  const state = JSON.parse(await readFile(f.stateFile, 'utf8'));
  assert.ok(state.tokens.length >= 2 && state.identities.length === 1, 'persisted grants survive');
  const later = await refreshed.json(); browser.socket.close();
  assert.ok(later.expires_in > 0 && later.expires_in <= 600, 'lifetimes are relative, so client clock skew cannot misread them');
});

test('a reconnect storm from one approved connector is budgeted and never disturbs another browser', { timeout: 60000 }, async t => {
  const f = await fixture(t, true), key = randomBytes(32).toString('base64url');
  const steady = await f.browser('steady'), stormy = await f.browser('stormy', false, {}, key);
  const cs = await f.client(), cy = await f.client();
  const ts = await (await f.exchange(cs, await f.authorize(cs, steady))).json();
  assert.equal((await f.exchange(cy, await f.authorize(cy, stormy))).status, 200);
  const sdk = new Client({ name: 'steady-fixture', version: '1' }); t.after(() => sdk.close());
  await sdk.connect(new StreamableHTTPClientTransport(new URL(f.origin + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + ts.access_token } } }));
  let closed = once(stormy.socket, 'close'); stormy.socket.close(); await closed;
  const url = f.origin.replace('http:', 'ws:') + '/connect';
  let accepted = 0, refused;
  for (let i = 0; i < 200 && !refused; i++) {
    const socket = new WebSocket(url, { headers: { 'X-Kitsuvo-Connector-Key': key } });
    const outcome = await new Promise(resolve => { socket.once('open', () => resolve('open')); socket.once('unexpected-response', (_req, res) => resolve(res.statusCode)); socket.once('error', () => resolve('error')); });
    if (outcome === 'open') { accepted++; closed = once(socket, 'close'); socket.close(); await closed; } else refused = outcome;
  }
  assert.equal(refused, 429, 'a tight reconnect loop is throttled');
  assert.ok(accepted >= 100 && accepted <= 120, `reconnect budget (${accepted})`);
  assert.equal((await sdk.callTool({ name: 'fixture', arguments: {} })).content[0].text, 'steady', 'other browsers keep working');
});

// A controllable clock: `advance` moves both wall and monotonic time.
// Compressed time would trip the SDK's real-time per-address /token rate limit,
// so each simulated refresh arrives from its own forwarded address.
let refreshAddress = 0;
const refreshFrom = (f, registration, token) => fetch(f.origin + '/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': `10.9.${(++refreshAddress >> 8) & 255}.${refreshAddress & 255}` }, body: new URLSearchParams({ grant_type: 'refresh_token', client_id: registration.client_id, refresh_token: token.refresh_token }) });
function fakeClock() {
  const start = Date.now(); let offset = 0;
  return { wall: () => start + offset, monotonic: () => offset, advance: ms => { offset += ms; } };
}

test('a temporary connector can refresh every few minutes for over 24 hours; idle tokens still expire', { timeout: 30000 }, async t => {
  const clock = fakeClock(), f = await fixture(t, false, { clock, trustedProxyHops: 1 });
  const browser = await f.browser('long-lived');
  const registration = await f.client();
  let token = await (await f.exchange(registration, await f.authorize(registration, browser))).json();
  const refresh = () => refreshFrom(f, registration, token);
  // 9-minute cycles (inside the 10-minute access lifetime) for 30 hours.
  for (let minute = 0; minute < 30 * 60; minute += 9) {
    clock.advance(9 * 60000);
    assert.equal((await fetch(f.origin + '/userinfo', { headers: { Authorization: 'Bearer ' + token.access_token } })).status, 200, `access still valid at minute ${minute + 9}`);
    const response = await refresh(); assert.equal(response.status, 200, `refresh at minute ${minute + 9}`);
    token = await response.json();
  }
  clock.advance(11 * 60000);
  assert.equal((await fetch(f.origin + '/userinfo', { headers: { Authorization: 'Bearer ' + token.access_token } })).status, 401, 'an unrefreshed access token expires after 10 minutes');
  const renewed = await refresh(); assert.equal(renewed.status, 200, 'its refresh token is still good');
  token = await renewed.json();
  clock.advance(25 * 3600000);
  assert.equal((await refresh()).status, 400, 'a temporary refresh token expires after a day idle');
  browser.socket.close();
});

test('an installed connector keeps refreshing across 100 days and a relay restart mid-session, then expires after 90 idle days', { timeout: 30000 }, async t => {
  const clock = fakeClock(), f = await fixture(t, true, { clock, trustedProxyHops: 1 }), key = randomBytes(32).toString('base64url');
  let browser = await f.browser('installed', false, {}, key);
  const registration = await f.client();
  let token = await (await f.exchange(registration, await f.authorize(registration, browser))).json();
  const refresh = () => refreshFrom(f, registration, token);
  for (let day = 1; day <= 100; day++) {
    clock.advance(86400000);
    const response = await refresh(); assert.equal(response.status, 200, `refresh on day ${day}`);
    token = await response.json();
    if (day === 50) {
      // A Fly machine restart mid-session: the connector drops and comes back.
      const closed = once(browser.socket, 'close');
      await f.restart();
      await closed;
      browser = await f.browser('installed-after-restart', false, {}, key);
      assert.equal((await fetch(f.origin + '/userinfo', { headers: { Authorization: 'Bearer ' + token.access_token } })).status, 200, 'the access token issued before the restart still works');
    }
  }
  const closed = once(browser.socket, 'close'); browser.socket.close(); await closed;
  clock.advance(91 * 86400000);
  await f.restart();
  assert.equal((await refresh()).status, 400, '90 days without a refresh ends the grant');
});

test('two concurrent exchanges of one authorization code issue at most one usable grant', { timeout: 10000 }, async t => {
  const f = await fixture(t, true), key = randomBytes(32).toString('base64url');
  const browser = await f.browser('race', false, {}, key);
  const registration = await f.client(), auth = await f.authorize(registration, browser);
  const responses = await Promise.all([f.exchange(registration, auth), f.exchange(registration, auth)]);
  const statuses = responses.map(r => r.status).sort();
  assert.deepEqual(statuses, [200, 400]);
  const issued = await responses.find(r => r.status === 200).json();
  assert.equal((await fetch(f.origin + '/userinfo', { headers: { Authorization: 'Bearer ' + issued.access_token } })).status, 401, 'the replay revoked what the first exchange issued');
  browser.socket.close();
});

test('connector revocation is on disk when it is acknowledged', { timeout: 10000 }, async t => {
  const f = await fixture(t, true), key = randomBytes(32).toString('base64url');
  const browser = await f.browser('durable-revoke', false, {}, key);
  const registration = await f.client();
  await (await f.exchange(registration, await f.authorize(registration, browser))).json();
  assert.ok(JSON.parse(await readFile(f.stateFile, 'utf8')).tokens.length >= 2);
  const revoked = once(browser.events, 'revoked'); browser.revoke(); await revoked;
  assert.deepEqual(JSON.parse(await readFile(f.stateFile, 'utf8')).tokens, [], 'the WebSocket acknowledgement follows the durable write');
  browser.socket.close();
});

test('the relay is deployed as exactly one machine because its authorization state is a single local file', async () => {
  // Fly volumes attach to one machine. A second machine would get its own empty
  // volume: tokens issued by one would be unknown to the other and a revocation
  // on one would not reach the other. The deployment must stay single-instance.
  const config = await readFile(new URL('../fly.toml', import.meta.url), 'utf8');
  assert.match(config, /^\s*min_machines_running\s*=\s*1\s*$/m);
  assert.match(config, /^\s*destination\s*=\s*"\/data"\s*$/m);
  assert.match(config, /KITSUVO_CLOUD_STATE_FILE\s*=\s*"\/data\//);
  assert.match(config, /single machine/i, 'fly.toml documents the single-instance requirement');
  assert.doesNotMatch(config, /^\s*(min_machines_running|count)\s*=\s*([2-9]|\d{2,})/m);
});

test('remote terminal HTTP channel requires its own host approval, Origin, token and session ownership', async t => {
  const f = await fixture(t), browser = await f.browser('terminal host'), page = { redirect_uris: [f.origin + '/remote'] };
  const client = await f.client(page), other = await f.client(page), assistant = await f.client({ client_name: 'Kitsuvo remote control' });
  t.after(() => browser.socket.close());
  const access = await (await f.exchange(client, await f.authorize(client, browser))).json();
  const otherAccess = await (await f.exchange(other, await f.authorize(other, browser))).json();
  const assistantAccess = await (await f.exchange(assistant, await f.authorize(assistant, browser))).json();
  const terminal = (body, token = access.access_token, origin = f.origin) => fetch(f.origin + '/remote/terminal', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(body) });
  assert.equal((await terminal({ action: 'request' }, '')).status, 401);
  assert.equal((await terminal({ action: 'request' }, access.access_token, '')).status, 403);
  assert.equal((await terminal({ action: 'request' }, access.access_token, 'https://evil.example')).status, 403);
  assert.equal((await terminal({ action: 'request' })).status, 409, 'legacy browser connectors cannot expose a shell');
  const calls = []; let approved = false;
  browser.events.on('terminal', msg => {
    calls.push(msg.params);
    browser.socket.send(JSON.stringify({ type: 'result', id: msg.id, result: { session: msg.params.session,
      state: msg.params.action === 'stop' ? 'closed' : approved ? 'running' : 'pending',
      data: msg.params.action === 'poll' && approved ? Buffer.from('terminal-output').toString('base64') : '' } }));
  });
  browser.socket.send(JSON.stringify({ type: 'capabilities', terminal: true, computer: '<b>My computer</b>' }));
  let info;
  for (let n = 0; n < 20; n++) {
    info = await (await fetch(f.origin + '/remote/computer', { headers: { Authorization: `Bearer ${access.access_token}` } })).json();
    if (info.terminal) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(info.name, '<b>My computer</b>'); assert.equal(info.terminal, true);
  assert.match(info.device, /^Kitsuvo remote control · [0-9a-f]{6}$/);
  // Any other approved client, even one named like the page, is never offered a
  // terminal, and its forged Origin header does not make it the page.
  const assistantInfo = await (await fetch(f.origin + '/remote/computer', { headers: { Authorization: `Bearer ${assistantAccess.access_token}` } })).json();
  assert.equal(assistantInfo.terminal, false); assert.equal(assistantInfo.device, undefined);
  const forged = await terminal({ action: 'request' }, assistantAccess.access_token);
  assert.equal(forged.status, 403); assert.match((await forged.json()).error, /only from the Kitsuvo remote control page/);
  assert.equal(calls.length, 0, 'a non-page client never reaches the host');
  const requested = await terminal({ action: 'request' }); assert.equal(requested.status, 200);
  const pending = await requested.json(); assert.equal(pending.state, 'pending');
  assert.equal(calls[0].client, info.device, 'the host sees the relay-derived label the page shows, never a client-chosen name');
  const otherInfo = await (await fetch(f.origin + '/remote/computer', { headers: { Authorization: `Bearer ${otherAccess.access_token}` } })).json();
  assert.notEqual(otherInfo.device, info.device, 'each linked page has its own fingerprint');
  assert.equal((await terminal({ action: 'poll', session: pending.session }, otherAccess.access_token)).status, 404);
  assert.equal((await terminal({ action: 'input', session: pending.session, data: 'é'.repeat(4097) })).status, 400);
  approved = true;
  const output = await (await terminal({ action: 'poll', session: pending.session })).json();
  assert.equal(output.state, 'running'); assert.equal(Buffer.from(output.data, 'base64').toString(), 'terminal-output');
  await f.post('/revoke', { client_id: client.client_id, token: access.refresh_token });
  for (let n = 0; n < 20 && calls.at(-1)?.action !== 'stop'; n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(calls.at(-1).action, 'stop');
  assert.equal((await terminal({ action: 'poll', session: pending.session })).status, 401);
});

 test('remote native and App children cannot inherit a normal-profile target scope', () => {
  for (const app of [false,true]) {
    const config=browserTransportConfig({KITSUVO_BINARY:'/kitsuvo',KITSUVO_MCP_SCOPE:'normal'},app);
    assert.equal(config.env.KITSUVO_MCP_SCOPE,'isolated');
  }
 });

test('link review carries relay-observed provenance and the authorize page warns against forwarded codes', { timeout: 10000 }, async t => {
  const clock = fakeClock(), f = await fixture(t, false, { clock, trustedProxyHops: 1 }), browser = await f.browser('provenance');
  t.after(() => browser.socket.close());
  const assistant = await f.client({ client_name: 'Claude' }), page = await f.client({ client_name: 'Kitsuvo remote control', redirect_uris: [f.origin + '/remote'] });
  const local = await f.authorize(assistant, browser);
  assert.equal(local.review.sameNetwork, true, 'opened from the connector\'s network');
  assert.equal(local.review.remotePage, false);
  assert.ok(Number.isInteger(local.review.ageSeconds) && local.review.ageSeconds >= 0 && local.review.ageSeconds < 5);
  assert.equal((await f.authorize(page, browser)).review.remotePage, true, 'only a client whose sole redirect is the relay page');
  // A sign-in page opened elsewhere (a phisher's computer), reviewed minutes later.
  const params = new URLSearchParams({ client_id: assistant.client_id, response_type: 'code', redirect_uri: assistant.redirect_uris[0], code_challenge: createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url'), code_challenge_method: 'S256', scope: 'browser', resource: f.origin + '/mcp' });
  const text = await (await fetch(f.origin + '/authorize?' + params, { headers: { 'X-Forwarded-For': '203.0.113.9' } })).text();
  assert.match(text, /Client \(name chosen by the app\): "Claude"/);
  assert.match(text, /Only continue if you opened this sign-in page yourself in the last few minutes\. Never paste a code someone sent you/);
  clock.advance(240000);
  const reviewed = once(browser.events, 'review'); browser.review(text.match(/approve ([A-Za-z0-9_-]{43})/)[1]);
  const [remote] = await reviewed;
  assert.equal(remote.sameNetwork, false, 'another network is reported');
  assert.ok(remote.ageSeconds >= 240 && remote.ageSeconds < 245, 'age comes from the relay clock');
  // A dual-stack home can open the page over IPv6 while the connector uses IPv4:
  // different address families prove nothing, so the network is unknown.
  params.set('state', 'dual-stack');
  const v6 = await (await fetch(f.origin + '/authorize?' + params, { headers: { 'X-Forwarded-For': '2001:db8:1:2::9' } })).text();
  const dual = once(browser.events, 'review'); browser.review(v6.match(/approve ([A-Za-z0-9_-]{43})/)[1]);
  assert.equal((await dual)[0].sameNetwork, null, 'an IPv4/IPv6 mismatch is not reported as another network');
});

test('remote control page grants last 12 hours from approval and rotation never extends them', { timeout: 20000 }, async t => {
  const clock = fakeClock(), f = await fixture(t, false, { clock, trustedProxyHops: 1 }), browser = await f.browser('remote page');
  t.after(() => browser.socket.close());
  const page = await f.client({ client_name: 'Kitsuvo remote control', redirect_uris: [f.origin + '/remote'] }), assistant = await f.client();
  let token = await (await f.exchange(page, await f.authorize(page, browser))).json();
  let other = await (await f.exchange(assistant, await f.authorize(assistant, browser))).json();
  assert.equal(token.expires_in, 600);
  for (const hours of [4, 4, 3.9]) {
    clock.advance(hours * 3600000);
    const response = await refreshFrom(f, page, token); assert.equal(response.status, 200, `rotation inside the window after ${hours} more hours`);
    token = await response.json();
    other = await (await refreshFrom(f, assistant, other)).json();
  }
  clock.advance(0.05 * 3600000); // 11.95 h: the access token is capped at the family deadline.
  const last = await refreshFrom(f, page, token); assert.equal(last.status, 200);
  token = await last.json();
  assert.ok(token.expires_in <= 180 && token.expires_in > 0, 'access never outlives the 12-hour deadline');
  clock.advance(181000);
  assert.equal((await fetch(f.origin + '/userinfo', { headers: { Authorization: 'Bearer ' + token.access_token } })).status, 401);
  assert.equal((await refreshFrom(f, page, token)).status, 400, 'the page link ends 12 hours after approval');
  assert.equal((await refreshFrom(f, assistant, other)).status, 200, 'other clients keep their normal lifetime');
});

test('the per-client grant cap counts only one browser, so other users cannot evict a public client\'s grant', { timeout: 30000 }, async t => {
  const f = await fixture(t), victim = await f.browser('victim'), attacker = await f.browser('attacker');
  t.after(() => { victim.socket.close(); attacker.socket.close(); });
  const userinfo = token => fetch(f.origin + '/userinfo', { headers: { Authorization: 'Bearer ' + token } }).then(response => response.status);
  const shared = await f.client();
  const own = await (await f.exchange(shared, await f.authorize(shared, victim))).json();
  const flood = [];
  for (let i = 0; i < limits.grantsPerClient + 1; i++) flood.push(await (await f.exchange(shared, await f.authorize(shared, attacker))).json());
  assert.equal(await userinfo(own.access_token), 200, 'grants of the same client on another browser never evict the victim\'s');
  assert.deepEqual(await Promise.all(flood.map(grant => userinfo(grant.access_token))), [401, 200, 200, 200, 200], 'the cap still applies within one browser');
});

test('reusing a refresh token rotated three generations ago revokes the family; legacy unprefixed tokens still refresh', { timeout: 20000 }, async t => {
  const f = await fixture(t, true), key = randomBytes(32).toString('base64url');
  let browser = await f.browser('generations', false, {}, key);
  const client = await f.client();
  const refresh = token => f.post('/token', { grant_type: 'refresh_token', client_id: client.client_id, refresh_token: token, resource: f.origin + '/mcp' });
  const userinfo = token => fetch(f.origin + '/userinfo', { headers: { Authorization: 'Bearer ' + token } }).then(response => response.status);
  const first = await (await f.exchange(client, await f.authorize(client, browser))).json();
  assert.match(first.refresh_token, /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/, 'refresh tokens name their grant family');
  let current = first;
  for (let i = 0; i < 3; i++) current = await (await refresh(current.refresh_token)).json();
  assert.equal(await userinfo(current.access_token), 200);
  const reuse = await refresh(first.refresh_token);
  assert.equal(reuse.status, 400); assert.match((await reuse.json()).error_description, /reuse detected/);
  assert.equal(await userinfo(current.access_token), 401, 'the thief\'s newest generation is revoked too');
  assert.equal((await refresh(current.refresh_token)).status, 400);
  // A refresh token issued before family prefixes (an unprefixed secret) keeps working.
  const grant = await (await f.exchange(client, await f.authorize(client, browser))).json();
  const closed = once(browser.socket, 'close'); browser.socket.close(); await closed;
  await f.relay.close();
  const state = JSON.parse(await readFile(f.stateFile, 'utf8')), legacy = randomBytes(32).toString('base64url');
  const live = state.tokens.find(([hash]) => hash === createHash('sha256').update(grant.refresh_token).digest('hex'))[1];
  state.tokens = state.tokens.filter(([, item]) => item.grantId !== live.grantId);
  state.tokens.push([createHash('sha256').update(legacy).digest('hex'), live]);
  await writeFile(f.stateFile, JSON.stringify(state));
  // A fresh relay loads the edited store (f.restart would first flush the closed one over it).
  const relay = createRelay({ origin: f.origin, stateFile: f.stateFile }); t.after(() => relay.close());
  await new Promise(resolve => relay.http.listen(new URL(f.origin).port, '127.0.0.1', resolve));
  browser = await f.browser('generations', false, {}, key); t.after(() => browser.socket.close());
  const upgraded = await refresh(legacy); assert.equal(upgraded.status, 200, 'a legacy refresh token is still accepted');
  const next = await upgraded.json();
  assert.match(next.refresh_token, /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/);
  const after = await (await refresh(next.refresh_token)).json();
  assert.equal((await refresh(legacy)).status, 400, 'reusing the legacy token is still detected after later rotations');
  assert.equal(await userinfo(after.access_token), 401);
});

test('revoking a rotated-away refresh token ends its family\'s newest generation, but only for its own client', { timeout: 20000 }, async t => {
  const f = await fixture(t), browser = await f.browser('revoke rotated');
  t.after(() => browser.socket.close());
  const client = await f.client(), other = await f.client();
  const refresh = token => f.post('/token', { grant_type: 'refresh_token', client_id: client.client_id, refresh_token: token, resource: f.origin + '/mcp' });
  const userinfo = token => fetch(f.origin + '/userinfo', { headers: { Authorization: 'Bearer ' + token } }).then(response => response.status);
  for (const rotations of [1, 3]) {
    const first = await (await f.exchange(client, await f.authorize(client, browser))).json();
    let current = first;
    for (let i = 0; i < rotations; i++) current = await (await refresh(current.refresh_token)).json();
    assert.equal(await userinfo(current.access_token), 200);
    // Another client presenting the token revokes nothing.
    assert.equal((await f.post('/revoke', { client_id: other.client_id, token: first.refresh_token })).status, 200);
    assert.equal(await userinfo(current.access_token), 200, 'another client cannot end this family');
    assert.equal((await f.post('/revoke', { client_id: client.client_id, token: first.refresh_token })).status, 200);
    assert.equal(await userinfo(current.access_token), 401, `revoking the token from ${rotations} rotation(s) ago ends the newest generation`);
    assert.equal((await refresh(current.refresh_token)).status, 400);
  }
});

test('a failed durable write undoes code and refresh consumption, so the client\'s retry succeeds instead of looking like reuse', { timeout: 30000 }, async t => {
  const f = await fixture(t, true), key = randomBytes(32).toString('base64url');
  const browser = await f.browser('storage blip', false, {}, key); t.after(() => browser.socket.close());
  const client = await f.client(), directory = path.dirname(f.stateFile);
  const original = Date.now; t.after(() => { Date.now = original; });
  let skew = 0; Date.now = () => original() + skew;
  const block = async () => { await rm(directory, { recursive: true, force: true }); await writeFile(directory, 'blocked'); };
  // The store retries a failed write at most every five seconds.
  const recover = async () => { await rm(directory); await mkdir(directory); skew += 6000; };
  const retry = async send => {
    for (let n = 0; n < 50; n++) {
      const response = await send(), body = await response.text();
      assert.doesNotMatch(body, /reuse detected/, 'a retry after a failed write is never treated as theft');
      if (response.status === 200) return JSON.parse(body);
      assert.equal(response.status, 500); await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('the retry never succeeded');
  };
  const auth = await f.authorize(client, browser);
  await block();
  assert.equal((await f.exchange(client, auth)).status, 500, 'tokens that could not be saved are not issued');
  await recover();
  const tokens = await retry(() => f.exchange(client, auth));
  const refresh = () => f.post('/token', { grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token, resource: f.origin + '/mcp' });
  await block();
  assert.equal((await refresh()).status, 500);
  await recover();
  const rotated = await retry(refresh);
  assert.equal((await fetch(f.origin + '/userinfo', { headers: { Authorization: 'Bearer ' + rotated.access_token } })).status, 200);
  assert.equal((await refresh()).status, 400, 'the refresh token is spent once the rotation is saved');
});

test('remote terminal survives access-token rotation while queued and transient host busy without killing shell', { timeout: 20000 }, async t => {
  const f = await fixture(t), browser = await f.browser('terminal race'), page = { redirect_uris: [f.origin + '/remote'] };
  const client = await f.client(page);
  t.after(() => browser.socket.close());
  const first = await (await f.exchange(client, await f.authorize(client, browser))).json();
  const terminal = (body, token) => fetch(f.origin + '/remote/terminal', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Origin: f.origin },
    body: JSON.stringify(body),
  });
  let holdFirstPoll, firstPollArrived;
  const firstPollGate = new Promise(r => { holdFirstPoll = r; });
  const firstPollSeen = new Promise(r => { firstPollArrived = r; });
  const actions = [];
  let holdNextPoll = false;
  browser.events.on('terminal', msg => {
    actions.push(msg.params.action);
    if (msg.params.action === 'poll' && holdNextPoll) {
      holdNextPoll = false;
      firstPollArrived();
      void firstPollGate.then(() => {
        browser.socket.send(JSON.stringify({ type: 'result', id: msg.id, result: { session: msg.params.session, state: 'running', data: '' } }));
      });
      return;
    }
    if (msg.params.action === 'input' && msg.params.data === 'busy') {
      browser.socket.send(JSON.stringify({ type: 'result', id: msg.id, error: 'Terminal input is busy' }));
      return;
    }
    browser.socket.send(JSON.stringify({ type: 'result', id: msg.id, result: {
      session: msg.params.session,
      state: msg.params.action === 'stop' ? 'closed' : 'running',
      data: '',
    } }));
  });
  browser.socket.send(JSON.stringify({ type: 'capabilities', terminal: true, computer: 'Test host' }));
  for (let n = 0; n < 20; n++) {
    const info = await (await fetch(f.origin + '/remote/computer', { headers: { Authorization: `Bearer ${first.access_token}` } })).json();
    if (info.terminal) break;
    await new Promise(r => setTimeout(r, 10));
  }
  const session = (await (await terminal({ action: 'request' }, first.access_token)).json()).session;
  // Queue a second terminal call behind a held poll, then rotate the access token under the same grant.
  holdNextPoll = true;
  const held = terminal({ action: 'poll', session }, first.access_token);
  await firstPollSeen;
  const queued = terminal({ action: 'poll', session }, first.access_token);
  await new Promise(r => setTimeout(r, 20));
  const rotated = await (await f.post('/token', { grant_type: 'refresh_token', client_id: client.client_id, refresh_token: first.refresh_token, resource: f.origin + '/mcp' })).json();
  holdFirstPoll();
  assert.equal((await held).status, 200);
  assert.equal((await queued).status, 200, 'queued terminal call survives token rotation under the same grant');
  // Transient host busy returns 429 without killing the shell.
  assert.equal((await terminal({ action: 'input', session, data: 'busy' }, rotated.access_token)).status, 429);
  assert.ok(!actions.includes('stop'), 'transient busy must not stop the shell');
  assert.equal((await terminal({ action: 'poll', session }, rotated.access_token)).status, 200);
  // Revoking the grant while a call is queued returns 401 (never 500) and stops the shell.
  holdNextPoll = true;
  let releaseSecond, secondArrived;
  const secondGate = new Promise(r => { releaseSecond = r; });
  const secondSeen = new Promise(r => { secondArrived = r; });
  browser.events.removeAllListeners('terminal');
  browser.events.on('terminal', msg => {
    actions.push(msg.params.action);
    if (msg.params.action === 'poll' && holdNextPoll) {
      holdNextPoll = false;
      secondArrived();
      void secondGate.then(() => {
        browser.socket.send(JSON.stringify({ type: 'result', id: msg.id, result: { session: msg.params.session, state: 'running', data: '' } }));
      });
      return;
    }
    browser.socket.send(JSON.stringify({ type: 'result', id: msg.id, result: { session: msg.params.session, state: 'closed', data: '' } }));
  });
  const held2 = terminal({ action: 'poll', session }, rotated.access_token);
  await secondSeen;
  const queuedRevoked = terminal({ action: 'poll', session }, rotated.access_token);
  await new Promise(r => setTimeout(r, 20));
  await f.post('/revoke', { client_id: client.client_id, token: rotated.refresh_token });
  releaseSecond();
  const [res1, res2] = await Promise.all([held2, queuedRevoked]);
  assert.ok([401, 404].includes(res1.status), `revoked in-flight status ${res1.status}`);
  assert.equal(res2.status, 401, 'revoked queued call returns 401 instead of 500');
  assert.ok(actions.includes('stop'));
});

test('aborted enrollment rolls back identity persistence and /connector/revoke frees the identity slot', { timeout: 10000 }, async t => {
  const reserve = createServer();
  await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${reserve.address().port}`;
  await new Promise(resolve => reserve.close(resolve));
  let pauseNextPersist = false, persistPaused, releasePersist, persistCalls = 0;
  const clients = new Map(), tokens = new Map(), identities = new Map();
  const store = {
    clients, tokens, identities,
    check() {},
    save() { return this.persist(); },
    flush() { return this.persist(); },
    persist() {
      persistCalls++;
      if (pauseNextPersist) {
        pauseNextPersist = false;
        return new Promise(resolve => { releasePersist = resolve; persistPaused?.(); });
      }
      return Promise.resolve();
    },
  };
  const relay = createRelay({ origin, stateFile: 'in-memory', store });
  await new Promise(resolve => relay.http.listen(new URL(origin).port, '127.0.0.1', resolve));
  t.after(() => relay.close());
  const register = async () => (await fetch(origin + '/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Fixture', redirect_uris: ['http://127.0.0.1/cb'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
  })).json();
  const startAuth = async client => {
    const verifier = randomBytes(32).toString('base64url');
    const params = new URLSearchParams({ client_id: client.client_id, response_type: 'code', redirect_uri: client.redirect_uris[0], code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', scope: 'browser', resource: origin + '/mcp' });
    const text = await (await fetch(origin + '/authorize?' + params)).text();
    return text.match(/approve ([A-Za-z0-9_-]{43})/)[1];
  };
  const connectKeyed = async key => {
    const events = new EventEmitter();
    const conn = connectBrowser({ origin, connectorKey: key, backend: { async listTools() { return { tools: [] }; }, async callTool() { return { content: [] }; } }, onMessage: m => events.emit(m.type, m) });
    conn.socket.on('error', () => {});
    await once(events, 'connected');
    return { ...conn, events };
  };
  // 1. Aborted enrollment during persist() rolls back identities and triggers follow-up persist.
  const client1 = await register();
  const code1 = await startAuth(client1);
  const key1 = randomBytes(32).toString('base64url');
  const b1 = await connectKeyed(key1);
  const paused = new Promise(resolve => { persistPaused = resolve; });
  pauseNextPersist = true;
  b1.approve(code1);
  await paused;
  assert.equal(identities.size, 1, 'identity inserted before persist completes');
  const callsBeforeRollback = persistCalls;
  const closed = once(b1.socket, 'close');
  b1.socket.close();
  await closed;
  await new Promise(r => setTimeout(r, 20));
  releasePersist();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(identities.size, 0, 'aborted enrollment rolls back identities');
  assert.ok(persistCalls > callsBeforeRollback, 'rollback persists removal');
  // 2. POST /connector/revoke deletes identityKey from identities.
  const client2 = await register();
  const code2 = await startAuth(client2);
  const key2 = randomBytes(32).toString('base64url');
  const b2 = await connectKeyed(key2);
  t.after(() => b2.socket.close());
  const approved = once(b2.events, 'approved');
  b2.approve(code2);
  await approved;
  assert.equal(identities.size, 1);
  const plainRevoke = await fetch(origin + '/connector/revoke', { method: 'POST', headers: { 'X-Kitsuvo-Connector-Key': key2 } });
  assert.equal(plainRevoke.status, 200);
  assert.equal(identities.size, 1, 'plain revoke keeps the installed connector enrolled');
  const revoked = await fetch(origin + '/connector/revoke', { method: 'POST', headers: { 'X-Kitsuvo-Connector-Key': key2, 'X-Kitsuvo-Connector-Forget': '1' } });
  assert.equal(revoked.status, 200);
  assert.equal(identities.size, 0, 'uninstall revoke frees the identity slot');
  const secondRevoke = await fetch(origin + '/connector/revoke', { method: 'POST', headers: { 'X-Kitsuvo-Connector-Key': key2 } });
  assert.equal(secondRevoke.status, 404);
});

test('rejected review/approval messages include the request id', async t => {
  const f = await fixture(t), browser = await f.browser('rejected-id');
  t.after(() => browser.socket.close());
  const unknownId = randomBytes(32).toString('base64url');
  const rejected = once(browser.events, 'rejected');
  browser.review(unknownId);
  const [msg] = await rejected;
  assert.equal(msg.id, unknownId);
});
