import test from 'node:test';
import assert from 'node:assert/strict';
import { terminalSessions } from '../terminal-sessions.mjs';

function fixture(t) {
  let time = 1000, phase = 'pending';
  const calls = [];
  const browser = { terminal: true, async terminalCall(params, authorize) {
    authorize(); calls.push(params);
    return { session: params.session, state: params.action === 'stop' ? 'closed' : phase, data: '' };
  } };
  const sessions = terminalSessions({ now: () => time }); t.after(() => sessions.close());
  const send = (body, overrides = {}) => sessions.handle({ browserId: 'computer', grantId: 'owner', client: 'device', browser, body, authorize() {}, ...overrides });
  return { send, sessions, browser, calls, setPhase: value => { phase = value; }, advance: ms => { time += ms; } };
}

test('terminal approval is separate, grant-bound and never inherited by another device', async t => {
  const f = fixture(t);
  const requested = await f.send({ action: 'request' });
  assert.equal(requested.status, 200); assert.equal(requested.body.state, 'pending');
  const session = requested.body.session;
  assert.match(session, /^[\w-]{43}$/);
  assert.deepEqual(f.calls[0], { action: 'request', session, client: 'device' });
  assert.equal((await f.send({ action: 'poll', session }, { grantId: 'other' })).status, 404);
  assert.equal((await f.send({ action: 'stop', session }, { grantId: 'other' })).status, 404);
  assert.equal((await f.send({ action: 'poll', session: 'wrong' })).status, 404);
  assert.equal(f.calls.length, 1);
  f.setPhase('running');
  assert.equal((await f.send({ action: 'poll', session })).body.state, 'running');
  f.sessions.revoke('other'); assert.equal(f.calls.length, 2);
  f.sessions.revoke('owner');
  assert.equal(f.calls.at(-1).action, 'stop');
  assert.equal((await f.send({ action: 'poll', session })).status, 404);
});

test('requests are exclusive and throttled; UTF-8 input, size and unsupported actions are bounded', async t => {
  const f = fixture(t), requested = await f.send({ action: 'request' }), session = requested.body.session;
  assert.equal((await f.send({ action: 'request' })).status, 409);
  for (const body of [{ action: 'input', session, data: 'é'.repeat(4097) }, { action: 'input', session, data: '' },
    { action: 'resize', session, rows: 2000, cols: 80 }, { action: 'resize', session, rows: 24, cols: 80.5 },
    { action: 'exec', session, data: 'command' }]) assert.equal((await f.send(body)).status, 400);
  assert.equal(f.calls.length, 1);
  await f.send({ action: 'stop', session });
  assert.equal((await f.send({ action: 'request' })).status, 429);
  f.advance(30001);
  const next = await f.send({ action: 'request' });
  assert.notEqual(next.body.session, session);
  assert.equal(next.body.state, 'pending');
});

test('revocation discards an in-flight terminal response and stops the host shell', async t => {
  const f = fixture(t), requested = await f.send({ action: 'request' }), session = requested.body.session;
  let answer;
  f.browser.terminalCall = (params, authorize) => {
    authorize(); f.calls.push(params);
    return params.action === 'poll' ? new Promise(resolve => { answer = resolve; }) : Promise.resolve({ session, state: 'closed' });
  };
  const pending = f.send({ action: 'poll', session });
  f.sessions.revoke('owner');
  answer({ session, state: 'running', data: Buffer.from('private-output').toString('base64') });
  const result = await pending;
  assert.equal(result.status, 404); assert.ok(!JSON.stringify(result).includes('private-output'));
  assert.equal(f.calls.at(-1).action, 'stop');
});

test('lost polling expires a terminal; connector loss and server close remove sessions', async t => {
  const f = fixture(t), requested = await f.send({ action: 'request' });
  f.advance(16000);
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(f.calls.at(-1).action, 'stop');
  assert.equal((await f.send({ action: 'poll', session: requested.body.session })).status, 404);
  f.advance(30001); const next = await f.send({ action: 'request' });
  f.sessions.stop('computer');
  assert.equal((await f.send({ action: 'poll', session: next.body.session })).status, 404);
});

test('unavailable hosts and malformed host output fail closed without returning terminal data', async t => {
  const f = fixture(t);
  assert.equal((await f.send({ action: 'request' }, { browser: { terminal: false } })).status, 409);
  f.browser.terminalCall = async params => ({ session: params.session, state: 'running', data: 'x'.repeat(90001) });
  const result = await f.send({ action: 'request' });
  assert.equal(result.status, 502); assert.ok(result.body.error.length < 200);
});

test('an admitted poll survives token rotation in the same grant without exposing data after revocation', async t => {
  const f = fixture(t), requested = await f.send({ action: 'request' }), session = requested.body.session;
  let answer, credentialValid = true, granted = true;
  f.browser.terminalCall = (params, authorize) => {
    authorize();
    return params.action === 'poll' ? new Promise(resolve => { answer = resolve; }) : Promise.resolve({ session, state: 'closed' });
  };
  const pending = f.send({ action: 'poll', session }, {
    authorize() { assert.ok(credentialValid); }, stillGranted() { assert.ok(granted); },
  });
  credentialValid = false; // Old token rotated after dispatch; the grant is still authorized.
  answer({ session, state: 'running', data: '' });
  assert.equal((await pending).status, 200);
  credentialValid = true;
  const revoked = f.send({ action: 'poll', session }, {
    authorize() { assert.ok(credentialValid); }, stillGranted() { assert.ok(granted); },
  });
  granted = false; answer({ session, state: 'running', data: Buffer.from('private-output').toString('base64') });
  const response = await revoked;
  assert.equal(response.status, 502); assert.ok(!JSON.stringify(response).includes('private-output'));
});

test('a stale call from an ended session never stops the terminal another device opened since', async t => {
  const f = fixture(t), first = (await f.send({ action: 'request' })).body.session;
  let release, state = 'running';
  f.browser.terminalCall = (params, authorize) => {
    // The owner's queued input is admitted now and dispatched later, as by the relay's per-computer queue.
    if (params.action === 'input') return new Promise((resolve, reject) => { release = () => { try { authorize(); resolve({ session: params.session, state: 'running' }); } catch (error) { reject(error); } }; });
    authorize(); f.calls.push(params);
    return Promise.resolve({ session: params.session, state: params.action === 'stop' ? 'closed' : state, data: '' });
  };
  const stale = f.send({ action: 'input', session: first, data: 'ls\r' });
  state = 'closed';
  assert.equal((await f.send({ action: 'poll', session: first })).body.state, 'closed', 'the owner\'s shell exited');
  f.advance(30001); state = 'pending';
  const second = await f.send({ action: 'request' }, { grantId: 'other', client: 'second device' });
  assert.equal(second.status, 200);
  release();
  assert.equal((await stale).status, 502, 'the stale call itself still fails');
  assert.ok(!f.calls.some(call => call.action === 'stop' && call.session === second.body.session), 'no stop is sent for the new session');
  assert.equal((await f.send({ action: 'poll', session: second.body.session }, { grantId: 'other' })).status, 200, 'the other device keeps its terminal');
});

test('auth errors preserve the shell when the grant is still active, and kill it when revoked', async t => {
  const f = fixture(t), session = (await f.send({ action: 'request' })).body.session;
  f.setPhase('running');
  const authError = Object.assign(new Error('Token rotated'), { name: 'InvalidTokenError', errorCode: 'invalid_token' });
  const rotated = await f.send({ action: 'poll', session }, {
    authorize() { throw authError; },
    stillGranted() {},
  });
  assert.equal(rotated.status, 401);
  assert.ok(!f.calls.some(call => call.action === 'stop'), 'a rotated token under an active grant must not kill the shell');
  assert.equal((await f.send({ action: 'poll', session })).status, 200, 'the shell remains active');
  const revoked = await f.send({ action: 'poll', session }, {
    authorize() { throw authError; },
    stillGranted() { throw authError; },
  });
  assert.equal(revoked.status, 401);
  assert.equal(f.calls.at(-1).action, 'stop', 'a revoked grant stops the host shell');
  assert.equal((await f.send({ action: 'poll', session })).status, 404);
});

test('transient host busy errors return 429/503 without killing the running shell', async t => {
  const f = fixture(t), session = (await f.send({ action: 'request' })).body.session;
  f.setPhase('running');
  const original = f.browser.terminalCall;
  f.browser.terminalCall = async (params, authorize) => {
    authorize();
    if (params.action === 'input' && params.data === 'busy') {
      throw Object.assign(new Error('Local browser rejected request.'), { detail: 'Terminal input is busy' });
    }
    if (params.action === 'input' && params.data === 'queue') {
      throw new Error('Browser queue busy/full.');
    }
    return original(params, authorize);
  };
  assert.equal((await f.send({ action: 'input', session, data: 'busy' })).status, 429);
  assert.equal((await f.send({ action: 'input', session, data: 'queue' })).status, 503);
  assert.ok(!f.calls.some(call => call.action === 'stop'), 'transient backpressure must not kill the shell');
  const poll = await f.send({ action: 'poll', session });
  assert.equal(poll.status, 200);
  assert.equal(poll.body.state, 'running');
});

test('a rejected remote-terminal request enforces a short cooldown even after the initial request window expires', async t => {
  const f = fixture(t);
  const first = await f.send({ action: 'request' });
  assert.equal(first.status, 200);
  // Keep the pending session alive past the 30s initial request cooldown before rejecting.
  f.advance(12000); assert.equal((await f.send({ action: 'poll', session: first.body.session })).status, 200);
  f.advance(12000); assert.equal((await f.send({ action: 'poll', session: first.body.session })).status, 200);
  f.advance(10000);
  f.setPhase('rejected');
  const rejected = await f.send({ action: 'poll', session: first.body.session });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.state, 'rejected');
  assert.equal((await f.send({ action: 'request' })).status, 429, 'immediate retry after reject is blocked');
  f.advance(9999);
  assert.equal((await f.send({ action: 'request' })).status, 429, 'retry just before cooldown ends is blocked');
  f.advance(2);
  f.setPhase('pending');
  const retry = await f.send({ action: 'request' });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.state, 'pending');
});
