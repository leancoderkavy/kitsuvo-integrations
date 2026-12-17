import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConfig, launchAgent, windowsTask, startControl, controlRequest, connectorIdentity, revokeConnector, uninstallConnector, privateFile } from '../service.mjs';

const config = { origin: 'https://relay.example', binary: path.resolve('kitsuvo'), profile: path.resolve('isolated-test-profile'), node: process.execPath, script: path.resolve('service.mjs'), consent: 'isolated-browser-cloud-access-v1' };
test('persistent startup requires explicit consent and fixed HTTPS destination', () => {
  assert.equal(validateConfig(config).origin, config.origin);
  for (const origin of ['http://relay.example', 'https://user:password@relay.example', 'https://relay.example/path', 'https://relay.example?token=secret']) assert.throws(() => validateConfig({ ...config, origin }));
  assert.throws(() => validateConfig({ ...config, consent: undefined }));
  assert.throws(() => validateConfig({ ...config, script: 'service.mjs' }));
});
test('macOS launch agent keeps connector independent of desktop lifetime', () => {
  const plist = launchAgent({ ...config, script: '/Users/test/a&b/service.mjs' }, '/Users/test/state');
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
  assert.match(plist, /a&amp;b/);
  assert.match(plist, /<string>run<\/string>/);
});
test('Windows user task stays alive without runtime limit or battery termination', () => {
  const script = windowsTask({ ...config, node: "C:\\User's Files\\node.exe", script: 'C:\\Program Files\\Kitsuvo\\service.mjs' }, 'C:\\Users\\test\\state');
  assert.match(script, /C:\\User''s Files\\node.exe/);
  assert.match(script, /-LogonType Interactive -RunLevel Limited/);
  assert.match(script, /-ExecutionTimeLimit \(\[TimeSpan\]::Zero\)/);
  assert.match(script, /-MultipleInstances IgnoreNew/);
  assert.match(script, /-DontStopIfGoingOnBatteries/);
  assert.match(script, /Start-ScheduledTask/);
});
test('local approval endpoint rejects unsolicited grants, browser origins and wrong credentials', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'kitsuvo-service-test-'));
  let control; const approved = [];
  const code = 'x'.repeat(43);
  const connection = { review(id) { queueMicrotask(() => control.receive({ type: 'review', id, clientName: 'ChatGPT', redirectUri: 'https://chatgpt.com/connector/oauth/test', scope: ['browser'] })); }, approve(id) { approved.push(id); } };
  try {
    control = await startControl({ connection, directory });
    control.receive({ type: 'connected' });
    const state = JSON.parse(await readFile(path.join(directory, 'control.json')));
    if (process.platform !== 'win32') assert.equal((await stat(path.join(directory, 'control.json'))).mode & 0o777, 0o600);
    assert.equal((await controlRequest(directory, { action: 'status' })).connected, true);
    await assert.rejects(controlRequest(directory, { action: 'approve', challenge: code }));
    for (const headers of [{}, { Authorization: 'Bearer wrong' }, { Authorization: `Bearer ${state.key}`, Origin: 'https://attacker.example' }]) {
      const response = await fetch(`http://127.0.0.1:${state.port}`, { method: 'POST', headers, body: '{}' }); assert.equal(response.status, 403);
    }
    const review = await controlRequest(directory, { action: 'review', code });
    assert.equal(review.clientName, 'ChatGPT'); assert.equal(approved.length, 0);
    await controlRequest(directory, { action: 'approve', challenge: review.challenge }); assert.deepEqual(approved, [code]);
    await assert.rejects(controlRequest(directory, { action: 'approve', challenge: review.challenge }));
  } finally { await control?.close(); await rm(directory, { recursive: true, force: true }); }
});


test('private connector identity is stable across concurrent startup, restart and bound to its relay', async () => {
  const directory=await mkdtemp(path.join(tmpdir(),'kitsuvo-identity-'));
  try {
    const keys=await Promise.all(Array.from({length:10},()=>connectorIdentity(directory,config.origin)));
    const first=await connectorIdentity(directory,config.origin);
    assert.ok(keys.every(key=>key===first));
    assert.equal(first.length,43);
    if(process.platform!=='win32') assert.equal((await stat(path.join(directory,'identity.json'))).mode&0o777,0o600);
    await assert.rejects(connectorIdentity(directory,'https://different.example'));
  } finally {await rm(directory,{recursive:true,force:true});}
});

test('local revocation waits for relay acknowledgement', async () => {
  const directory=await mkdtemp(path.join(tmpdir(),'kitsuvo-revoke-')); let control;
  try {
    control=await startControl({directory,connection:{revoke(){queueMicrotask(()=>control.receive({type:'revoked'}));}}});
    control.receive({type:'connected',durable:true});
    assert.equal((await controlRequest(directory,{action:'status'})).durable,true);
    assert.deepEqual(await controlRequest(directory,{action:'revoke'}),{revoked:true});
  } finally {await control?.close();await rm(directory,{recursive:true,force:true});}
});

test('macOS 13 and earlier refuse cloud access with an actionable message, not a generic failure', async () => {
  const { checkIsolationSupport, ConnectorError, isolationMessage } = await import('../connect.mjs');
  for (const release of ['22.6.0', '21.1.0', '19.6.0']) assert.throws(() => checkIsolationSupport('darwin', release), error => error instanceof ConnectorError && /macOS 14/.test(error.message) && /Nothing was connected/.test(error.message));
  for (const [platform, release] of [['darwin', '23.0.0'], ['darwin', '25.6.0'], ['win32', '10.0.22631'], ['linux', '6.8.0']]) assert.doesNotThrow(() => checkIsolationSupport(platform, release));
  assert.match(isolationMessage, /Update macOS/); assert.match(isolationMessage, /kitsuvo mcp/);
  // User-facing connector errors reach the terminal verbatim.
  const { execFile } = await import('node:child_process');
  const env = { ...process.env }; delete env.KITSUVO_CLOUD_ORIGIN;
  const { error, stdout, stderr } = await new Promise(resolve => execFile(process.execPath, [fileURLToPath(new URL('../connect.mjs', import.meta.url))], { env, timeout: 5000 }, (error, stdout, stderr) => resolve({ error, stdout, stderr })));
  const diagnostic = JSON.stringify({ code: error?.code, signal: error?.signal, killed: error?.killed, stdout, stderr });
  assert.equal(error?.code, 1, diagnostic);
  assert.equal(error.signal, null, diagnostic);
  assert.equal(error.killed, false, diagnostic);
  assert.match(stderr, process.platform === 'darwin' && Number.parseInt((await import('node:os')).release(), 10) < 23 ? /macOS 14/ : /Set KITSUVO_CLOUD_ORIGIN/);
});

test('connector and service reviews label client details as claimed and show relay provenance', async () => {
  const { reviewDetails } = await import('../connect.mjs');
  const directory = await mkdtemp(path.join(tmpdir(), 'kitsuvo-service-test-'));
  let control; const code = 'y'.repeat(43);
  const connection = { review(id) { queueMicrotask(() => control.receive({ type: 'review', id, clientName: 'Claude', redirectUri: 'https://claude.ai/api/mcp/auth_callback', scope: ['browser'], ageSeconds: 412, sameNetwork: false, remotePage: false })); }, approve() {} };
  try {
    control = await startControl({ connection, directory });
    control.receive({ type: 'connected' });
    const review = await controlRequest(directory, { action: 'review', code });
    assert.deepEqual([review.ageSeconds, review.sameNetwork, review.remotePage], [412, false, false], 'the service passes provenance to its approve prompt');
    const text = reviewDetails(review);
    assert.match(text, /^Client \(name chosen by the app, not verified\): "Claude"\nRedirect \(chosen by the app, not verified\): "https:\/\/claude\.ai\/api\/mcp\/auth_callback"/);
    assert.match(text, /Sign-in page opened 412 seconds ago from what appears to be a different network than this computer's\./);
    assert.match(text, /WARNING: this sign-in appears to come from a different network than this computer's/);
    assert.match(text, /Never approve a code someone sent you/);
    assert.doesNotMatch(text, /remote control page/, 'an ordinary assistant is not described as the remote page');
  } finally { await control?.close(); await rm(directory, { recursive: true, force: true }); }
  const same = reviewDetails({ clientName: 'Codex‮', redirectUri: 'http://127.0.0.1/callback', ageSeconds: 9, sameNetwork: true });
  assert.match(same, /opened 9 seconds ago from this computer's network\./); assert.doesNotMatch(same, /WARNING/);
  const page = reviewDetails({ clientName: 'Kitsuvo remote control', redirectUri: 'https://relay.example/remote', ageSeconds: 3, sameNetwork: null, remotePage: true });
  assert.match(page, /opened 3 seconds ago\./, 'an unknown network (an IPv4/IPv6 mismatch) states nothing'); assert.doesNotMatch(page, /WARNING/);
  assert.match(page, /This links a Kitsuvo remote control page\. It can also ask this computer for a terminal, which you approve separately\./);
  assert.match(same, /"Codex\\u202e"/, 'untrusted metadata cannot write terminal control characters');
  const legacy = reviewDetails({ clientName: 'Codex', redirectUri: 'http://127.0.0.1/callback' });
  assert.doesNotMatch(legacy, /Sign-in page opened|WARNING/, 'older relays send no provenance'); assert.match(legacy, /Only approve if you opened this sign-in page yourself/);
});

test('revokeConnector treats missing config, missing identity and relay 404 as nothing to revoke', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'kitsuvo-revoke-missing-'));
  try {
    assert.equal(await revokeConnector(directory), false, 'missing config.json');
    await privateFile(path.join(directory, 'config.json'), config);
    assert.equal(await revokeConnector(directory), false, 'missing identity.json');
    await connectorIdentity(directory, config.origin);
    assert.equal(await revokeConnector(directory, { fetch: async () => new Response(null, { status: 404 }) }), false, 'relay 404');
    assert.equal(await revokeConnector(directory, { fetch: async () => new Response('{"revoked":true}', { status: 200 }) }), true, 'relay 200');
    await assert.rejects(revokeConnector(directory, { fetch: async () => new Response(null, { status: 503 }) }), /not confirmed/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('uninstallConnector always removes service and local files on 404, ENOENT, or offline relay', async () => {
  const exists = file => stat(file).then(() => true, () => false);
  for (const scenario of [
    { name: 'missing files', setup: async () => {}, fetch: async () => { throw new Error('must not fetch'); }, expectWarn: false },
    { name: 'relay 404', setup: async dir => { await privateFile(path.join(dir, 'config.json'), config); await connectorIdentity(dir, config.origin); }, fetch: async () => new Response(null, { status: 404 }), expectWarn: false },
    { name: 'offline relay', setup: async dir => { await privateFile(path.join(dir, 'config.json'), config); await connectorIdentity(dir, config.origin); }, fetch: async () => { throw new Error('network down'); }, expectWarn: true },
    { name: 'relay 503', setup: async dir => { await privateFile(path.join(dir, 'config.json'), config); await connectorIdentity(dir, config.origin); }, fetch: async () => new Response(null, { status: 503 }), expectWarn: true },
  ]) {
    const directory = await mkdtemp(path.join(tmpdir(), 'kitsuvo-uninstall-'));
    let removedService = 0; const warnings = [], logs = [];
    try {
      await scenario.setup(directory);
      const outcome = await uninstallConnector(directory, {
        removeService: async () => { removedService++; },
        revoke: dir => revokeConnector(dir, { fetch: scenario.fetch }),
        warn: msg => warnings.push(msg),
        log: msg => logs.push(msg),
      });
      assert.equal(removedService, 1, `${scenario.name}: service removed`);
      assert.equal(await exists(path.join(directory, 'config.json')), false, `${scenario.name}: config.json removed`);
      assert.equal(await exists(path.join(directory, 'identity.json')), false, `${scenario.name}: identity.json removed`);
      assert.equal(outcome.warned, scenario.expectWarn, `${scenario.name}: warned flag`);
      assert.equal(warnings.length > 0, scenario.expectWarn, `${scenario.name}: warning logged`);
      if (!scenario.expectWarn) assert.equal(logs.length, 1, `${scenario.name}: confirmation logged`);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test('uninstall asks the relay to forget the identity; plain revoke does not', async () => {
  for (const [name, run, forget] of [
    ['revoke', (dir, fetch) => revokeConnector(dir, { fetch }), false],
    ['uninstall', (dir, fetch) => uninstallConnector(dir, { removeService: async () => {}, revoke: (d, options) => revokeConnector(d, { ...options, fetch }), warn: () => {}, log: () => {} }), true],
  ]) {
    const directory = await mkdtemp(path.join(tmpdir(), 'kitsuvo-forget-'));
    try {
      await privateFile(path.join(directory, 'config.json'), config);
      await connectorIdentity(directory, config.origin);
      const seen = [];
      await run(directory, async (_url, init) => { seen.push(init.headers); return new Response('{"revoked":true}', { status: 200 }); });
      assert.equal(seen.length, 1, name);
      assert.equal(seen[0]['X-Kitsuvo-Connector-Forget'], forget ? '1' : undefined, name);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});
