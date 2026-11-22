import WebSocket from 'ws';
import { operationQueue } from './operation-queue.mjs';
import { catalogueCache } from './client-requests.mjs';
import { createInterface } from 'node:readline';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { release as osRelease } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { plusSource, watchPlus } from './plus.mjs';

// Cloud access is disclosed as using the isolated agent profile, but plain
// `kitsuvo mcp` uses the normal signed-in profile. Request isolation explicitly,
// like the HTTP bridge (keep identical to mcp-http nativeArguments). Older
// builds isolate MCP by default and do not understand the later flag.
export function nativeArguments(help = '', headless = false) {
  const legacy = /(?:^|\n)\s*--agent[^\n]*separate profile/.test(help) && !help.includes('--separate-profile');
  if (legacy && headless && !help.includes('--headless')) throw new Error('This Kitsuvo build does not support headless mode. Update Kitsuvo or leave KITSUVO_HEADLESS unset.');
  return ['mcp', ...(legacy ? [] : ['--separate-profile']), ...(headless ? ['--headless'] : [])];
}

// Cloud clients may reach only the isolated agent profile. macOS keeps one only
// from macOS 14 (Darwin 23); earlier releases would expose the signed-in
// profile, so the native browser refuses and the connector must not start.
export class ConnectorError extends Error {}
export const isolationMessage = 'Kitsuvo cloud access needs macOS 14 (Sonoma) or later. Cloud clients may only reach Kitsuvo\'s isolated agent profile, and macOS 13 and earlier cannot keep one, so connecting would expose your normal signed-in browser. Nothing was connected. Update macOS to use cloud access, or use local MCP on this Mac instead: `kitsuvo mcp` runs on this computer only and uses your normal signed-in profile.';
export function checkIsolationSupport(platform = process.platform, release = osRelease()) {
  if (platform === 'darwin' && Number.parseInt(release, 10) < 23) throw new ConnectorError(isolationMessage);
}

export function browserTransportConfig(env = process.env, app = false, help = '') {
  return {
    command: app ? process.execPath : env.KITSUVO_BINARY || 'kitsuvo',
    args: app ? [fileURLToPath(new URL('../mcp-http/server.mjs', import.meta.url)), '--stdio'] : nativeArguments(help, env.KITSUVO_HEADLESS === '1'),
    stderr: 'inherit',
    env: { ...getDefaultEnvironment(), KITSUVO_MCP_SCOPE: 'isolated', KITSUVO_MCP_ISOLATED_ONLY: '1',
      ...(app ? {KITSUVO_MCP_FORWARD_SESSIONS:'1'} : {}),
      ...(env.KITSUVO_HEADLESS === '1' ? { KITSUVO_HEADLESS: '1' } : {}),
      ...(env.KITSUVO_BINARY ? { KITSUVO_BINARY: env.KITSUVO_BINARY } : {}),
      ...(env.KITSUVO_PANEL_STATE_FILE ? { KITSUVO_PANEL_STATE_FILE: env.KITSUVO_PANEL_STATE_FILE } : {}),
      ...(env.KITSUVO_PROFILE_DIR ? { KITSUVO_PROFILE_DIR: env.KITSUVO_PROFILE_DIR } : {}),
    },
  };
}

const display = value => JSON.stringify(value).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

// What an approver can trust. The client name and redirect are whatever the app
// registered, so a phisher can copy a real assistant's. The relay observes only
// when the sign-in page was opened and whether from this connector's network
// (an address comparison, so a VPN or mobile data can differ: it is a hint).
// remotePage marks a client whose only redirect is the relay's /remote page; its
// grant can also ask for a terminal. Older relays send no provenance. JSON quoting keeps
// untrusted metadata from writing terminal control characters.
export function reviewDetails(review) {
  const lines = [`Client (name chosen by the app, not verified): ${display(review.clientName)}`, `Redirect (chosen by the app, not verified): ${display(review.redirectUri)}`];
  if (Number.isFinite(review.ageSeconds)) {
    const where = review.sameNetwork === true ? ' from this computer\'s network' : review.sameNetwork === false ? ' from what appears to be a different network than this computer\'s' : '';
    lines.push(`Sign-in page opened ${Math.max(0, Math.round(review.ageSeconds))} seconds ago${where}.`);
  }
  if (review.sameNetwork === false) lines.push('WARNING: this sign-in appears to come from a different network than this computer\'s. Do not approve unless you started it yourself on another device just now.');
  if (review.remotePage === true) lines.push('This links a Kitsuvo remote control page. It can also ask this computer for a terminal, which you approve separately.');
  lines.push('Only approve if you opened this sign-in page yourself in the last few minutes. Never approve a code someone sent you: whoever started the sign-in receives this access.');
  return lines.join('\n');
}

// `plusCode` is a Kitsuvo Plus activation code. Callers pass it only after the
// user opted in to cloud access; it never travels anywhere but this relay.
export function connectBrowser({ origin, backend, onMessage = () => {}, connectorKey, plusCode }) {
  const url = new URL(origin);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('Use an HTTPS relay origin, or explicit loopback HTTP for development.');
  }
  url.pathname = '/connect'; url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  if (connectorKey !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(connectorKey)) throw new Error('Invalid connector identity.');
  if (plusCode !== undefined && !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(plusCode)) throw new Error('Invalid Plus activation code.');
  const headers = { ...(connectorKey ? { 'X-Kitsuvo-Connector-Key': connectorKey } : {}), ...(plusCode ? { 'X-Kitsuvo-Plus': plusCode } : {}) };
  const socket = new WebSocket(url, { headers, maxPayload: 8 * 1024 * 1024, followRedirects: false });
  // Older relays close the socket on unknown messages; refresh only on one that said it understands Plus.
  let relayPlus = false;
  const queue = operationQueue(), requests = new Map();
  const tools = catalogueCache(backend);
  const catalogue = tools.read;
  backend.setNotificationHandler?.(ToolListChangedNotificationSchema, tools.invalidate);
  socket.on('close', () => { queue.close(); requests.clear(); });
  const send = value => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value)); };
  socket.on('message', data => {
    let message;
    try { message = JSON.parse(data.toString()); } catch { socket.close(1008, 'Invalid message'); return; }
    if (message.type === 'cancel') { requests.get(message.id)?.abort(); return; }
    if (message.type === 'connected') relayPlus = message.plus === true;
    if (message.type !== 'call') { onMessage(message); return; }
    if (requests.has(message.id)) { socket.close(1008, 'Duplicate call'); return; }
    const request = new AbortController(); requests.set(message.id, request);
    queue.run(async (signal,remainingMs) => {
      try {
        let result;
        if (message.method === 'tools/list') result = await catalogue();
        else if (message.method === 'resources/list') {
          result = backend.listResources && backend.getServerCapabilities?.()?.resources
            ? await backend.listResources() : { resources: [] };
        } else if (message.method === 'resources/read') {
          const catalog = backend.listResources && backend.getServerCapabilities?.()?.resources
            ? await backend.listResources() : { resources: [] };
          if (!catalog.resources.some(resource => resource.uri === message.params?.uri)) throw new Error('Unknown browser resource.');
          result = await backend.readResource(message.params);
        }
        else if (message.method === 'tools/call') {
          const catalog = await catalogue();
          signal.throwIfAborted();
          if (!catalog.tools.some(tool => tool.name === message.params?.name)) throw new Error('Unknown tool');
          result = await backend.callTool({...message.params,_meta:{...message.params?._meta,'kitsuvo/deadlineMs':remainingMs()}}, undefined, { timeout:remainingMs(),signal });
        } else throw new Error('Unsupported operation');
        send({ type: 'result', id: message.id, result });
      } catch { send({ type: 'result', id: message.id, error: 'Browser request failed.' }); }
    }, { signal: request.signal, timeoutMs: message.deadlineMs ?? 180000 }).catch(() => send({ type: 'result', id: message.id, error: 'Browser request cancelled or deadline exceeded.' })).finally(() => requests.delete(message.id));
  });
  return { socket, review: id => send({ type: 'review', id }), approve: id => send({ type: 'approve', id }), revoke: () => send({ type: 'revoke' }),
    plus: code => { if (relayPlus) send({ type: 'plus', code }); } };
}

async function main() {
  checkIsolationSupport();
  const origin = process.env.KITSUVO_CLOUD_ORIGIN;
  if (!origin) throw new ConnectorError('Set KITSUVO_CLOUD_ORIGIN to the trusted relay origin, for example https://kitsuvo-mcp-relay.fly.dev.');
  if (!process.stdin.isTTY) throw new ConnectorError('Cloud connection requires an interactive terminal for browser-access consent. Run it in Terminal (macOS) or PowerShell (Windows), not from a script or service.');
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  const ask = prompt => new Promise(resolve => terminal.question(prompt, resolve));
  const flag = process.argv.indexOf('--plus-license');
  const readPlus = plusSource({ file: flag > 0 ? process.argv[flag + 1] : undefined });
  const plusCode = await readPlus?.();
  console.error('Cloud access forwards selected tool arguments, page snapshots and reports to the relay and your authorized MCP client.\nIt uses Kitsuvo\'s isolated agent profile. Closing this connector revokes its grants.');
  if (plusCode) console.error('Kitsuvo Plus: your activation code is sent to the relay for Plus capacity. It holds only your subscription\'s anonymous ID and expiry while connected. Set KITSUVO_PLUS=off to skip.');
  if ((await ask(`Connect to ${new URL(origin).origin}? Type CONNECT: `)) !== 'CONNECT') { terminal.close(); return; }
  const backend = new Client({ name: 'kitsuvo-cloud-connector', version: '0.1.0' });
  const app = process.argv.includes('--app');
  const help = app ? '' : (await promisify(execFile)(process.env.KITSUVO_BINARY || 'kitsuvo', ['--help'], { timeout: 5000, maxBuffer: 65536, windowsHide: true })).stdout;
  const native = new StdioClientTransport(browserTransportConfig(process.env, app, help));
  let connection, refresh, stopping = false, approvalPending = false;
  const stop = async () => {
    if (stopping) return; stopping = true;
    refresh?.stop(); connection?.socket.close(); terminal.close(); await backend.close();
  };
  try {
    await backend.connect(native);
    connection = connectBrowser({ origin, backend, plusCode, onMessage: async message => {
      if (message.type === 'connected') console.error('Connected. When linking an MCP client, type: approve <code shown by the relay>');
      else if (message.type === 'review') {
        if (approvalPending) return;
        approvalPending = true;
        // Never print token, native control key or page data.
        console.error(`${reviewDetails(message)}\nPermission: navigate, manage tabs, click, type, run page JavaScript, read snapshots, reports and supported screenshots, select client-supplied upload bytes, access origin-scoped bookmark/history/download metadata and change allowed appearance/performance/filter preferences in your isolated agent profile. Task grants can narrow this access. Reading a task download’s local PDF/text content requires separate approval of that exact file in Kitsuvo; extracted text is shared with the connected assistant. Saved research and workflows stay local, and workflow runs need separate review. OS dialogs and sensitive access remain under your control.`);
        if ((await ask('Grant this client access? Type APPROVE: ')) === 'APPROVE') connection.approve(message.id);
        approvalPending = false;
      } else if (message.type === 'approved') console.error('Approved. Refresh the authorization page to finish linking.');
      else if (message.type === 'rejected') console.error('Approval expired or already used. Restart linking.');
      else if (message.type === 'plus') console.error(message.active ? `Kitsuvo Plus relay capacity active until ${new Date(message.expiresAt * 1000).toLocaleString()}.` : 'Kitsuvo Plus code not accepted by the relay; using standard limits.');
    } });
    if (readPlus) refresh = watchPlus(readPlus, code => connection.plus(code), { initial: plusCode });
    connection.socket.on('close', code => {
      // 1012: the relay is restarting (deploy or maintenance), not a local fault.
      console.error(code === 1012 ? 'The relay is restarting, so this temporary connection ended and its grants were revoked. Start the connector again in a minute and re-approve your client.' : 'Relay disconnected; browser grants revoked.');
      void stop();
    });
    connection.socket.on('error', () => { console.error('Relay connection failed.'); void stop(); });
    terminal.on('line', line => {
      if (approvalPending) return;
      const match = /^approve ([A-Za-z0-9_-]{43})$/.exec(line.trim());
      if (match) connection.review(match[1]);
      else console.error('Use: approve <authorization code>');
    });
    process.once('SIGINT', () => { void stop(); });
    process.once('SIGTERM', () => { void stop(); });
  } catch (error) { await stop(); throw error; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Only messages written for users are shown; other errors may carry paths or relay detail.
  main().catch(error => { console.error(error instanceof ConnectorError ? error.message : 'Cloud connector failed. Check the trusted relay URL and installed Kitsuvo executable.'); process.exitCode = 1; });
}
