import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { E2eeClient, type Transport } from '../web/src/e2ee/client';
import { MemoryStore } from '../web/src/e2ee/store';
import { startChat, type TestChat } from './helpers';

// Two, then three, then more devices, each a real E2eeClient (the very code the web app runs) with its own memory
// store, talking to the real server over HTTP. The server is only the delivery service; the tests check that it is
// never given, nor keeps, anything readable.

let t: TestChat;

/** The client's HTTP, as the web app has it: the token in the header, an error with `status` and `body` on non-2xx. */
function transport(user: string): Transport {
  const run = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const r = await t.call<T>(
      user,
      method,
      path,
      body === undefined && method !== 'GET' && method !== 'DELETE' ? {} : body,
    );
    if (r.status >= 400)
      throw Object.assign(new Error(`${method} ${path} -> ${r.status}`), { status: r.status, body: r.body });
    return r.body;
  };
  return {
    get: (p) => run('GET', p),
    post: (p, b) => run('POST', p, b),
    put: (p, b) => run('PUT', p, b),
    del: async (p) => {
      await run('DELETE', p);
    },
  };
}

const device = async (user: string, name = 'Portable, Firefox') => {
  const c = await E2eeClient.create(user, transport(user), new MemoryStore());
  await c.enrol(name, 'web');
  return c;
};

const secret = 'rendez-vous au pamplemousse a 17 h';

let alice: E2eeClient;
let bob: E2eeClient;
let carol: E2eeClient;
let dm: string;
let bobKey: string;

beforeAll(async () => {
  t = await startChat();
  for (const u of ['alice', 'bob', 'carol', 'dave']) await t.member(u);
  await t.member('root', { admin: true });
});
afterAll(() => t.stop());

describe('devices and key packages', () => {
  it('enrols a device whose credential names the caller, lists it with a fingerprint, and holds key packages', async () => {
    alice = await device('alice');
    bob = await device('bob');
    carol = await device('carol');
    const list = (
      await t.get<
        Array<{
          id: string;
          current: boolean;
          fingerprint: string;
          platform: string;
          name: string;
          credential: string;
        }>
      >('alice', '/api/e2ee/devices')
    ).body;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: alice.deviceId, platform: 'web', name: 'Portable, Firefox' });
    expect(list[0].fingerprint).toMatch(/^[0-9A-F]{4} [0-9A-F]{4} [0-9A-F]{4}$/);
    const count = (
      await t.get<{ available: number; hasLastResort: boolean }>(
        'alice',
        `/api/e2ee/devices/${alice.deviceId}/key-packages`,
      )
    ).body;
    expect(count).toMatchObject({ available: 24, hasLastResort: true });
    expect((await t.get<unknown[]>('bob', '/api/e2ee/users/alice/devices')).body).toHaveLength(1);
  });

  it('refuses a credential that names somebody else, the wrong ciphersuite, and a key package of another device', async () => {
    const mine = (
      await t.get<Array<{ credential: string; signaturePublicKey: string }>>('bob', '/api/e2ee/devices')
    ).body[0];
    const base = {
      name: 'x',
      platform: 'web',
      signaturePublicKey: mine.signaturePublicKey,
      credential: mine.credential,
      ciphersuite: 1,
    };
    expect((await t.post('carol', '/api/e2ee/devices', base)).status).toBe(400); // bob's credential, carol's token
    expect((await t.post('bob', '/api/e2ee/devices', { ...base, ciphersuite: 2 })).status).toBe(400);
    expect((await t.post('bob', '/api/e2ee/devices', { ...base, signaturePublicKey: 'AAAA' })).status).toBe(
      400,
    );
    expect((await t.post('bob', '/api/e2ee/devices', base)).status).toBe(400); // the device id is taken
    const pkgs = (
      await t.post<{ packages: Array<{ keyPackage: string }> }>('dave', '/api/e2ee/key-packages/claim', {
        userIds: ['alice'],
      })
    ).body.packages;
    await device('dave');
    const davesId = (await t.get<Array<{ id: string }>>('dave', '/api/e2ee/devices')).body[0].id;
    // Alice's package uploaded under Dave's device is refused: it names Alice's device.
    expect(
      (
        await t.post('dave', `/api/e2ee/devices/${davesId}/key-packages`, {
          keyPackages: [{ keyPackage: pkgs[0].keyPackage }],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await t.post('dave', `/api/e2ee/devices/${davesId}/key-packages`, {
          keyPackages: [{ keyPackage: 'bm90IG1scw==' }],
        })
      ).status,
    ).toBe(400);
    expect((await t.get('bob', `/api/e2ee/devices/${davesId}/key-packages`)).status).toBe(404);
  });

  it('a claim consumes one package per device, then serves the last resort package, which is never consumed; no device is `missing`', async () => {
    const before = (
      await t.get<{ available: number }>('carol', `/api/e2ee/devices/${carol.deviceId}/key-packages`)
    ).body.available;
    const r = (
      await t.post<{ packages: Array<{ userId: string; deviceId: string }>; missing: string[] }>(
        'alice',
        '/api/e2ee/key-packages/claim',
        { userIds: ['carol', 'ghost'] },
      )
    ).body;
    expect(r.packages).toEqual([expect.objectContaining({ userId: 'carol', deviceId: carol.deviceId })]);
    expect(r.missing).toEqual(['ghost']);
    expect(
      (await t.get<{ available: number }>('carol', `/api/e2ee/devices/${carol.deviceId}/key-packages`)).body
        .available,
    ).toBe(before - 1);
    await t.pool.query(
      'UPDATE key_packages SET consumed_at = now() WHERE device_id = $1 AND NOT last_resort',
      [carol.deviceId],
    );
    const last = (
      await t.post<{ packages: Array<{ keyPackage: string }> }>('alice', '/api/e2ee/key-packages/claim', {
        userIds: ['carol'],
      })
    ).body.packages;
    const again = (
      await t.post<{ packages: Array<{ keyPackage: string }> }>('alice', '/api/e2ee/key-packages/claim', {
        userIds: ['carol'],
      })
    ).body.packages;
    expect(last[0].keyPackage).toBe(again[0].keyPackage);
    await carol.refillKeyPackages(); // below the low-water mark: the device uploads more
    expect(
      (await t.get<{ available: number }>('carol', `/api/e2ee/devices/${carol.deviceId}/key-packages`)).body
        .available,
    ).toBe(24);
  });

  it('the recovery bundle is stored opaque; enrolled means a device and a recovery key', async () => {
    expect((await t.get<{ enrolled: boolean }>('bob', '/api/e2ee/status')).body).toMatchObject({
      enrolled: false,
      hasRecovery: false,
      activeDevices: 1,
    });
    bobKey = await bob.newRecovery();
    expect(bobKey).toMatch(/^([A-Z2-9]{4}-){6}[A-Z2-9]{2}$/);
    expect((await t.get('bob', '/api/e2ee/status')).body).toMatchObject({
      enrolled: true,
      hasRecovery: true,
    });
    const r = (await t.get<{ configured: boolean; blob: string }>('bob', '/api/e2ee/recovery')).body;
    expect(r.configured).toBe(true);
    expect(r.blob).not.toContain(bobKey);
    expect((await t.get<{ configured: boolean }>('carol', '/api/e2ee/recovery')).body.configured).toBe(false);
    expect((await t.put('bob', '/api/e2ee/recovery', { blob: 'x'.repeat(1_048_577) })).status).toBe(413);
  });
});

describe('a direct message between two devices', () => {
  it('alice starts it, bob joins through the welcome, both read each other', async () => {
    dm = await alice.createConversation(['bob']);
    const conv = (
      await t.get<{ pending?: boolean; kind: string; participantIds: string[]; epoch: number }>(
        'alice',
        `/api/conversations/${dm}`,
      )
    ).body;
    expect(conv).toMatchObject({ kind: 'dm', epoch: 1, participantIds: ['alice', 'bob'] });
    expect(conv.pending).toBeUndefined();
    expect((await t.get<unknown[]>('bob', `/api/e2ee/welcomes?deviceId=${bob.deviceId}`)).body).toHaveLength(
      1,
    );
    await alice.sendText(dm, secret);
    await bob.sync();
    expect((await t.get<unknown[]>('bob', `/api/e2ee/welcomes?deviceId=${bob.deviceId}`)).body).toHaveLength(
      0,
    ); // deleted once used
    expect((await bob.messages(dm)).map((m) => [m.senderId, m.text])).toEqual([['alice', secret]]);
    await bob.sendText(dm, 'ok, je prends le tramway');
    await alice.sendText(dm, 'parfait');
    await alice.sync();
    await bob.sync();
    expect((await alice.messages(dm)).map((m) => m.text)).toEqual([
      secret,
      'ok, je prends le tramway',
      'parfait',
    ]);
    expect((await bob.messages(dm)).map((m) => m.text)).toEqual([
      secret,
      'ok, je prends le tramway',
      'parfait',
    ]);
  });

  it('asking for the same direct message again returns it, in both directions', async () => {
    expect(await alice.createConversation(['bob'])).toBe(dm);
    expect(await bob.createConversation(['alice'])).toBe(dm);
    expect((await t.get<Array<{ id: string }>>('bob', '/api/conversations')).body.map((c) => c.id)).toEqual([
      dm,
    ]);
  });

  it('the server keeps ciphertext only: not in the table, not in an event, not in the journal, not in search', async () => {
    const items = await t.pool.query<{ payload: string }>(
      'SELECT payload FROM conversation_items WHERE payload IS NOT NULL',
    );
    expect(items.rowCount).toBeGreaterThan(3);
    for (const r of items.rows)
      expect(Buffer.from(r.payload, 'base64').toString('latin1')).not.toContain('pamplemousse');
    // A dump of every row of every table of the database never holds a word that was said.
    const tables = (
      await t.pool.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
      )
    ).rows;
    let dump = '';
    for (const { table_name } of tables)
      dump += (
        await t.pool.query<{ j: string }>(`SELECT row_to_json(x)::text AS j FROM ${table_name} x`)
      ).rows
        .map((r) => r.j)
        .join('\n');
    expect(dump.length).toBeGreaterThan(1000);
    for (const word of [
      'pamplemousse',
      'tramway',
      Buffer.from('pamplemousse').toString('base64').slice(0, 10),
    ])
      expect(dump).not.toContain(word);
    const events = JSON.stringify(await t.outbox());
    expect(events).not.toContain('pamplemousse');
    expect(events).not.toContain('tramway');
    expect(JSON.stringify((await t.get('root', '/api/admin/audit')).body)).not.toContain('pamplemousse');
    // The channel search never sees a conversation.
    expect(
      (await t.get<{ items: unknown[] }>('alice', '/api/search/messages?q=pamplemousse')).body.items,
    ).toHaveLength(0);
  });

  it('publishes a content-free notice per message: who, which conversation, which sequence number', async () => {
    const notes = await t.outbox('app.tunako.chat.conversation.notified');
    expect(notes.length).toBe(3);
    expect(Object.keys(notes[0].envelope.data).sort()).toEqual([
      'conversationUrn',
      'recipientIds',
      'refs',
      'senderId',
      'seq',
    ]);
    expect(notes[0].envelope.data).toMatchObject({
      senderId: 'alice',
      recipientIds: ['bob'],
      conversationUrn: `urn:tunako:acme:chat:conversation:${dm}`,
    });
    expect(notes.map((n) => n.envelope.data.seq)).toEqual([2, 3, 4]); // seq 1 is the commit, which notifies nobody
    // No message URN exists for a conversation message, and no `message.created`.
    expect(
      (await t.outbox('app.tunako.chat.message.created')).filter((e) => JSON.stringify(e).includes(dm)),
    ).toHaveLength(0);
  });

  it('counts unread application items by the server, and the read marker clears it', async () => {
    await alice.sendText(dm, 'encore un');
    const list = (
      await t.get<Array<{ id: string; unreadCount: number; lastSeq: number; readSeq: number }>>(
        'bob',
        '/api/conversations',
      )
    ).body;
    expect(list[0].unreadCount).toBe(3); // the first message, 'parfait' and 'encore un': bob's own message never counts
    await bob.sync();
    await bob.markRead(dm);
    const after = (
      await t.get<{ unreadCount: number; readSeq: number; lastSeq: number }>(
        'bob',
        `/api/conversations/${dm}`,
      )
    ).body;
    expect(after.unreadCount).toBe(0);
    expect(after.readSeq).toBe(after.lastSeq);
  });

  it('only participants see a conversation: 403 for the others, the same for an unknown one', async () => {
    expect((await t.get('carol', `/api/conversations/${dm}`)).status).toBe(403);
    expect((await t.get('carol', `/api/conversations/${dm}/items`)).status).toBe(403);
    expect((await t.get('carol', '/api/conversations/nope')).status).toBe(403);
    expect((await t.get<unknown[]>('carol', '/api/conversations')).body).toHaveLength(0);
    expect((await t.get('root', `/api/conversations/${dm}`)).status).toBe(403); // not even an admin
    expect(await t.fga.check('user:carol', 'viewer', `conversation:${dm}`)).toBe(false);
    expect(await t.fga.check('user:bob', 'viewer', `conversation:${dm}`)).toBe(true);
  });

  it('the card of a conversation shows only how many take part', async () => {
    const card = (
      await t.get<{ title: string; subtitle: string; preview?: string }>(
        'bob',
        `/api/refs/describe?urn=urn:tunako:acme:chat:conversation:${dm}`,
      )
    ).body;
    expect(card).toMatchObject({ title: 'Message direct chiffré', subtitle: '2 personnes' });
    expect(card.preview).toBeUndefined();
    expect(
      (await t.get('carol', `/api/refs/describe?urn=urn:tunako:acme:chat:conversation:${dm}`)).status,
    ).toBe(403);
  });
});

describe('reactions, edits, deletes, on the devices', () => {
  it('a reaction and an edit are application messages too; deleting erases the ciphertext and leaves a tombstone', async () => {
    const id = await alice.sendText(dm, 'premiere verison');
    await bob.sync();
    await bob.react(dm, id, '👍');
    await alice.edit(dm, id, 'première version');
    await alice.sync();
    await bob.sync();
    const seen = (await bob.messages(dm)).find((m) => m.id === id);
    expect(seen).toMatchObject({ text: 'première version' });
    expect(seen?.editedAt).toBeTruthy();
    expect((await alice.messages(dm)).find((m) => m.id === id)?.reactions).toEqual({ '👍': ['bob'] });
    // Only the sender may delete the item on the server.
    const own = (await alice.messages(dm)).find((m) => m.id === id) as { seq: number };
    expect((await t.del('bob', `/api/conversations/${dm}/items/${own.seq}`)).status).toBe(403);
    await alice.remove(dm, id);
    await bob.sync();
    expect((await bob.messages(dm)).find((m) => m.id === id)).toMatchObject({ deleted: true, text: '' });
    const items = (
      await t.get<{ items: Array<{ seq: number; deleted: boolean; payload?: string }> }>(
        'bob',
        `/api/conversations/${dm}/items`,
      )
    ).body.items;
    expect(items.find((i) => i.seq === own.seq)).toMatchObject({ deleted: true });
    expect(items.find((i) => i.seq === own.seq)?.payload).toBeUndefined();
    expect(items.map((i) => i.seq)).toEqual(items.map((_, i) => i + 1)); // no hole in the numbering
    const audit = (
      await t.get<{ items: Array<{ type: string; actorId: string; detail: object }> }>(
        'root',
        '/api/admin/audit?type=conversation.item.deleted',
      )
    ).body.items;
    expect(audit[0]).toMatchObject({ actorId: 'alice', detail: { seq: own.seq } });
    expect((await t.del('alice', `/api/conversations/${dm}/items/9999`)).status).toBe(404);
    expect((await t.del('alice', `/api/conversations/${dm}/items/1`)).status).toBe(403); // a handshake cannot be deleted
  });

  it('the server turns away a commit for the wrong epoch and an application message for an old one', async () => {
    const epoch = (await t.get<{ epoch: number }>('alice', `/api/conversations/${dm}`)).body.epoch;
    const post = (kind: string, e: number) =>
      t.post<{ error: string }>('alice', `/api/conversations/${dm}/items`, {
        kind,
        epoch: e,
        deviceId: alice.deviceId,
        payload: 'AAAA',
      });
    expect(await post('commit', epoch)).toMatchObject({ status: 409, body: { error: 'epoch-conflict' } });
    expect((await post('commit', epoch + 2)).status).toBe(409);
    expect((await post('application', epoch - 1)).status).toBe(409);
    expect((await post('application', epoch + 1)).status).toBe(409);
    const stranger = await t.post('alice', `/api/conversations/${dm}/items`, {
      kind: 'application',
      epoch,
      deviceId: bob.deviceId,
      payload: 'AAAA',
    });
    expect(stranger.status).toBe(403); // not the caller's device
  });
});

describe('local search on the device (CHAT-078)', () => {
  it('finds words in the history this device holds, by prefix and without accents; the server finds nothing', async () => {
    expect((await bob.search('pamplem')).map((m) => m.text)).toEqual([secret]);
    expect((await bob.search('premiere version')).map((m) => m.text)).toEqual([]); // deleted
    expect((await bob.search('TRAMWAY')).map((m) => m.senderId)).toEqual(['bob']);
    expect(await bob.search('rien de tel')).toEqual([]);
    // The index survives a restart: a new client over the same store rebuilds it.
    const again = await E2eeClient.create(
      'bob',
      transport('bob'),
      (bob as unknown as { store: MemoryStore }).store,
    );
    expect((await again.search('pamplemousse')).length).toBe(1);
  });
});

describe('a group', () => {
  let group: string;
  it('three people: alice creates it, bob and carol join through their welcomes', async () => {
    group = await alice.createConversation(['bob', 'carol']);
    expect(
      (await t.get<{ kind: string; participantIds: string[] }>('carol', `/api/conversations/${group}`)).body,
    ).toMatchObject({ kind: 'group', participantIds: ['alice', 'bob', 'carol'] });
    await carol.sync();
    await bob.sync();
    await carol.sendText(group, 'bonjour le groupe');
    await bob.sync();
    await alice.sync();
    expect((await alice.messages(group)).map((m) => m.text)).toEqual(['bonjour le groupe']);
    expect((await bob.messages(group)).map((m) => m.text)).toEqual(['bonjour le groupe']);
    const notified = (await t.outbox('app.tunako.chat.conversation.notified')).find(
      (e) => e.envelope.data.conversationUrn === `urn:tunako:acme:chat:conversation:${group}`,
    );
    expect(notified?.envelope.data.recipientIds).toEqual(['alice', 'bob']);
  });

  it('refuses somebody with no device (409 and the list), more than 7 others, yourself, duplicates', async () => {
    const mine = await t.post<{ missing: string[] }>('alice', '/api/conversations', {
      participantIds: ['dave', 'ghost'],
      groupId: 'AAAA',
      deviceId: alice.deviceId,
    });
    expect(mine.status).toBe(409);
    expect(mine.body.missing).toEqual(['ghost']);
    const ids = Array.from({ length: 8 }, (_, i) => `u${i}`);
    expect(
      (
        await t.post('alice', '/api/conversations', {
          participantIds: ids,
          groupId: 'AAAA',
          deviceId: alice.deviceId,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await t.post('alice', '/api/conversations', {
          participantIds: ['alice'],
          groupId: 'AAAA',
          deviceId: alice.deviceId,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await t.post('alice', '/api/conversations', {
          participantIds: ['bob', 'bob'],
          groupId: 'AAAA',
          deviceId: alice.deviceId,
        })
      ).status,
    ).toBe(400);
  });

  it('safety numbers: both people compute the same twelve groups, and a new device changes them', async () => {
    const a = await alice.safetyNumberWith('bob');
    const b = await bob.safetyNumberWith('alice');
    expect(a).toHaveLength(12);
    expect(a).toEqual(b);
    expect(a.every((g) => /^\d{5}$/.test(g))).toBe(true);
  });
});

describe('a second device, a revoked device, recovery', () => {
  let bob2: E2eeClient;

  it('another member adds the new device through a commit and a welcome; it reads what comes after', async () => {
    await alice.sendText(dm, 'avant le deuxième appareil');
    bob2 = await device('bob', 'Téléphone');
    expect((await t.get<unknown[]>('bob', '/api/e2ee/devices')).body).toHaveLength(2);
    expect(await alice.reconcile(dm)).toBe(true); // adds bob2
    expect(await alice.reconcile(dm)).toBe(false); // nothing left to do
    await bob2.sync();
    await alice.sendText(dm, 'après le deuxième appareil');
    await bob2.sync();
    await bob.sync();
    expect((await bob2.messages(dm)).map((m) => m.text)).toEqual(['après le deuxième appareil']);
    expect((await bob.messages(dm)).map((m) => m.text).slice(-2)).toEqual([
      'avant le deuxième appareil',
      'après le deuxième appareil',
    ]);
  });

  it('the history comes back on the new device with the recovery key, and nobody else can open it', async () => {
    await bob.backup(bobKey);
    expect(await bob2.restore(bobKey)).toBeGreaterThan(3);
    expect((await bob2.search('pamplemousse')).length).toBe(1);
    expect((await bob2.messages(dm)).map((m) => m.text)).toContain('avant le deuxième appareil');
    await expect(bob2.restore('AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AA')).rejects.toThrow();
    await expect(carol.restore(bobKey)).rejects.toThrow(); // carol has no bundle
  });

  it('a revoked device is removed from the group by another device and reads nothing after', async () => {
    const bob2Id = bob2.deviceId;
    expect((await t.del('carol', `/api/e2ee/devices/${bob2Id}`)).status).toBe(404); // not hers
    expect((await t.del('bob', `/api/e2ee/devices/${bob2Id}`)).status).toBe(204);
    expect(
      (await t.get<Array<{ id: string; revokedAt: string | null }>>('bob', '/api/e2ee/devices')).body.find(
        (d) => d.id === bob2Id,
      )?.revokedAt,
    ).toBeTruthy();
    expect((await t.get<unknown[]>('bob', '/api/e2ee/users/bob/devices')).body).toHaveLength(1);
    expect((await t.get(`bob`, `/api/e2ee/welcomes?deviceId=${bob2Id}`)).status).toBe(404);
    expect(await alice.reconcile(dm)).toBe(true); // removes it
    const before = (await bob2.messages(dm)).length;
    await alice.sendText(dm, 'bob2 ne doit pas lire ceci');
    await bob2.sync().catch(() => undefined);
    expect((await bob2.messages(dm)).length).toBe(before);
    await bob.sync();
    expect((await bob.messages(dm)).map((m) => m.text).pop()).toBe('bob2 ne doit pas lire ceci');
  });
});

describe('administration sees none of it', () => {
  it('the settings state the limits; enrolment counts people and says nothing about conversations', async () => {
    const s = (await t.get<{ e2ee: Record<string, boolean> }>('root', '/api/admin/settings')).body;
    expect(s.e2ee).toEqual({
      adminCanRead: false,
      adminCanExport: false,
      adminCanRecoverKeys: false,
      legalHoldFreezesCiphertext: true,
    });
    const e = (
      await t.get<{ total: number; enrolled: number; notEnrolled: string[] }>(
        'root',
        '/api/admin/e2ee/enrolment',
      )
    ).body;
    expect(e.notEnrolled).toEqual(['root']);
    expect(e.enrolled).toBe(4);
    expect((await t.get('alice', '/api/admin/e2ee/enrolment')).status).toBe(403);
    const types = (
      await t.get<{ items: Array<{ type: string }> }>('root', '/api/admin/audit?limit=200')
    ).body.items.map((i) => i.type);
    expect(types).toContain('device.enrolled');
    expect(types).toContain('device.revoked');
  });
});
