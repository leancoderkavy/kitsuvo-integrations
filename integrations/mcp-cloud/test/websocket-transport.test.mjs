import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';

// Exercise the transport used by connectBrowser on both Node's native masking
// path and the fallback used by the relay's Node 24 image. No live relay needed.
test('WebSocket preserves empty, binary and fragmented frames, heartbeats and clean close', { timeout: 10000 }, async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => {
    for (const peer of server.clients) peer.terminate();
    return new Promise(resolve => server.close(resolve));
  });
  await once(server, 'listening');
  const connected = once(server, 'connection');
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  t.after(() => client.terminate());
  await once(client, 'open');
  const [peer] = await connected;

  // Client-to-server frames are masked; server-to-client frames are not.
  for (const [sender, receiver] of [[client, peer], [peer, client]]) {
    for (const [payload, binary] of [['', false], [Buffer.alloc(0), true], [Buffer.from([0, 255, 128, 1]), true], [Buffer.alloc(4096, 255), true]]) {
      const received = once(receiver, 'message');
      sender.send(payload, { binary });
      const [data, isBinary] = await received;
      assert.deepEqual(data, Buffer.from(payload));
      assert.equal(isBinary, binary);
    }

    const received = once(receiver, 'message');
    const text = Buffer.from('Kitsuvo 日本語 🦊');
    sender.send('', { fin: false });
    sender.send(text.subarray(0, text.length - 2), { binary: false, fin: false });
    sender.send(text.subarray(text.length - 2), { binary: false });
    const [data, isBinary] = await received;
    assert.equal(data.toString(), text.toString());
    assert.equal(isBinary, false);

    const ping = once(receiver, 'ping'), pong = once(sender, 'pong');
    sender.ping();
    assert.equal((await ping)[0].length, 0);
    assert.equal((await pong)[0].length, 0);
  }

  const clientClosed = once(client, 'close'), peerClosed = once(peer, 'close');
  client.close(1000);
  for (const [code, reason] of await Promise.all([clientClosed, peerClosed])) {
    assert.equal(code, 1000);
    assert.equal(reason.length, 0);
  }
});
