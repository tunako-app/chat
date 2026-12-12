import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { E2eeClient } from '../web/src/e2ee/client';
import { MemoryStore } from '../web/src/e2ee/store';
import { startChat, type TestChat, waitFor } from './helpers';

let t: TestChat;
beforeAll(async () => {
  t = await startChat();
  for (const u of ['camille.roux', 'sofia.lambert']) await t.member(u);
  await t.member('root', { admin: true });
});
afterAll(() => t.stop());

const archive = {
  channels: [
    {
      id: 'c1',
      displayName: 'Devis 2026',
      description: 'Suivi des devis',
      messages: [
        {
          id: 'm1',
          createdDateTime: '2025-03-04T09:12:00Z',
          from: { user: { displayName: 'Camille Roux', userPrincipalName: 'camille.roux@acme.example' } },
          body: { content: '<p>Voici la <b>v3</b></p>' },
          attachments: [{}],
          replies: [
            {
              id: 'r1',
              createdDateTime: '2025-03-04T10:00:00Z',
              from: {
                user: { displayName: 'Sofia Lambert', userPrincipalName: 'sofia.lambert@acme.example' },
              },
              body: { content: 'Merci' },
            },
          ],
        },
        {
          id: 'm2',
          createdDateTime: '2025-03-05T08:00:00Z',
          from: { user: { displayName: 'Nicolas Verdier', userPrincipalName: 'nicolas@verdier.example' } },
          body: { content: 'Bonjour' },
        },
      ],
    },
  ],
  chats: [
    {
      id: 'k1',
      members: [
        { userPrincipalName: 'camille.roux@acme.example' },
        { userPrincipalName: 'sofia.lambert@acme.example' },
      ],
      messages: [{ id: 'p1', createdDateTime: '2025-03-04T09:12:00Z', body: { content: 'secret' } }],
    },
  ],
};

const upload = async (source: string, body: string) => {
  const form = new FormData();
  form.append('source', source);
  form.append('file', new Blob([body]), 'teams.json');
  const res = await fetch(`${t.url}/api/admin/imports`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await t.token('root')}` },
    body: form,
  });
  return {
    status: res.status,
    body: (await res.json()) as {
      id: string;
      status: string;
      report: {
        channels: number;
        threads: number;
        messages: number;
        files: number;
        privateChats: number;
        privateParticipants: number;
        skippedParticipants: string[];
        errors: string[];
      };
    },
  };
};

describe('Teams import', () => {
  let id: string;
  it('is for admins; a file that is not a Teams export is refused', async () => {
    expect((await t.get('camille.roux', '/api/admin/imports')).status).toBe(403);
    expect((await upload('teams', 'not json')).status).toBe(400);
    expect((await upload('slack', JSON.stringify(archive))).status).toBe(400);
  });

  it('analyses without side effects: counts, and the people who have no device yet', async () => {
    const dev = await E2eeClient.create(
      'camille.roux',
      {
        get: (p) => t.call('camille.roux', 'GET', p).then((r) => r.body as never),
        post: (p, b) => t.call('camille.roux', 'POST', p, b).then((r) => r.body as never),
        put: (p, b) => t.call('camille.roux', 'PUT', p, b).then((r) => r.body as never),
        del: async () => undefined,
      },
      new MemoryStore(),
    );
    await dev.enrol('Portable', 'web');
    const r = await upload('teams', JSON.stringify(archive));
    expect(r.status).toBe(201);
    id = r.body.id;
    expect(r.body).toMatchObject({ status: 'analysed' });
    expect(r.body.report).toMatchObject({
      channels: 1,
      threads: 1,
      messages: 3,
      files: 1,
      privateChats: 1,
      privateParticipants: 2,
      skippedParticipants: ['sofia.lambert'],
    });
    expect(
      (await t.get<{ items: unknown[] }>('camille.roux', '/api/search/messages?q=v3')).body.items,
    ).toHaveLength(0);
    expect((await t.get<unknown[]>('root', '/api/admin/imports')).body).toHaveLength(1);
  });

  it('a run with private chats needs the acknowledgement, then imports channels and threads with the original author and date, once', async () => {
    expect((await t.post('root', `/api/admin/imports/${id}/run`, {})).status).toBe(400);
    const run = await t.post<{ status: string }>('root', `/api/admin/imports/${id}/run`, {
      confirmClearTextHandling: true,
    });
    expect(run.status).toBe(202);
    await waitFor(
      async () =>
        (await t.get<{ status: string }>('root', `/api/admin/imports/${id}`)).body.status === 'done',
    );
    const ch = (
      await t.get<{ items: Array<{ id: string; name: string }> }>(
        'camille.roux',
        '/api/channel-directory?q=devis',
      )
    ).body.items[0];
    expect(ch.name).toBe('devis-2026');
    const msgs = (
      await t.get<{
        items: Array<{ text: string; authorId: string; createdAt: string; replyCount: number }>;
      }>('camille.roux', `/api/channels/${ch.id}/messages`)
    ).body.items;
    expect(msgs.map((m) => [m.authorId, m.text])).toEqual([
      ['camille.roux', 'Voici la v3'],
      ['system', '[Nicolas Verdier] Bonjour'],
    ]);
    expect(msgs[0].createdAt).toBe('2025-03-04T09:12:00.000Z');
    expect(msgs[0].replyCount).toBe(1);
    expect(
      (await t.post('root', `/api/admin/imports/${id}/run`, { confirmClearTextHandling: true })).status,
    ).toBe(409);
    const report = (await t.get<{ report: { errors: string[] } }>('root', `/api/admin/imports/${id}`)).body
      .report;
    expect(report.errors[0]).toContain('conversations privées');
    // The private chat was written nowhere.
    expect((await t.pool.query("SELECT 1 FROM messages WHERE text LIKE '%secret%'")).rowCount).toBe(0);
    expect(
      (await t.get<{ items: unknown[] }>('camille.roux', '/api/search/messages?q=v3')).body.items,
    ).toHaveLength(1);
  });

  it('a second analysis and run do not duplicate; cancelling drops the archive', async () => {
    const again = await upload('teams', JSON.stringify(archive));
    await t.post('root', `/api/admin/imports/${again.body.id}/run`, { confirmClearTextHandling: true });
    await waitFor(
      async () =>
        (await t.get<{ status: string }>('root', `/api/admin/imports/${again.body.id}`)).body.status ===
        'done',
    );
    expect((await t.pool.query("SELECT 1 FROM messages WHERE kind = 'user'")).rowCount).toBe(3);
    const third = await upload('teams', JSON.stringify(archive));
    expect((await t.del('root', `/api/admin/imports/${third.body.id}`)).status).toBe(204);
    expect((await t.get<{ status: string }>('root', `/api/admin/imports/${third.body.id}`)).body.status).toBe(
      'cancelled',
    );
    expect((await t.get('root', '/api/admin/imports/nope')).status).toBe(404);
  });
});
