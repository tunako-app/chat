import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startChat, type TestChat, waitFor } from './helpers';

let t: TestChat;
beforeAll(async () => {
  t = await startChat();
  for (const u of ['alice', 'bob']) await t.member(u);
});
afterAll(() => t.stop());

/** Opens `GET /api/stream` the way the web does (fetch, token in the header) and collects the notices. */
async function open(user: string, lastEventId?: string) {
  const stop = new AbortController();
  const res = await fetch(`${t.url}/api/stream`, {
    headers: {
      Authorization: `Bearer ${await t.token(user)}`,
      Accept: 'text/event-stream',
      ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}),
    },
    signal: stop.signal,
  });
  const events: Array<{ id: string; data: { type: string; [k: string]: unknown } }> = [];
  void (async () => {
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += new TextDecoder().decode(value);
        const parts = buffer.split('\n\n');
        buffer = parts.pop() ?? '';
        for (const p of parts) {
          const id = p.split('\n').find((l) => l.startsWith('id:'));
          const data = p.split('\n').find((l) => l.startsWith('data:'));
          if (data) events.push({ id: id?.slice(3).trim() ?? '', data: JSON.parse(data.slice(5)) });
        }
      }
    } catch {
      /* closed */
    }
  })();
  return { res, events, close: () => stop.abort() };
}

describe('the live stream', () => {
  it('makes a person online, tells the roster what happened (never a body), and replays what a reconnect missed', async () => {
    const ch = (
      await t.post<{ id: string }>('alice', '/api/channels', {
        name: 'live',
        visibility: 'public',
        memberIds: ['bob'],
      })
    ).body.id;
    expect(
      (await t.get<Array<{ presence: string }>>('alice', '/api/presence?userIds=bob')).body[0].presence,
    ).toBe('offline');
    const bob = await open('bob');
    expect(bob.res.headers.get('content-type')).toContain('text/event-stream');
    await waitFor(
      async () =>
        (await t.get<Array<{ presence: string }>>('alice', '/api/presence?userIds=bob')).body[0].presence ===
        'online',
    );
    const msg = (
      await t.post<{ id: string }>('alice', `/api/channels/${ch}/messages`, {
        text: 'secret text must not travel on the stream',
      })
    ).body;
    await waitFor(() => bob.events.some((e) => e.data.type === 'message.created'));
    const notice = bob.events.find((e) => e.data.type === 'message.created');
    expect(notice?.data).toEqual({ type: 'message.created', channelId: ch, messageId: msg.id });
    expect(JSON.stringify(bob.events)).not.toContain('secret text');
    const lastId = bob.events[bob.events.length - 1].id;
    bob.close();
    await waitFor(
      async () =>
        (await t.get<Array<{ presence: string }>>('alice', '/api/presence?userIds=bob')).body[0].presence ===
        'offline',
    );
    // While bob is away: a reaction. He reconnects with Last-Event-ID and gets it.
    await t.put('alice', `/api/messages/${msg.id}/reactions/${encodeURIComponent('👍')}`);
    const again = await open('bob', lastId);
    await waitFor(() => again.events.some((e) => e.data.type === 'message.updated'));
    expect(again.events.find((e) => e.data.type === 'message.updated')?.data).toMatchObject({
      messageId: msg.id,
    });
    // Too far behind: the browser is told to reload.
    for (let i = 0; i < 600; i++) await t.put('alice', `/api/me/status`, { text: `n${i}` });
    const stale = await open('bob', '1');
    await waitFor(() => stale.events.some((e) => e.data.type === 'stream.reset'));
    again.close();
    stale.close();
  });

  it('is not for strangers: no token, no stream; a private channel notice goes to its roster only', async () => {
    expect((await fetch(`${t.url}/api/stream`)).status).toBe(401);
    await t.member('carol');
    const carol = await open('carol');
    const ch = (
      await t.post<{ id: string }>('alice', '/api/channels', {
        name: 'prive-live',
        visibility: 'private',
        memberIds: ['bob'],
      })
    ).body.id;
    await t.post('alice', `/api/channels/${ch}/messages`, { text: 'entre nous' });
    await new Promise((r) => setTimeout(r, 400));
    expect(carol.events.filter((e) => e.data.channelId === ch)).toHaveLength(0);
    carol.close();
  });
});
