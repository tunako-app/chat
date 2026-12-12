import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startChat, type TestChat } from './helpers';

interface Msg {
  id: string;
  urn: string;
  text: string;
  authorId: string;
  threadOf: string | null;
  replyCount: number;
  editedAt: string | null;
  deleted: boolean;
  pinned: boolean;
  mentions: string[];
  everyone: boolean;
  refs: string[];
  attachments: Array<{ fileUrn: string }>;
  reactions: Array<{ emoji: string; count: number; mine: boolean }>;
  suggestAdd?: string[];
  kind: string;
}
interface Page {
  items: Msg[];
  hasOlder: boolean;
  hasNewer: boolean;
  lastReadMessageId: string | null;
}
interface Chan {
  id: string;
  unreadCount: number;
  mentionCount: number;
}

let t: TestChat;
let ch: string; // #devis-2026, public: alice owns, bob joined, carol reads without joining
let priv: string; // private: alice owns, bob is on it
beforeAll(async () => {
  t = await startChat();
  for (const u of ['alice', 'bob', 'carol']) await t.member(u);
  await t.member('root', { admin: true });
  ch = (await t.post<Chan>('alice', '/api/channels', { name: 'devis-2026', visibility: 'public' })).body.id;
  await t.post('bob', `/api/channels/${ch}/join`);
  priv = (
    await t.post<Chan>('alice', '/api/channels', {
      name: 'direction',
      visibility: 'private',
      memberIds: ['bob'],
    })
  ).body.id;
});
afterAll(() => t.stop());

const say = async (user: string, text: string, extra: object = {}, channel = ch) =>
  (await t.post<Msg>(user, `/api/channels/${channel}/messages`, { text, ...extra })).body;

describe('posting and reading', () => {
  it('posts, lists oldest first within the page, and pages around a message', async () => {
    const ids: string[] = [];
    for (let i = 1; i <= 7; i++) ids.push((await say('alice', `message ${i}`)).id);
    const latest = (await t.get<Page>('bob', `/api/channels/${ch}/messages?limit=3`)).body;
    expect(latest.items.map((m) => m.text)).toEqual(['message 5', 'message 6', 'message 7']);
    expect(latest).toMatchObject({ hasOlder: true, hasNewer: false });
    const before = (await t.get<Page>('bob', `/api/channels/${ch}/messages?limit=3&before=${ids[4]}`)).body;
    expect(before.items.map((m) => m.text)).toEqual(['message 2', 'message 3', 'message 4']);
    const after = (await t.get<Page>('bob', `/api/channels/${ch}/messages?limit=3&after=${ids[4]}`)).body;
    expect(after.items.map((m) => m.text)).toEqual(['message 6', 'message 7']);
    expect(after.hasNewer).toBe(false);
    const around = (await t.get<Page>('bob', `/api/channels/${ch}/messages?limit=4&around=${ids[3]}`)).body;
    expect(around.items.map((m) => m.text)).toEqual(['message 3', 'message 4', 'message 5', 'message 6']);
  });

  it('a reader who did not join reads but cannot post; the message has a URN and the event is valid', async () => {
    expect((await t.get('carol', `/api/channels/${ch}/messages`)).status).toBe(200);
    expect((await t.post('carol', `/api/channels/${ch}/messages`, { text: 'hi' })).status).toBe(403);
    const m = await say(
      'alice',
      'with a link to urn:tunako:acme:tasks:task:t1 and http://localhost:5102/tasks/t2',
    );
    expect(m.urn).toBe(`urn:tunako:acme:chat:message:${m.id}`);
    expect(m.refs).toEqual(['urn:tunako:acme:tasks:task:t1', 'urn:tunako:acme:tasks:task:t2']);
    const e = (await t.outbox('app.tunako.chat.message.created')).find((x) => x.subject === m.urn);
    expect(e?.envelope.data).toMatchObject({
      authorId: 'alice',
      channelUrn: expect.stringContaining(':chat:channel:'),
    });
    expect(e?.envelope.data.refs).toEqual([
      { urn: 'urn:tunako:acme:tasks:task:t1', rel: 'mentions' },
      { urn: 'urn:tunako:acme:tasks:task:t2', rel: 'mentions' },
    ]);
    // The message has its own tuple, so the hub can check it.
    expect(await t.fga.canView('carol', m.urn)).toBe(true);
    expect(await t.fga.canView('carol', (await say('alice', 'secret', {}, priv)).urn)).toBe(false);
  });

  it('refuses empty, too long, and unknown thread roots; a clientId makes the call idempotent', async () => {
    expect((await t.post('alice', `/api/channels/${ch}/messages`, { text: '  ' })).status).toBe(400);
    expect((await t.post('alice', `/api/channels/${ch}/messages`, { text: 'x'.repeat(10_001) })).status).toBe(
      400,
    );
    expect(
      (await t.post('alice', `/api/channels/${ch}/messages`, { text: 'x', threadOf: 'nope' })).status,
    ).toBe(404);
    const a = await say('alice', 'once', { clientId: 'c1' });
    const b = await say('alice', 'once', { clientId: 'c1' });
    expect(b.id).toBe(a.id);
  });

  it('a message of a channel the caller cannot read answers 403 whether it exists or not', async () => {
    const m = await say('alice', 'in private', {}, priv);
    expect((await t.get('carol', `/api/messages/${m.id}`)).status).toBe(403);
    expect((await t.get('carol', '/api/messages/nope')).status).toBe(403);
    expect((await t.get('bob', `/api/messages/${m.id}`)).status).toBe(200);
  });
});

describe('threads, reactions, edits, deletes, pins', () => {
  it('replies show as a counter, are read through /replies, and cannot nest', async () => {
    const root = await say('alice', 'Verdier accepte le principe');
    const r1 = await say('bob', 'Avec quelle remise ?', { threadOf: root.id });
    expect(r1.threadOf).toBe(root.id);
    expect((await t.post('bob', `/api/channels/${ch}/messages`, { text: 'x', threadOf: r1.id })).status).toBe(
      400,
    );
    const top = (await t.get<Page>('alice', `/api/channels/${ch}/messages?limit=100`)).body.items;
    expect(top.find((m) => m.id === root.id)?.replyCount).toBe(1);
    expect(top.find((m) => m.id === r1.id)).toBeUndefined();
    const view = (await t.get<{ root: Msg; replies: Msg[] }>('alice', `/api/messages/${root.id}/replies`))
      .body;
    expect(view.root.id).toBe(root.id);
    expect(view.replies.map((m) => m.text)).toEqual(['Avec quelle remise ?']);
  });

  it('reacts (roster only), takes the reaction back, counts', async () => {
    const m = await say('alice', 'bonne nouvelle');
    const url = `/api/messages/${m.id}/reactions/${encodeURIComponent('👍')}`;
    expect((await t.put('carol', url)).status).toBe(403);
    await t.put('alice', url);
    const r = await t.put<Array<{ emoji: string; count: number; mine: boolean }>>('bob', url);
    expect(r.body).toEqual([expect.objectContaining({ emoji: '👍', count: 2, mine: true })]);
    const back = await t.del<Array<{ count: number }>>('bob', url);
    expect(back.body[0].count).toBe(1);
  });

  it('only the author edits, the text only, with "modifié"', async () => {
    const m = await say('alice', 'Verdier accepte');
    expect((await t.patch('bob', `/api/messages/${m.id}`, { text: 'hack' })).status).toBe(403);
    const e = await t.patch<Msg>('alice', `/api/messages/${m.id}`, {
      text: 'Verdier accepte, remise de 3 %',
    });
    expect(e.body.text).toBe('Verdier accepte, remise de 3 %');
    expect(e.body.editedAt).not.toBeNull();
  });

  it('delete erases the text, keeps the thread, publishes `deleted`, journals the actor and never the text', async () => {
    const m = await say('bob', 'à effacer, mot de passe: hunter2');
    await say('alice', 'une réponse', { threadOf: m.id });
    expect((await t.del('carol', `/api/messages/${m.id}`)).status).toBe(403);
    expect((await t.del('alice', `/api/messages/${m.id}`)).status).toBe(204); // a channel owner may
    const after = (await t.get<Msg>('bob', `/api/messages/${m.id}`)).body;
    expect(after).toMatchObject({ deleted: true, text: '' });
    expect(
      (await t.get<{ replies: Msg[] }>('bob', `/api/messages/${m.id}/replies`)).body.replies,
    ).toHaveLength(1);
    expect((await t.outbox('app.tunako.chat.message.deleted')).map((x) => x.subject)).toContain(m.urn);
    const audit = (
      await t.get<{ items: Array<{ type: string; actorId: string; detail: object }> }>(
        'root',
        '/api/admin/audit?type=message.deleted',
      )
    ).body.items;
    expect(audit[0]).toMatchObject({ actorId: 'alice' });
    expect(JSON.stringify(audit)).not.toContain('hunter2');
  });

  it('pins: the roster of a public channel, the owner of a private one; the list is the latest pin first', async () => {
    const a = await say('alice', 'À retenir');
    const b = await say('alice', 'Aussi');
    expect((await t.put('carol', `/api/channels/${ch}/pins/${a.id}`)).status).toBe(403);
    expect((await t.put('bob', `/api/channels/${ch}/pins/${a.id}`)).status).toBe(204);
    expect((await t.put('bob', `/api/channels/${ch}/pins/${b.id}`)).status).toBe(204);
    expect((await t.put('bob', `/api/channels/${ch}/pins/${b.id}`)).status).toBe(204);
    const pins = (await t.get<Msg[]>('carol', `/api/channels/${ch}/pins`)).body;
    expect(pins.slice(0, 2).map((m) => m.id)).toEqual([b.id, a.id]);
    expect(pins[0].pinned).toBe(true);
    expect(
      (await t.get<Chan & { pinCount: number }>('bob', `/api/channels/${ch}`)).body.pinCount,
    ).toBeGreaterThanOrEqual(2);
    const p = await say('alice', 'private pin', {}, priv);
    expect((await t.put('bob', `/api/channels/${priv}/pins/${p.id}`)).status).toBe(403);
    expect((await t.put('alice', `/api/channels/${priv}/pins/${p.id}`)).status).toBe(204);
    expect((await t.put('alice', `/api/channels/${priv}/pins/${a.id}`)).status).toBe(404); // not in this channel
    expect((await t.del('bob', `/api/channels/${ch}/pins/${a.id}`)).status).toBe(204);
  });
});

describe('unread and the read marker', () => {
  it('counts what others wrote after the marker, marks unread by pointing back, and `null` marks everything', async () => {
    const c = (
      await t.post<Chan>('alice', '/api/channels', {
        name: 'lecture',
        visibility: 'public',
        memberIds: ['bob'],
      })
    ).body.id;
    const first = await say('alice', 'un', {}, c);
    await say('alice', 'deux', {}, c);
    const last = await say('alice', 'trois', {}, c);
    const unread = async () =>
      (await t.get<Chan[]>('bob', '/api/channels')).body.find((x) => x.id === c)?.unreadCount;
    expect(await unread()).toBe(3);
    expect(
      (await t.put<Chan>('bob', `/api/channels/${c}/read-marker`, { messageId: last.id })).body,
    ).toMatchObject({ unreadCount: 0 });
    expect(await unread()).toBe(0);
    expect(
      (await t.put<Chan>('bob', `/api/channels/${c}/read-marker`, { messageId: first.id })).body.unreadCount,
    ).toBe(2);
    expect(
      (await t.put<Chan>('bob', `/api/channels/${c}/read-marker`, { messageId: null })).body.unreadCount,
    ).toBe(3);
    // The page says where the reader stopped, for the "nouveaux messages" bar.
    await t.put('bob', `/api/channels/${c}/read-marker`, { messageId: first.id });
    expect((await t.get<Page>('bob', `/api/channels/${c}/messages`)).body.lastReadMessageId).toBe(first.id);
    // Your own messages never count, and posting moves your marker: you have seen everything up to it.
    await say('bob', 'quatre', {}, c);
    expect(await unread()).toBe(0);
  });
});

describe('mentions', () => {
  let c: string;
  beforeAll(async () => {
    c = (
      await t.post<Chan>('alice', '/api/channels', {
        name: 'prive-mentions',
        visibility: 'private',
        memberIds: ['bob'],
      })
    ).body.id;
  });

  it('a mention of somebody who is on the roster counts and is in the event; one who is not only suggests adding', async () => {
    const m = await say('alice', 'Salut <@bob>, et <@carol> ?', {}, c);
    expect(m.mentions).toEqual(['bob', 'carol']);
    expect(m.suggestAdd).toEqual(['carol']);
    const e = (await t.outbox('app.tunako.chat.message.created')).find((x) => x.subject === m.urn);
    expect(e?.envelope.data.mentions).toEqual(['bob']); // nobody is notified before the author confirms (T-008)
    expect((await t.get<{ items: unknown[] }>('carol', '/api/my/mentions')).body.items).toHaveLength(0);
    expect((await t.get<Chan[]>('bob', '/api/channels')).body.find((x) => x.id === c)?.mentionCount).toBe(1);
    // The author confirms by adding her: now the mention waits for her.
    await t.post('alice', `/api/channels/${c}/members`, { userIds: ['carol'] });
    const mine = (
      await t.get<{ items: Array<{ message: Msg; handled: boolean }> }>('carol', '/api/my/mentions')
    ).body.items;
    expect(mine.map((x) => x.message.id)).toEqual([m.id]);
  });

  it('@canal sets `everyone`; answering a thread or "traité" settles a mention; the To do list keeps the ones older than 24 h', async () => {
    const root = await say('alice', 'Pour <@bob> : question', {}, c);
    expect((await say('alice', '@canal réunion à 10 h', {}, c)).everyone).toBe(true);
    expect((await t.get<{ count: number }>('bob', '/api/todo')).body.count).toBe(0); // too recent
    await t.pool.query("UPDATE mentions SET created_at = now() - interval '25 hours' WHERE message_id = $1", [
      root.id,
    ]);
    const todo = (
      await t.get<{
        count: number;
        items: Array<{ urn: string; title: string; actions: Array<{ path: string; method: string }> }>;
      }>('bob', '/api/todo')
    ).body;
    expect(todo.items[0]).toMatchObject({ urn: root.urn, title: expect.stringContaining('#prive-mentions') });
    expect(todo.items[0].actions[0]).toMatchObject({
      method: 'PUT',
      path: `/api/my/mentions/${root.id}/handled`,
    });
    expect((await t.put('carol', `/api/my/mentions/${root.id}/handled`)).status).toBe(404);
    expect((await t.put('bob', `/api/my/mentions/${root.id}/handled`)).status).toBe(204);
    expect((await t.get<{ count: number }>('bob', '/api/todo')).body.count).toBe(0);
    const handled = (await t.get<{ items: Array<{ message: Msg }> }>('bob', '/api/my/mentions?handled=true'))
      .body.items;
    expect(handled.map((x) => x.message.id)).toContain(root.id);
    // Replying in the thread also settles it.
    const q = await say('alice', 'Encore <@bob> ?', {}, c);
    await say('bob', 'oui', { threadOf: q.id }, c);
    const waiting = (await t.get<{ items: Array<{ message: Msg }> }>('bob', '/api/my/mentions')).body.items;
    expect(waiting.map((x) => x.message.id)).not.toContain(q.id);
  });
});

describe('my threads', () => {
  it('lists threads the caller started or answered in with what they have not read', async () => {
    const root = await say('alice', 'Fil à suivre');
    await say('bob', 'je réponds', { threadOf: root.id });
    await say('alice', 'merci Bob', { threadOf: root.id });
    const mine = (
      await t.get<{
        items: Array<{ root: Msg; replyCount: number; unreadReplies: number; lastReply: Msg | null }>;
      }>('bob', '/api/my/threads')
    ).body.items;
    const it = mine.find((x) => x.root.id === root.id);
    expect(it).toMatchObject({ replyCount: 2, unreadReplies: 1 });
    expect(it?.lastReply?.text).toBe('merci Bob');
    await t.get('bob', `/api/messages/${root.id}/replies`); // opening reads it
    const after = (
      await t.get<{ items: Array<{ root: Msg; unreadReplies: number }> }>(
        'bob',
        '/api/my/threads?unread=true',
      )
    ).body.items;
    expect(after.find((x) => x.root.id === root.id)).toBeUndefined();
  });
});

describe('search', () => {
  it('finds words (prefixes too), filters, highlights, and respects rights', async () => {
    await say('alice', 'Le devis Verdier est parti ce matin');
    await say('bob', 'Devis Morel en attente', { attachments: [] });
    await say('alice', 'Secret verdier dans le canal privé', {}, priv);
    const hits = (
      await t.get<{ items: Array<{ message: Msg; channelName: string; highlight: string }> }>(
        'carol',
        '/api/search/messages?q=verdi',
      )
    ).body.items;
    const texts = hits.map((h) => h.message.text);
    expect(texts).toContain('Le devis Verdier est parti ce matin');
    expect(texts).not.toContain('Secret verdier dans le canal privé');
    expect(hits.find((h) => h.message.text.startsWith('Le devis'))?.highlight).toContain(
      '<mark>Verdier</mark>',
    );
    const mine = (await t.get<{ items: unknown[] }>('bob', '/api/search/messages?q=verdier')).body.items;
    expect(mine).toHaveLength(4); // the three public ones and the private one, bob is on it
    const byAuthor = (
      await t.get<{ items: Array<{ message: Msg }> }>('carol', '/api/search/messages?q=devis&authorId=bob')
    ).body.items;
    expect(byAuthor.map((h) => h.message.authorId)).toEqual(['bob']);
    const inChannel = (
      await t.get<{ items: unknown[] }>('bob', `/api/search/messages?q=verdier&channelId=${priv}`)
    ).body.items;
    expect(inChannel).toHaveLength(1);
    expect((await t.get('bob', '/api/search/messages')).status).toBe(400);
  });

  it('escapes the highlight', async () => {
    await say('alice', 'attention <script>alert(1)</script> devis');
    const h = (
      await t.get<{ items: Array<{ highlight: string }> }>('carol', '/api/search/messages?q=attention')
    ).body.items[0].highlight;
    expect(h).toContain('&lt;script&gt;');
    expect(h).not.toContain('<script>');
  });
});

describe('files', () => {
  it('attaches Drive files the caller may view (stores the URN only) and lists them in the Fichiers tab', async () => {
    const urn = 'urn:tunako:acme:drive:file:f1';
    expect(
      (
        await t.post('alice', `/api/channels/${ch}/messages`, {
          text: 'plan',
          attachments: [{ fileUrn: urn }],
        })
      ).status,
    ).toBe(404);
    await t.grant([{ user: 'user:alice', relation: 'owner', object: 'file:f1' }]);
    const m = (
      await t.post<Msg>('alice', `/api/channels/${ch}/messages`, {
        text: 'plan',
        attachments: [{ fileUrn: urn }],
      })
    ).body;
    expect(m.attachments).toEqual([{ fileUrn: urn }]);
    const files = (
      await t.get<{ items: Array<{ fileUrn: string; messageId: string; postedBy: string }> }>(
        'carol',
        `/api/channels/${ch}/files`,
      )
    ).body.items;
    expect(files[0]).toMatchObject({ fileUrn: urn, messageId: m.id, postedBy: 'alice' });
    const e = (await t.outbox('app.tunako.chat.message.created')).find((x) => x.subject === m.urn);
    expect(e?.envelope.data.attachments).toEqual([urn]);
    expect(e?.envelope.data.refs).toContainEqual({ urn, rel: 'attachment' });
    const found = (await t.get<{ items: unknown[] }>('carol', `/api/search/messages?q=plan&hasFile=true`))
      .body.items;
    expect(found).toHaveLength(1);
  });
});

describe('presence, status, notification settings', () => {
  it('sets a status with text and a clear time; unknown people are offline', async () => {
    const s = (
      await t.put<{ presence: string; text: string }>('alice', '/api/me/status', {
        presence: 'dnd',
        text: 'En rendez-vous client',
      })
    ).body;
    expect(s).toMatchObject({ presence: 'dnd', text: 'En rendez-vous client' });
    const p = (
      await t.get<Array<{ userId: string; presence: string; text: string | null }>>(
        'bob',
        '/api/presence?userIds=alice,ghost',
      )
    ).body;
    expect(p).toEqual([
      expect.objectContaining({ userId: 'alice', presence: 'offline', text: 'En rendez-vous client' }),
      expect.objectContaining({ userId: 'ghost', presence: 'offline' }),
    ]);
    await t.put('alice', '/api/me/status', {
      text: 'vite',
      clearAt: new Date(Date.now() - 1000).toISOString(),
    });
    expect((await t.get<{ text: string | null }>('alice', '/api/me/status')).body.text).toBeNull();
    expect((await t.put('alice', '/api/me/status', { presence: 'busy' })).status).toBe(400);
  });

  it('keeps levels per channel and quiet hours; refuses an unknown channel or a bad time', async () => {
    const s = {
      defaultLevel: 'mentions',
      channels: { [ch]: 'none' },
      quietHours: { enabled: true, from: '20:00', to: '08:00', timezone: 'Europe/Paris' },
    };
    expect((await t.put('bob', '/api/me/notification-settings', s)).status).toBe(200);
    expect((await t.get('bob', '/api/me/notification-settings')).body).toEqual(s);
    expect(
      (await t.put('bob', '/api/me/notification-settings', { ...s, channels: { nope: 'all' } })).status,
    ).toBe(400);
    expect(
      (
        await t.put('bob', '/api/me/notification-settings', {
          ...s,
          quietHours: { enabled: true, from: '25:00', to: '08:00' },
        })
      ).status,
    ).toBe(400);
    expect((await t.put('bob', `/api/channels/${ch}/notification-level`, { level: 'all' })).status).toBe(204);
    expect(
      (await t.get<{ channels: Record<string, string> }>('bob', '/api/me/notification-settings')).body
        .channels[ch],
    ).toBe('all');
    expect((await t.put('carol', `/api/channels/${ch}/notification-level`, { level: 'all' })).status).toBe(
      404,
    );
  });
});

describe('discussion about an object (threads.yaml)', () => {
  const about = 'urn:tunako:acme:tasks:task:t42';
  it('needs the right to view the object; the first message creates the thread', async () => {
    expect((await t.get('alice', `/api/threads?about=${about}`)).status).toBe(403);
    expect((await t.get('alice', '/api/threads?about=nope')).status).toBe(400);
    await t.grant([
      { user: 'user:alice', relation: 'creator', object: 'task:t42' },
      { user: 'user:bob', relation: 'assignee', object: 'task:t42' },
    ]);
    expect(
      (await t.get<{ threadUrn: string | null; messages: unknown[] }>('alice', `/api/threads?about=${about}`))
        .body,
    ).toMatchObject({ threadUrn: null, messages: [] });
    const posted = await t.post<{ urn: string; text: string }>('alice', `/api/threads?about=${about}`, {
      text: 'À faire avant lundi <@bob>',
    });
    expect(posted.status).toBe(201);
    await t.post('bob', `/api/threads?about=${about}`, { text: 'ok' });
    const thread = (
      await t.get<{ threadUrn: string; messages: Array<{ text: string; authorId: string }> }>(
        'bob',
        `/api/threads?about=${about}`,
      )
    ).body;
    expect(thread.threadUrn).toMatch(/:chat:thread:/);
    expect(thread.messages.map((m) => m.text)).toEqual(['À faire avant lundi <@bob>', 'ok']);
    expect((await t.post('carol', `/api/threads?about=${about}`, { text: 'intruder' })).status).toBe(403);
    const e = (await t.outbox('app.tunako.chat.message.created')).find((x) => x.subject === posted.body.urn);
    expect(e?.envelope.data.refs).toContainEqual({ urn: about, rel: 'mentions' });
    expect(e?.envelope.data.channelUrn).toBe(thread.threadUrn);
    // The message is readable through its own endpoint by whoever views the object, not by others.
    expect((await t.get('bob', `/api/messages/${posted.body.urn.split(':').pop()}`)).status).toBe(200);
    expect((await t.get('carol', `/api/messages/${posted.body.urn.split(':').pop()}`)).status).toBe(403);
  });
});

describe('cards', () => {
  it('describes channels and messages for people who may see them, restricts the others', async () => {
    const m = await say('alice', 'Voici la v3 du devis');
    const ok = await t.get<{ title: string; type: string; preview: string; state: string; url: string }>(
      'carol',
      `/api/refs/describe?urn=${m.urn}`,
    );
    expect(ok.body).toMatchObject({ type: 'message', preview: 'Voici la v3 du devis', state: 'available' });
    expect(ok.body.url).toBe(`http://localhost:5101/r/${m.urn}`);
    const secret = await say('alice', 'direction only', {}, priv);
    const no = await t.get<{ restricted: boolean; title?: string }>(
      'carol',
      `/api/refs/describe?urn=${secret.urn}`,
    );
    expect(no.status).toBe(403);
    expect(no.body).toEqual({ urn: secret.urn, restricted: true });
    const chan = await t.get<{ title: string }>(
      'carol',
      `/api/refs/describe?urn=urn:tunako:acme:chat:channel:${ch}`,
    );
    expect(chan.body.title).toBe('#devis-2026');
  });
});

describe('notifications from other apps', () => {
  const svc = { kind: 'service', app_roles: ['chat:notifier'] };
  const post = (user: string, body: object, claims: object = svc) =>
    t.call<{ id: string; kind: string; actions: Array<{ app: string }>; cards: string[] }>(
      user,
      'POST',
      '/api/notifications',
      body,
      {},
      claims,
    );

  it('needs a service account holding chat:notifier', async () => {
    expect((await post('expenses', { userId: 'bob', text: 'x', dedupeKey: 'k0' }, {})).status).toBe(403);
    expect(
      (await post('expenses', { userId: 'bob', text: 'x', dedupeKey: 'k0' }, { kind: 'service' })).status,
    ).toBe(403);
    expect((await post('expenses', { userId: 'bob', dedupeKey: 'k0' })).status).toBe(400);
    expect((await post('expenses', { userId: 'ghost', text: 'x', dedupeKey: 'k0' })).status).toBe(404);
  });

  it('posts a card with buttons in the Tunako channel, once per dedupe key', async () => {
    const body = {
      userId: 'bob',
      text: 'Note de frais de Camille à approuver',
      cards: ['urn:tunako:acme:tasks:task:t9'],
      actions: [
        {
          id: 'approve',
          label: 'Approuver',
          app: 'expenses',
          method: 'POST',
          path: '/api/reports/r1/approve',
          style: 'primary',
        },
      ],
      dedupeKey: 'report-r1',
    };
    const first = await post('expenses', body);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ kind: 'notification', cards: body.cards });
    expect(first.body.actions[0].app).toBe('expenses');
    const again = await post('expenses', body);
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    const sys = (await t.get<Array<{ id: string; unreadCount: number }>>('bob', '/api/channels')).body[0];
    expect(sys.unreadCount).toBe(1);
    const list = (await t.get<Page>('bob', `/api/channels/${sys.id}/messages`)).body.items;
    expect(list.map((m) => m.kind)).toEqual(['notification']);
    // Another app with the same key is another notification.
    expect((await post('crm', body)).status).toBe(201);
  });
});
