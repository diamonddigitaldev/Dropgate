// The harness that starts a copy of the server for each test, which the
// integration tests use too.
//
// Tests run side by side, so another test's server can take the free port this
// one was about to listen on. This one then fails to start, and the other
// answers on the port, so without care a test would run against someone
// else's server. It happened once in CI: a direct transfer test was offered
// another test's STUN server.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startServer } from './helpers/harness.mjs';

test('a test gets its own server, even when another server already has the port it found', async (t) => {
    const first = await startServer({ env: { SERVER_NAME: 'First Server' } });
    t.after(first.stop);
    const taken = Number(new URL(first.baseUrl).port);

    const second = await startServer({ env: { SERVER_NAME: 'Second Server' }, port: taken });
    t.after(second.stop);

    assert.notEqual(second.baseUrl, first.baseUrl, 'the second server was handed the first server\'s address');
    const info = await (await fetch(`${second.baseUrl}/api/info`)).json();
    assert.equal(info.name, 'Second Server');
});

test('requests() has each request\'s body, or with { requestBodies: false } none, and its method and headers either way', async (t) => {
    const body = 'a body to write down';
    for (const requestBodies of [true, false]) {
        const server = await startServer({ requests: true, requestBodies });
        t.after(server.stop);
        await fetch(`${server.baseUrl}/api/v4/uploads`, { method: 'POST', headers: { 'Content-Type': 'text/plain', 'X-Test': 'kept' }, body });
        const [sent] = server.requests().filter((r) => r.url === '/api/v4/uploads');
        assert.equal(sent.method, 'POST');
        assert.equal(sent.headers['x-test'], 'kept');
        assert.equal(sent.body.toString(), requestBodies ? body : '', `the body, with requestBodies ${requestBodies}`);
    }
});
