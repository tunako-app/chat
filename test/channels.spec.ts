import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startChat, type TestChat } from './helpers';

interface Chan {
  id: string;
  urn: string;
  name: string;
  kind: string;
  joined: boolean;
  role: string | null;
  memberCount: number;
  archived: boolean;
  unreadCount: number;
}
interface Member {
  userId: string;
  role: string;
}

let t: TestChat;
beforeAll(async () => {
  t = await startChat();
  for (const u of ['alice', 'bob', 'carol', 'dave']) await t.member(u);
  await t.member('root', { admin: true });
});
afterAll(() => t.stop());

const make = (user: string, name: string, visibility = 'public', extra: object = {}) =>
  t.post<Chan>(user, '/api/channels', { name, visibility, ...extra });

describe('creating channels', () => {
  it('a public channel is readable by the organization, the creator owns it and has joined', async () => {
    const r = await make('alice', 'general', 'public', { description: 'Everything' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      name: 'general',
      kind: 'public',
      joined: true,
      role: 'owner',
      memberCount: 1,
    });
    expect(r.body.urn).toBe(`urn:tunako:acme:chat:channel:${r.body.id}`);
    // Bob never joined but may read it: the `org` tuple.
    expect((await t.get('bob', `/api/channels/${r.body.id}`)).status).toBe(200);
    expect((await t.get('bob', `/api/channels/${r.body.id}/messages`)).status).toBe(200);
    // ... and it is not in his sidebar until he joins.
    const mine = await t.get<Chan[]>('bob', '/api/channels');
    expect(mine.body.map((c) => c.name)).toEqual(['Tunako']);
  });

  it('announces the channel through the outbox', async () => {
    const e = (await t.outbox('app.tunako.chat.channel.created')).find(
      (x) => x.envelope.data.name === 'general',
    );
    expect(e?.envelope.data).toMatchObject({ visibility: 'public', createdBy: 'alice' });
  });

  it('checks the name: no space, lower case, unique', async () => {
    expect((await make('alice', 'Has Space')).status).toBe(400);
    expect((await make('alice', 'Upper')).status).toBe(400);
    expect((await make('bob', 'general')).status).toBe(409);
    expect((await make('bob', 'GENERAL'.toLowerCase())).status).toBe(409);
  });

  it('a private channel is visible to its roster only and answers 403 the same way as a missing one', async () => {
    const r = await make('alice', 'direction', 'private', { memberIds: ['bob'] });
    expect(r.status).toBe(201);
    expect((await t.get('bob', `/api/channels/${r.body.id}`)).status).toBe(200);
    expect((await t.get('carol', `/api/channels/${r.body.id}`)).status).toBe(403);
    expect((await t.get('carol', '/api/channels/nope')).status).toBe(403);
    expect((await t.get('carol', `/api/channels/${r.body.id}/messages`)).status).toBe(403);
    // Not even an admin reads it (the admin's list shows numbers, no content).
    expect((await t.get('root', `/api/channels/${r.body.id}/messages`)).status).toBe(403);
  });

  it('the creation rule is an admin setting', async () => {
    await t.put('root', '/api/admin/settings', {
      channelCreation: 'admins',
      guests: { maxDurationDays: 30, channelIds: [] },
    });
    expect((await make('alice', 'closed')).status).toBe(403);
    expect((await make('root', 'by-admin')).status).toBe(201);
    expect((await t.get<{ canCreateChannel: boolean }>('alice', '/api/config')).body.canCreateChannel).toBe(
      false,
    );
    await t.put('root', '/api/admin/settings', {
      channelCreation: 'everyone',
      guests: { maxDurationDays: 30, channelIds: [] },
    });
  });
});

describe('the directory, joining and leaving', () => {
  let pub: Chan;
  beforeAll(async () => {
    pub = (await make('alice', 'salon-pro-2027', 'public', { description: 'Le salon de mars' })).body;
  });

  it('lists public channels and never a private one the caller is not on', async () => {
    const all = (await t.get<{ items: Chan[] }>('carol', '/api/channel-directory')).body.items.map(
      (c) => c.name,
    );
    expect(all).toContain('salon-pro-2027');
    expect(all).not.toContain('direction');
    const mine = (
      await t.get<{ items: Chan[] }>('alice', '/api/channel-directory?visibility=private')
    ).body.items.map((c) => c.name);
    expect(mine).toContain('direction');
    const found = (await t.get<{ items: Chan[] }>('carol', '/api/channel-directory?q=salon')).body.items;
    expect(found.map((c) => c.name)).toEqual(['salon-pro-2027']);
  });

  it('pages the directory', async () => {
    const page = (
      await t.get<{ items: Chan[]; nextCursor: string | null }>('carol', '/api/channel-directory?limit=1')
    ).body;
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).not.toBeNull();
    const next = (
      await t.get<{ items: Chan[] }>('carol', `/api/channel-directory?limit=1&cursor=${page.nextCursor}`)
    ).body;
    expect(next.items[0].name).not.toBe(page.items[0].name);
  });

  it('joining is idempotent and puts the channel in the sidebar; leaving takes it out of the roster only', async () => {
    expect((await t.post<Chan>('carol', `/api/channels/${pub.id}/join`)).status).toBe(200);
    expect((await t.post<Chan>('carol', `/api/channels/${pub.id}/join`)).body.joined).toBe(true);
    expect((await t.get<Chan[]>('carol', '/api/channels')).body.map((c) => c.name)).toContain(
      'salon-pro-2027',
    );
    expect((await t.get<Member[]>('alice', `/api/channels/${pub.id}/members`)).body).toHaveLength(2);
    expect((await t.post('carol', `/api/channels/${pub.id}/leave`)).status).toBe(204);
    expect((await t.get<Chan>('carol', `/api/channels/${pub.id}`)).body.joined).toBe(false);
    expect((await t.get('carol', `/api/channels/${pub.id}/messages`)).status).toBe(200);
  });

  it('a private channel cannot be joined', async () => {
    const priv = (await t.get<{ items: Chan[] }>('alice', '/api/channel-directory?visibility=private')).body
      .items[0];
    expect((await t.post('carol', `/api/channels/${priv.id}/join`)).status).toBe(403);
  });

  it('the last owner cannot leave while others remain', async () => {
    await t.post('dave', `/api/channels/${pub.id}/join`);
    expect((await t.post('alice', `/api/channels/${pub.id}/leave`)).status).toBe(400);
    expect((await t.patch('alice', `/api/channels/${pub.id}/members/dave`, { role: 'owner' })).status).toBe(
      200,
    );
    expect((await t.post('alice', `/api/channels/${pub.id}/leave`)).status).toBe(204);
    // A public channel stays readable and in the directory after the owner left.
    expect((await t.get('alice', `/api/channels/${pub.id}`)).status).toBe(200);
  });
});

describe('members, rename, archive, delete', () => {
  let ch: Chan;
  beforeAll(async () => {
    ch = (await make('alice', 'projet-x', 'private')).body;
  });

  it('only the owner adds people to a private channel; an unknown user is 404', async () => {
    expect((await t.post('bob', `/api/channels/${ch.id}/members`, { userIds: ['carol'] })).status).toBe(403);
    expect((await t.post('alice', `/api/channels/${ch.id}/members`, { userIds: ['ghost'] })).status).toBe(
      404,
    );
    const r = await t.post<Member[]>('alice', `/api/channels/${ch.id}/members`, {
      userIds: ['bob', 'carol'],
    });
    expect(r.status).toBe(200);
    expect(r.body.map((m) => m.userId)).toEqual(['alice', 'bob', 'carol']);
    expect((await t.get('carol', `/api/channels/${ch.id}`)).status).toBe(200);
  });

  it('adds the current members of an ID group once', async () => {
    await t.grant([{ user: 'user:dave', relation: 'member', object: 'team:ops' }]);
    const r = await t.post<Member[]>('alice', `/api/channels/${ch.id}/members`, { teamIds: ['ops'] });
    expect(r.body.map((m) => m.userId)).toContain('dave');
  });

  it('removing a member deletes their rights, an owner keeps at least one owner', async () => {
    expect((await t.del('alice', `/api/channels/${ch.id}/members/dave`)).status).toBe(204);
    expect((await t.get('dave', `/api/channels/${ch.id}`)).status).toBe(403);
    expect((await t.patch('alice', `/api/channels/${ch.id}/members/alice`, { role: 'member' })).status).toBe(
      400,
    );
  });

  it('renames, describes and archives (read only), and announces the archive', async () => {
    expect((await t.patch('bob', `/api/channels/${ch.id}`, { name: 'x' })).status).toBe(403);
    const r = await t.patch<Chan>('alice', `/api/channels/${ch.id}`, { name: 'projet-y', description: 'Y' });
    expect(r.body.name).toBe('projet-y');
    expect((await t.patch('alice', `/api/channels/${ch.id}`, { name: 'general' })).status).toBe(409);
    await t.patch('alice', `/api/channels/${ch.id}`, { archived: true });
    expect((await t.post('alice', `/api/channels/${ch.id}/messages`, { text: 'hi' })).status).toBe(403);
    expect((await t.get('alice', `/api/channels/${ch.id}/messages`)).status).toBe(200);
    const e = (await t.outbox('app.tunako.chat.channel.archived')).find((x) => x.subject === ch.urn);
    expect(e?.envelope.data).toMatchObject({ deleted: false, retainFilesDays: 0 });
    expect((await t.get<Chan[]>('alice', '/api/channels')).body.map((c) => c.name)).not.toContain('projet-y');
    expect((await t.get<Chan[]>('alice', '/api/channels?archived=true')).body.map((c) => c.name)).toContain(
      'projet-y',
    );
    await t.patch('alice', `/api/channels/${ch.id}`, { archived: false });
    expect((await t.post('alice', `/api/channels/${ch.id}/messages`, { text: 'hi' })).status).toBe(201);
  });

  it('deleting hides the channel at once, keeps the Drive folder 90 days, and purges for good after', async () => {
    const d = (await make('alice', 'ephemere')).body;
    await t.post('alice', `/api/channels/${d.id}/messages`, { text: 'bye' });
    expect((await t.del('bob', `/api/channels/${d.id}`)).status).toBe(403);
    expect((await t.del('alice', `/api/channels/${d.id}`)).status).toBe(204);
    expect((await t.get('alice', `/api/channels/${d.id}`)).status).toBe(403);
    const e = (await t.outbox('app.tunako.chat.channel.archived')).find((x) => x.subject === d.urn);
    expect(e?.envelope.data).toMatchObject({ deleted: true, retainFilesDays: 90 });
    // 90 days later the sweep purges it and tells the hub.
    await t.pool.query("UPDATE channels SET deleted_at = now() - interval '91 days' WHERE id = $1", [d.id]);
    await t.maintenance.purge();
    expect((await t.outbox('app.tunako.chat.channel.deleted')).map((x) => x.subject)).toContain(d.urn);
    expect((await t.outbox('app.tunako.chat.message.deleted')).length).toBeGreaterThan(0);
    // The name is free again.
    expect((await make('bob', 'ephemere')).status).toBe(201);
  });
});

describe('the Tunako channel', () => {
  it('every person has one, system kind, first in the list, and nobody can post, rename or delete it', async () => {
    const mine = (await t.get<Chan[]>('bob', '/api/channels')).body;
    expect(mine[0]).toMatchObject({ name: 'Tunako', kind: 'system', role: 'owner' });
    const id = mine[0].id;
    expect((await t.post('bob', `/api/channels/${id}/messages`, { text: 'hello' })).status).toBe(403);
    expect((await t.patch('bob', `/api/channels/${id}`, { name: 'x' })).status).toBe(400);
    expect((await t.del('bob', `/api/channels/${id}`)).status).toBe(400);
    expect((await t.get('carol', `/api/channels/${id}`)).status).toBe(403);
  });
});
