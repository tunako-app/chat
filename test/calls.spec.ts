import { jwtVerify } from 'jose';
import { RoomServiceClient } from 'livekit-server-sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startChat, type TestChat } from './helpers';

interface Call {
  id: string;
  urn: string;
  title: string;
  channelId: string | null;
  participants: Array<{ userId: string | null; name: string; guest: boolean; leftAt: string | null }>;
  endedAt: string | null;
  durationSeconds: number | null;
  guestLink: boolean;
  startedBy: string;
}
interface Join {
  url: string;
  token: string;
  room: string;
  identity: string;
  expiresAt: string;
  call: Call;
}

let t: TestChat;
let ch: string;
let rooms: RoomServiceClient;
beforeAll(async () => {
  t = await startChat();
  for (const u of ['alice', 'bob', 'carol']) await t.member(u);
  await t.member('root', { admin: true });
  ch = (
    await t.post<{ id: string }>('alice', '/api/channels', {
      name: 'salon-pro-2027',
      visibility: 'public',
      memberIds: ['bob'],
    })
  ).body.id;
  rooms = new RoomServiceClient(
    t.chatCfg.livekit.apiUrl,
    t.chatCfg.livekit.apiKey,
    t.chatCfg.livekit.apiSecret,
  );
});
afterAll(() => t.stop());

const secret = () => new TextEncoder().encode(t.chatCfg.livekit.apiSecret);

describe('starting and joining a call (real LiveKit)', () => {
  let call: Call;

  it('starts a call in a channel: one room, the same call for a second start', async () => {
    const r = await t.post<Call>('alice', '/api/calls', { channelId: ch });
    expect(r.status).toBe(201);
    call = r.body;
    expect(call).toMatchObject({
      title: '#salon-pro-2027',
      channelId: ch,
      startedBy: 'alice',
      endedAt: null,
    });
    expect(call.urn).toBe(`urn:tunako:acme:chat:call:${call.id}`);
    expect((await rooms.listRooms()).map((x) => x.name)).toContain(call.id);
    const again = await t.post<Call>('bob', '/api/calls', { channelId: ch });
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(call.id);
    expect((await t.get<{ activeCallUrn: string }>('bob', `/api/channels/${ch}`)).body.activeCallUrn).toBe(
      call.urn,
    );
  });

  it('needs exactly one target and the right to be there', async () => {
    expect((await t.post('alice', '/api/calls', {})).status).toBe(400);
    expect((await t.post('alice', '/api/calls', { channelId: ch, title: 'x' })).status).toBe(400);
    const priv = (
      await t.post<{ id: string }>('alice', '/api/channels', { name: 'direction', visibility: 'private' })
    ).body.id;
    expect((await t.post('carol', '/api/calls', { channelId: priv })).status).toBe(403);
    expect((await t.post('carol', '/api/calls', { conversationId: 'nope' })).status).toBe(403);
    expect((await t.post('carol', '/api/calls', { eventUrn: 'urn:tunako:acme:mail:event:e1' })).status).toBe(
      403,
    );
    const room = await t.post<Call>('carol', '/api/calls', { title: 'Point rapide' });
    expect(room.status).toBe(201);
    expect(room.body.title).toBe('Point rapide');
    expect((await t.get('bob', `/api/calls/${room.body.id}`)).status).toBe(403); // a room of its own: its host only
  });

  it('a call from a calendar event follows the event (Mail viewer), and ends when the event is cancelled', async () => {
    await t.grant([{ user: 'user:bob', relation: 'attendee', object: 'event:e1' }]);
    const r = await t.post<Call>('bob', '/api/calls', { eventUrn: 'urn:tunako:acme:mail:event:e1' });
    expect(r.status).toBe(201);
    const joined = await t.post<Join>('bob', `/api/calls/${r.body.id}/join`);
    expect(joined.status).toBe(200);
    await t.publish('app.tunako.mail.event.cancelled', 'urn:tunako:acme:mail:event:e1', {
      eventUrn: 'urn:tunako:acme:mail:event:e1',
      calendarUrn: 'urn:tunako:acme:mail:calendar:c1',
      title: 'Point',
      start: '2026-12-12T10:00:00Z',
      end: '2026-12-12T11:00:00Z',
      allDay: false,
      organizerId: 'bob',
      attendeeUserIds: [],
      refs: [],
    } as never);
    expect((await t.get<Call>('bob', `/api/calls/${r.body.id}`)).body.endedAt).not.toBeNull();
  });

  it('a member gets a signed LiveKit token for the room, with their identity and the rights to publish', async () => {
    const j = await t.post<Join>('bob', `/api/calls/${call.id}/join`);
    expect(j.status).toBe(200);
    expect(j.body).toMatchObject({ url: 'ws://127.0.0.1:5134', room: call.id, identity: 'bob' });
    const { payload } = await jwtVerify(j.body.token, secret(), { issuer: t.chatCfg.livekit.apiKey });
    expect(payload.sub).toBe('bob');
    expect(payload.name).toBe('Bob');
    expect(payload.video).toMatchObject({
      room: call.id,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
    });
    expect((payload.exp as number) - (payload.nbf as number)).toBeLessThanOrEqual(24 * 3600);
    expect((await t.post('carol', `/api/calls/${call.id}/join`)).status).toBe(200); // a public channel: readers may join
    const now = (await t.get<Call>('alice', `/api/calls/${call.id}`)).body;
    expect(now.participants.map((p) => p.name).sort()).toEqual(['Bob', 'Carol']);
  });

  it('refuses a join beyond the cap the admin set (call-full), but lets a present member rejoin', async () => {
    await t.put('root', '/api/admin/settings', {
      channelCreation: 'everyone',
      guests: { maxDurationDays: 30, channelIds: [] },
      calls: { maxParticipants: 2 },
    });
    expect((await t.post('alice', `/api/calls/${call.id}/join`)).body).toMatchObject({ error: 'call-full' });
    expect((await t.post('bob', `/api/calls/${call.id}/join`)).status).toBe(200);
    expect(
      (
        await t.put('root', '/api/admin/settings', {
          channelCreation: 'everyone',
          guests: { maxDurationDays: 30, channelIds: [] },
          calls: { maxParticipants: 100_000 },
        })
      ).status,
    ).toBe(400);
    await t.put('root', '/api/admin/settings', {
      channelCreation: 'everyone',
      guests: { maxDurationDays: 30, channelIds: [] },
      calls: { maxParticipants: null },
    });
    expect(
      (
        await t.get<{ calls: { capacityEstimate: number; capacityBasis: string } }>(
          'root',
          '/api/admin/settings',
        )
      ).body.calls.capacityBasis,
    ).toMatch(/cores/);
  });

  it('LiveKit tells Chat who left; the last one leaving ends the call, posts the summary and publishes call.ended', async () => {
    expect(
      (
        await t.webhook({
          event: 'participant_left',
          room: { name: call.id },
          participant: { identity: 'carol' },
        })
      ).status,
    ).toBe(200);
    expect((await t.get<Call>('alice', `/api/calls/${call.id}`)).body.endedAt).toBeNull();
    await t.webhook({ event: 'participant_left', room: { name: call.id }, participant: { identity: 'bob' } });
    const ended = (await t.get<Call>('alice', `/api/calls/${call.id}`)).body;
    expect(ended.endedAt).not.toBeNull();
    expect(ended.participants.map((p) => p.name).sort()).toEqual(['Bob', 'Carol']);
    expect((await t.post('bob', `/api/calls/${call.id}/join`)).body).toMatchObject({ error: 'call-ended' });
    const e = (await t.outbox('app.tunako.chat.call.ended')).find((x) => x.subject === call.urn);
    expect(e?.envelope.data).toMatchObject({
      channelUrn: expect.stringContaining(ch),
      startedBy: 'alice',
      recordingFileUrn: null,
    });
    expect(e?.envelope.data.participants).toHaveLength(2);
    const summary = (
      await t.get<{
        items: Array<{
          kind: string;
          text: string;
          call: { durationSeconds: number; participantIds: string[] };
        }>;
      }>('bob', `/api/channels/${ch}/messages`)
    ).body.items.pop();
    expect(summary).toMatchObject({ kind: 'call-summary', call: { participantIds: ['bob', 'carol'] } });
    expect(summary?.text).toMatch(/^Appel terminé · \d+ min/);
    await t.webhook({ event: 'room_finished', room: { name: call.id } }); // a second end changes nothing
    expect((await t.outbox('app.tunako.chat.call.ended')).filter((x) => x.subject === call.urn)).toHaveLength(
      1,
    );
    expect((await rooms.listRooms()).map((x) => x.name)).not.toContain(call.id);
    // The place is free again: a new start is a new call.
    expect((await t.post<Call>('alice', '/api/calls', { channelId: ch })).status).toBe(201);
  });

  it("the webhook needs LiveKit's signature", async () => {
    const body = JSON.stringify({ event: 'room_finished', room: { name: 'x' } });
    const bad = await fetch(`${t.url}/api/livekit/webhook`, {
      method: 'POST',
      headers: { Authorization: 'nope', 'content-type': 'application/webhook+json' },
      body,
    });
    expect(bad.status).toBe(401);
    const none = await fetch(`${t.url}/api/livekit/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/webhook+json' },
      body,
    });
    expect(none.status).toBe(401);
  });

  it('the host, a channel owner or an admin ends it for everybody; others cannot', async () => {
    const c = (await t.post<Call>('bob', '/api/calls', { title: 'Réunion' })).body;
    await t.post('bob', `/api/calls/${c.id}/join`);
    expect((await t.post('carol', `/api/calls/${c.id}/end`)).status).toBe(403);
    const ended = await t.post<Call>('bob', `/api/calls/${c.id}/end`);
    expect(ended.status).toBe(200);
    expect(ended.body.durationSeconds).toBeGreaterThanOrEqual(0);
    const owned = (await t.post<Call>('bob', '/api/calls', { channelId: ch })).body;
    expect((await t.post('carol', `/api/calls/${owned.id}/end`)).status).toBe(403);
    expect((await t.post('alice', `/api/calls/${owned.id}/end`)).status).toBe(200); // owner of the channel
  });
});

describe('external guests', () => {
  let call: Call;
  let link: { url: string; expiresAt: string };
  let token: string;

  beforeAll(async () => {
    call = (await t.post<Call>('alice', '/api/calls', { title: 'Salon, appel avec Verdier' })).body;
    await t.post('alice', `/api/calls/${call.id}/join`);
  });

  it('only the host makes the link; it expires within 24 hours and is opaque', async () => {
    expect((await t.post('bob', `/api/calls/${call.id}/guest-link`)).status).toBe(403);
    const r = await t.post<{ url: string; expiresAt: string }>('alice', `/api/calls/${call.id}/guest-link`);
    expect(r.status).toBe(201);
    link = r.body;
    token = link.url.split('/call/')[1];
    expect(link.url.startsWith('http://localhost:5101/call/')).toBe(true);
    expect(token.length).toBeGreaterThanOrEqual(40);
    const left = new Date(link.expiresAt).getTime() - Date.now();
    expect(left).toBeGreaterThan(23 * 3600_000);
    expect(left).toBeLessThanOrEqual(24 * 3600_000);
    expect((await t.get<Call>('alice', `/api/calls/${call.id}`)).body.guestLink).toBe(true);
    // Only the hash is stored.
    const row = await t.pool.query('SELECT guest_token_hash FROM calls WHERE id = $1', [call.id]);
    expect(row.rows[0].guest_token_hash).not.toContain(token);
  });

  it('the invitation page shows title, organizer, who is in, and nothing else; no sign-in', async () => {
    const r = await t.get<{ title: string; organizerName: string; present: string[]; expiresAt: string }>(
      null,
      `/api/public/calls/${token}`,
    );
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      title: 'Salon, appel avec Verdier',
      organizerName: 'Alice',
      present: ['Alice'],
    });
    expect(Object.keys(r.body).sort()).toEqual([
      'expiresAt',
      'organizerName',
      'present',
      'startedAt',
      'title',
    ]);
    expect((await t.get(null, '/api/public/calls/not-a-token')).status).toBe(404);
  });

  it('a guest joins with the name they typed, gets a token for this room that ends with the link', async () => {
    expect((await t.post(null, `/api/public/calls/${token}/join`, {})).status).toBe(400);
    const j = await t.post<Join>(null, `/api/public/calls/${token}/join`, { name: 'Nicolas Verdier' });
    expect(j.status).toBe(200);
    expect(j.body.identity).toMatch(/^guest:/);
    expect(new Date(j.body.expiresAt).getTime()).toBe(new Date(link.expiresAt).getTime());
    const { payload } = await jwtVerify(j.body.token, secret(), { issuer: t.chatCfg.livekit.apiKey });
    expect(payload.name).toBe('Nicolas Verdier');
    expect(payload.video).toMatchObject({ room: call.id, roomJoin: true });
    expect((payload.exp as number) * 1000).toBeLessThanOrEqual(new Date(link.expiresAt).getTime() + 1000);
    const now = (await t.get<Call>('alice', `/api/calls/${call.id}`)).body;
    expect(now.participants.find((p) => p.guest)).toMatchObject({ name: 'Nicolas Verdier', userId: null });
    expect((await t.get<{ present: string[] }>(null, `/api/public/calls/${token}`)).body.present).toEqual([
      'Alice',
      'Nicolas Verdier',
    ]);
  });

  it('a new link revokes the previous one; revoking disconnects the guests', async () => {
    const second = await t.post<{ url: string }>('alice', `/api/calls/${call.id}/guest-link`);
    const token2 = second.body.url.split('/call/')[1];
    expect((await t.get(null, `/api/public/calls/${token}`)).status).toBe(404);
    expect((await t.get(null, `/api/public/calls/${token2}`)).status).toBe(200);
    await t.post(null, `/api/public/calls/${token2}/join`, { name: 'Autre invité' });
    expect((await t.del('alice', `/api/calls/${call.id}/guest-link`)).status).toBe(204);
    expect((await t.get(null, `/api/public/calls/${token2}`)).status).toBe(404);
    expect(
      (await t.get<Call>('alice', `/api/calls/${call.id}`)).body.participants.filter(
        (p) => p.guest && p.leftAt === null,
      ),
    ).toHaveLength(0);
    token = (await t.post<{ url: string }>('alice', `/api/calls/${call.id}/guest-link`)).body.url.split(
      '/call/',
    )[1];
  });

  it('the guest access ends 24 hours after the link was made, while the call goes on for members', async () => {
    await t.post(null, `/api/public/calls/${token}/join`, { name: 'Retardataire' });
    await t.pool.query("UPDATE calls SET guest_link_expires_at = now() - interval '1 minute' WHERE id = $1", [
      call.id,
    ]);
    expect((await t.get(null, `/api/public/calls/${token}`)).status).toBe(410);
    expect((await t.post(null, `/api/public/calls/${token}/join`, { name: 'Trop tard' })).status).toBe(410);
    await t.maintenance.sweep();
    const now = (await t.get<Call>('alice', `/api/calls/${call.id}`)).body;
    expect(now.endedAt).toBeNull();
    expect(now.guestLink).toBe(false);
    expect(now.participants.filter((p) => p.guest)).toHaveLength(0);
  });

  it('the link dies with the call (410 for a call that just ended, then 404 once forgotten)', async () => {
    const link2 = (await t.post<{ url: string }>('alice', `/api/calls/${call.id}/guest-link`)).body.url.split(
      '/call/',
    )[1];
    await t.post('alice', `/api/calls/${call.id}/end`);
    expect((await t.get(null, `/api/public/calls/${link2}`)).status).toBe(404);
    expect((await t.post('alice', `/api/calls/${call.id}/guest-link`)).status).toBe(409);
  });

  it('rate limits the endpoints that need no sign-in', async () => {
    let last = 0;
    for (let i = 0; i < 40; i++) last = (await t.get(null, '/api/public/calls/probe')).status;
    expect(last).toBe(429);
  });
});

describe('conversation calls ring the others', () => {
  it('a call from a conversation is for its participants only (the conversation itself is made in e2ee.spec)', async () => {
    await t.pool.query(
      "INSERT INTO conversations (id, kind, group_id, created_by, pending) VALUES ('cv1', 'dm', 'g', 'alice', false)",
    );
    await t.pool.query(
      "INSERT INTO conversation_participants (conversation_id, user_id) VALUES ('cv1', 'alice'), ('cv1', 'bob')",
    );
    await t.grant([
      { user: 'user:alice', relation: 'participant', object: 'conversation:cv1' },
      { user: 'user:bob', relation: 'participant', object: 'conversation:cv1' },
    ]);
    const c = await t.post<Call>('alice', '/api/calls', { conversationId: 'cv1' });
    expect(c.status).toBe(201);
    expect((await t.post('bob', `/api/calls/${c.body.id}/join`)).status).toBe(200);
    expect((await t.post('carol', `/api/calls/${c.body.id}/join`)).status).toBe(403);
    await t.webhook({
      event: 'participant_left',
      room: { name: c.body.id },
      participant: { identity: 'bob' },
    });
    // The summary cannot go in the encrypted conversation: each person who was in gets it in their Tunako channel.
    const sys = (await t.get<Array<{ id: string }>>('bob', '/api/channels')).body[0];
    const msgs = (await t.get<{ items: Array<{ kind: string }> }>('bob', `/api/channels/${sys.id}/messages`))
      .body.items;
    expect(msgs.map((m) => m.kind)).toContain('call-summary');
    const e = (await t.outbox('app.tunako.chat.call.ended')).find((x) => x.subject === c.body.urn);
    expect(e?.envelope.data).toMatchObject({
      conversationUrn: 'urn:tunako:acme:chat:conversation:cv1',
      channelUrn: null,
    });
  });
});
