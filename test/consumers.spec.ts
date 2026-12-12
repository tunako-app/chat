import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startChat, type TestChat, waitFor } from './helpers';

interface Chan {
  id: string;
  name: string;
  kind: string;
  unreadCount: number;
}
interface Msg {
  id: string;
  kind: string;
  text: string;
  authorId: string;
  threadOf: string | null;
  taskUrn: string | null;
  cards: string[];
  actions: Array<{ id: string; app: string; method: string; path: string }>;
  former?: boolean;
}

// A stand-in for People: records what Chat asks of it, answers like the real one would.
let people: Server;
const peopleCalls: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];

let t: TestChat;
beforeAll(async () => {
  people = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      peopleCalls.push({ method: req.method ?? '', url: req.url ?? '', body: raw ? JSON.parse(raw) : {} });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/me/employee') res.end(JSON.stringify({ id: 'e-alice' }));
      else if (req.url === '/api/employees' && req.method === 'POST')
        res.end(JSON.stringify({ id: 'e-guest', urn: 'urn:tunako:acme:people:employee:e-guest' }));
      else if (req.url === '/api/teams') res.end(JSON.stringify([{ id: 'ops', leadId: 'lead' }]));
      else res.end('{}');
    });
  });
  await new Promise<void>((r) => people.listen(0, '127.0.0.1', r));
  const port = (people.address() as AddressInfo).port;
  t = await startChat({
    config: {
      enabledApps: ['id', 'chat', 'people'],
      appUrls: {
        ...(await import('@tunako/nest')).loadConfig({ app: 'chat', migrationsDir: '' }).appUrls,
        people: `http://127.0.0.1:${port}`,
      },
    },
  });
  for (const u of ['alice', 'bob', 'carol', 'lead', 'newbie']) await t.member(u);
  await t.member('root', { admin: true });
});
afterAll(async () => {
  await t.stop();
  await new Promise((r) => people.close(r));
});

const channels = async (user: string) => (await t.get<Chan[]>(user, '/api/channels')).body;
const names = async (user: string) =>
  (await channels(user)).filter((c) => c.kind !== 'system').map((c) => c.name);
const sysMessages = async (user: string) => {
  const sys = (await channels(user)).find((c) => c.kind === 'system') as Chan;
  return (await t.get<{ items: Msg[] }>(user, `/api/channels/${sys.id}/messages`)).body.items;
};
const urn = (type: string, id: string, app = 'tasks') => `urn:tunako:acme:${app}:${type}:${id}`;

describe('arrivals, team changes, departures', () => {
  let general: string;
  let ops: string;
  beforeAll(async () => {
    general = (await t.post<Chan>('alice', '/api/channels', { name: 'general', visibility: 'public' })).body
      .id;
    ops = (await t.post<Chan>('alice', '/api/channels', { name: 'ops', visibility: 'public' })).body.id;
    await t.post('alice', '/api/channels', { name: 'secret', visibility: 'private', memberIds: ['bob'] });
  });

  it('the admin sets default channels per team: public channels only, and the current members on request', async () => {
    const priv = (await t.get<{ items: Chan[] }>('alice', '/api/channel-directory?visibility=private')).body
      .items[0];
    expect(
      (await t.put('alice', '/api/admin/default-channels', { teamId: 'ops', channelIds: [general] })).status,
    ).toBe(403);
    expect(
      (await t.put('root', '/api/admin/default-channels', { teamId: 'ops', channelIds: [priv.id] })).status,
    ).toBe(400);
    expect(
      (await t.put('root', '/api/admin/default-channels', { teamId: 'ops', channelIds: ['nope'] })).status,
    ).toBe(400);
    await t.grant([{ user: 'user:carol', relation: 'member', object: 'team:ops' }]);
    const saved = await t.put<{ teamId: string; channelIds: string[] }>(
      'root',
      '/api/admin/default-channels',
      { teamId: 'ops', channelIds: [general, ops], applyToCurrentMembers: true },
    );
    expect(saved.body).toEqual({ teamId: 'ops', channelIds: [general, ops] });
    expect(await names('carol')).toEqual(['general', 'ops']);
    expect((await t.get<unknown[]>('root', '/api/admin/default-channels')).body).toEqual([
      { teamId: 'ops', channelIds: [general, ops] },
    ]);
  });

  it('an arrival joins the default channels of the team, welcomes, and reports to People', async () => {
    const data = {
      employeeUrn: urn('employee', 'e-newbie', 'people'),
      userId: 'newbie',
      name: 'Nina Newbie',
      jobTitle: 'Menuisière',
      teamUrn: urn('team', 'ops', 'people'),
      managerId: null,
      startDate: '2026-12-14',
      refs: [],
    };
    await t.publish('app.tunako.people.employee.joined', data.employeeUrn, data as never);
    await t.publish('app.tunako.people.employee.joined', data.employeeUrn, data as never); // a redelivery changes nothing
    expect(await names('newbie')).toEqual(['general', 'ops']);
    const welcome = await sysMessages('newbie');
    expect(welcome).toHaveLength(1);
    expect(welcome[0].text).toContain('#general');
    const reports = (await t.outbox('app.tunako.chat.lifecycle.reported')).filter(
      (e) => e.subject === data.employeeUrn,
    );
    expect(reports[0].envelope.data).toMatchObject({ phase: 'arrival', status: 'done', reason: null });
  });

  it('an arrival without an account yet is finished when ID announces the account', async () => {
    const employeeUrn = urn('employee', 'e-later', 'people');
    await t.publish('app.tunako.people.employee.joined', employeeUrn, {
      employeeUrn,
      userId: null,
      name: 'Luc Later',
      jobTitle: 'x',
      teamUrn: urn('team', 'ops', 'people'),
      managerId: null,
      startDate: '2026-12-14',
      refs: [],
    } as never);
    expect(await names('lead')).toEqual([]);
    await t.member('later');
    await t.publish('app.tunako.id.user.created', urn('user', 'later', 'id'), {
      userUrn: urn('user', 'later', 'id'),
      userId: 'later',
      name: 'Luc Later',
      email: 'l@x',
      kind: 'person',
      employeeUrn,
      refs: [],
    } as never);
    expect(await names('later')).toEqual(['general', 'ops']);
    expect(
      (await t.outbox('app.tunako.chat.lifecycle.reported')).some((e) => e.subject === employeeUrn),
    ).toBe(true);
  });

  it('a change of team adds and removes default channels, keeping the ones another team still gives', async () => {
    await t.put('root', '/api/admin/default-channels', { teamId: 'sales', channelIds: [general] });
    const employeeUrn = urn('employee', 'e-newbie', 'people');
    await t.publish('app.tunako.people.employee.team.changed', employeeUrn, {
      employeeUrn,
      userId: 'newbie',
      teamUrns: [urn('team', 'sales', 'people')],
      previousTeamUrns: [urn('team', 'ops', 'people')],
      jobTitle: 'x',
      refs: [],
    } as never);
    expect(await names('newbie')).toEqual(['general']); // #ops left, #general kept: sales gives it too
  });

  it('a departure leaves the private channels, keeps the messages under "Ancien salarié", closes the sessions, reports', async () => {
    await t.member('leaver');
    const secret = (
      await t.get<{ items: Chan[] }>('alice', '/api/channel-directory?visibility=private')
    ).body.items.find((c) => c.name === 'secret') as Chan;
    await t.post('alice', `/api/channels/${secret.id}/members`, { userIds: ['leaver'] });
    const m = (await t.post<Msg>('leaver', `/api/channels/${secret.id}/messages`, { text: 'au revoir' }))
      .body;
    await t.post('leaver', `/api/channels/${general}/join`);
    const employeeUrn = urn('employee', 'e-leaver', 'people');
    await t.publish('app.tunako.id.user.created', urn('user', 'leaver', 'id'), {
      userUrn: urn('user', 'leaver', 'id'),
      userId: 'leaver',
      name: 'Léo Leaver',
      email: 'l@x',
      kind: 'person',
      employeeUrn,
      refs: [],
    } as never);
    await t.publish('app.tunako.id.user.disabled', urn('user', 'leaver', 'id'), {
      userUrn: urn('user', 'leaver', 'id'),
      userId: 'leaver',
      reason: 'departed',
      refs: [],
    } as never);
    // Sessions are closed: the kit refuses the leaver's tokens from now on.
    expect((await t.get('leaver', '/api/channels')).status).toBe(401);
    const read = (await t.get<{ items: Msg[] }>('alice', `/api/channels/${secret.id}/messages`)).body.items;
    expect(read.find((x) => x.id === m.id)).toMatchObject({ text: 'au revoir', former: true });
    const roster = (
      await t.get<Array<{ userId: string; former: boolean }>>('alice', `/api/channels/${secret.id}/members`)
    ).body;
    expect(roster.map((x) => x.userId)).not.toContain('leaver'); // private channel left
    expect(
      (
        await t.get<Array<{ userId: string; former: boolean }>>('alice', `/api/channels/${general}/members`)
      ).body.find((x) => x.userId === 'leaver')?.former,
    ).toBe(true);
    const report = (await t.outbox('app.tunako.chat.lifecycle.reported')).find(
      (e) => e.subject === employeeUrn,
    );
    expect(report?.envelope.data).toMatchObject({ phase: 'departure', status: 'done' });
    // An immediate departure announced by People does the same without waiting for the account.
    const second = urn('employee', 'e-second', 'people');
    await t.member('second');
    await t.post('alice', `/api/channels/${secret.id}/members`, { userIds: ['second'] });
    await t.publish('app.tunako.people.employee.left', second, {
      employeeUrn: second,
      userId: 'second',
      endDate: '2026-12-12',
      immediate: true,
      refs: [],
    } as never);
    expect(
      (await t.get<Array<{ userId: string }>>('alice', `/api/channels/${secret.id}/members`)).body.map(
        (x) => x.userId,
      ),
    ).not.toContain('second');
  });
});

describe('tasks', () => {
  let ch: string;
  let source: Msg;
  beforeAll(async () => {
    ch = (
      await t.post<Chan>('alice', '/api/channels', {
        name: 'devis-2026',
        visibility: 'public',
        linkedProjectUrn: urn('project', 'p1'),
      })
    ).body.id;
    source = (
      await t.post<Msg>('alice', `/api/channels/${ch}/messages`, {
        text: 'Il faut chiffrer la charpente Morel',
      })
    ).body;
  });

  it('a task made from a message puts its card under the message, and "done" lands there too', async () => {
    const taskUrn = urn('task', 't1');
    await t.publish('app.tunako.tasks.task.created', taskUrn, {
      taskUrn,
      title: 'Chiffrer la charpente',
      createdBy: 'alice',
      sourceUrn: urn('message', source.id, 'chat'),
      projectUrn: urn('project', 'p1'),
      refs: [],
    } as never);
    const thread = (await t.get<{ replies: Msg[] }>('bob', `/api/messages/${source.id}/replies`)).body
      .replies;
    expect(thread).toHaveLength(1);
    expect(thread[0]).toMatchObject({
      kind: 'task',
      taskUrn,
      authorId: 'alice',
      text: 'Tâche créée : Chiffrer la charpente',
    });
    // The channel is linked to the project but the card is already in it: no second announcement.
    expect(
      (await t.get<{ items: Msg[] }>('bob', `/api/channels/${ch}/messages`)).body.items.filter(
        (m) => m.kind === 'task',
      ),
    ).toHaveLength(0);
    await t.publish('app.tunako.tasks.task.completed', taskUrn, {
      taskUrn,
      title: 'Chiffrer la charpente',
      completedBy: 'bob',
      sourceUrn: urn('message', source.id, 'chat'),
      refs: [],
    } as never);
    const after = (await t.get<{ replies: Msg[] }>('bob', `/api/messages/${source.id}/replies`)).body.replies;
    expect(after.map((m) => m.text)).toEqual([
      'Tâche créée : Chiffrer la charpente',
      'Tâche terminée : Chiffrer la charpente',
    ]);
  });

  it('a new task and a due date change of a linked project are announced in the channel', async () => {
    const taskUrn = urn('task', 't2');
    await t.publish('app.tunako.tasks.task.created', taskUrn, {
      taskUrn,
      title: 'Commander les vitrages',
      createdBy: 'alice',
      dueOn: '2026-12-18',
      projectUrn: urn('project', 'p1'),
      refs: [],
    } as never);
    await t.publish('app.tunako.tasks.task.due.changed', taskUrn, {
      taskUrn,
      title: 'Commander les vitrages',
      assigneeId: 'bob',
      projectUrn: urn('project', 'p1'),
      previousDueOn: '2026-12-18',
      dueOn: '2026-12-21',
      changedBy: 'alice',
      refs: [],
    } as never);
    const posts = (await t.get<{ items: Msg[] }>('bob', `/api/channels/${ch}/messages`)).body.items.filter(
      (m) => m.kind === 'task',
    );
    expect(posts.map((m) => m.text)).toEqual([
      'Nouvelle tâche : Commander les vitrages, échéance 2026-12-18',
      'Nouvelle échéance pour « Commander les vitrages » : 2026-12-21',
    ]);
    expect(posts[0].taskUrn).toBe(taskUrn);
  });

  it('an assigned task is a card with a "Marquer comme fait" button in the assignee\'s Tunako channel, once', async () => {
    const taskUrn = urn('task', 't3');
    const data = {
      taskUrn,
      title: 'Relire le contrat',
      assigneeId: 'carol',
      assignedBy: 'alice',
      reason: 'manual',
      dueOn: '2026-12-14',
      refs: [],
    };
    const e = await t.publish('app.tunako.tasks.task.assigned', taskUrn, data as never);
    await t.publish('app.tunako.tasks.task.assigned', taskUrn, data as never);
    const mine = (await sysMessages('carol')).filter((m) => m.taskUrn === taskUrn);
    expect(mine).toHaveLength(2); // two events, two assignments (a redelivery of the same event would be one)
    expect(mine[0]).toMatchObject({ kind: 'notification', cards: [taskUrn] });
    expect(mine[0].actions[0]).toMatchObject({
      id: 'done',
      app: 'tasks',
      method: 'POST',
      path: '/api/tasks/t3/complete',
    });
    expect(e.id).toBeTruthy();
    const self = { ...data, taskUrn: urn('task', 't4'), assigneeId: 'carol', assignedBy: 'carol' };
    await t.publish('app.tunako.tasks.task.assigned', self.taskUrn, self as never);
    expect((await sysMessages('carol')).filter((m) => m.taskUrn === self.taskUrn)).toHaveLength(0); // nobody is told about their own doing
  });

  it('a reminder and a handover arrive in the Tunako channel', async () => {
    const taskUrn = urn('task', 't5');
    await t.publish('app.tunako.tasks.task.reminded', taskUrn, {
      taskUrn,
      title: 'Rappeler Verdier',
      assigneeId: 'lead',
      dueOn: '2026-12-15',
      minutesBefore: 60,
      refs: [],
    } as never);
    await t.publish('app.tunako.tasks.handover.completed', urn('user', 'bob', 'id'), {
      fromUserId: 'bob',
      toUserId: 'lead',
      reason: 'departure',
      count: 2,
      tasks: [
        { taskUrn: urn('task', 'a'), title: 'Tâche A', projectUrn: null, dueOn: null },
        { taskUrn: urn('task', 'b'), title: 'Tâche B', projectUrn: null, dueOn: '2026-12-20' },
      ],
      refs: [],
    } as never);
    const msgs = await sysMessages('lead');
    expect(msgs.map((m) => m.text)).toEqual([
      'Rappel : Rappeler Verdier, échéance 2026-12-15',
      '2 tâches vous ont été transmises :\n- Tâche A\n- Tâche B',
    ]);
    expect(msgs[1].cards).toEqual([urn('task', 'a'), urn('task', 'b')]);
  });
});

describe('external guests of a channel', () => {
  let ch: string;
  beforeAll(async () => {
    ch = (await t.post<Chan>('alice', '/api/channels', { name: 'projet-verdier', visibility: 'private' }))
      .body.id;
  });

  it('guests are allowed per channel by the admin and for a limited time', async () => {
    const invite = (days: number) =>
      t.post<{ id: string; status: string; expiresAt: string; employeeUrn: string | null }>(
        'alice',
        `/api/channels/${ch}/guests`,
        { email: 'nicolas@verdier.example', name: 'Nicolas Verdier', days },
      );
    expect((await invite(5)).status).toBe(403); // this channel does not allow guests
    await t.put('root', '/api/admin/settings', {
      channelCreation: 'everyone',
      guests: { maxDurationDays: 10, channelIds: [ch], maxActive: 1 },
    });
    expect((await invite(11)).status).toBe(400);
    expect(
      (await t.post('carol', `/api/channels/${ch}/guests`, { email: 'x@y.z', name: 'X', days: 1 })).status,
    ).toBe(403);
    const ok = await invite(5);
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({
      status: 'pending',
      employeeUrn: 'urn:tunako:acme:people:employee:e-guest',
    });
    expect(new Date(ok.body.expiresAt).getTime() - Date.now()).toBeGreaterThan(4.9 * 86_400_000);
    // People was asked for a guest record sponsored by the caller, validated.
    const created = peopleCalls.find((c) => c.url === '/api/employees' && c.method === 'POST');
    expect(created?.body).toMatchObject({
      type: 'guest',
      email: 'nicolas@verdier.example',
      sponsorId: 'e-alice',
    });
    expect(peopleCalls.some((c) => c.url === '/api/employees/e-guest/validate')).toBe(true);
    expect((await invite(5)).status).toBe(409); // already invited
    expect(
      (
        await t.post('alice', `/api/channels/${ch}/guests`, {
          email: 'autre@verdier.example',
          name: 'A',
          days: 1,
        })
      ).status,
    ).toBe(409); // maxActive 1
    expect((await t.get<unknown[]>('alice', `/api/channels/${ch}/guests`)).body).toHaveLength(1);
  });

  it('the account announced by ID activates the invitation: the guest reads and writes this channel only, no Drive', async () => {
    await t.member('nicolas');
    await t.publish('app.tunako.id.user.created', urn('user', 'nicolas', 'id'), {
      userUrn: urn('user', 'nicolas', 'id'),
      userId: 'nicolas',
      name: 'Nicolas Verdier',
      email: 'nicolas@verdier.example',
      kind: 'guest',
      employeeUrn: 'urn:tunako:acme:people:employee:e-guest',
      refs: [],
    } as never);
    const guest = (
      await t.get<Array<{ status: string; userId: string }>>('alice', `/api/channels/${ch}/guests`)
    ).body[0];
    expect(guest).toMatchObject({ status: 'active', userId: 'nicolas' });
    const members = (
      await t.get<Array<{ userId: string; role: string; guestExpiresAt: string | null }>>(
        'alice',
        `/api/channels/${ch}/members`,
      )
    ).body;
    expect(members.find((m) => m.userId === 'nicolas')).toMatchObject({ role: 'guest' });
    expect(members.find((m) => m.userId === 'nicolas')?.guestExpiresAt).toBeTruthy();
    expect(await t.fga.check('user:nicolas', 'guest', `channel:${ch}`)).toBe(true);
    const g = await t.call<Msg>(
      'nicolas',
      'POST',
      `/api/channels/${ch}/messages`,
      { text: 'Bonjour, voir urn:tunako:acme:crm:account:a1' },
      {},
      { kind: 'guest' },
    );
    expect(g.status).toBe(201);
    const ev = (await t.outbox('app.tunako.chat.message.created')).find(
      (e) => e.subject === `urn:tunako:acme:chat:message:${g.body.id}`,
    );
    expect(ev?.envelope.data.refs).toEqual([]); // internal URNs of a guest's text are stripped
    expect(
      (
        await t.call(
          'nicolas',
          'POST',
          `/api/channels/${ch}/messages`,
          { text: 'plan', attachments: [{ fileUrn: urn('file', 'f9', 'drive') }] },
          {},
          { kind: 'guest' },
        )
      ).status,
    ).toBe(403);
    expect((await t.get('nicolas', `/api/channels/${ch}`)).status).toBe(200);
    const other = (await t.get<{ items: Chan[] }>('nicolas', '/api/channel-directory')).body.items.map(
      (c) => c.name,
    );
    expect(other).toContain('projet-verdier');
    expect(
      (
        await t.call(
          'nicolas',
          'POST',
          `/api/channels/${(await t.get<{ items: Chan[] }>('alice', '/api/channel-directory?q=general')).body.items[0].id}/join`,
          {},
          {},
          { kind: 'guest' },
        )
      ).status,
    ).toBe(403);
  });

  it('when the account expires the tuple goes, the guest leaves the channel and the admins are told', async () => {
    await t.publish('app.tunako.id.user.disabled', urn('user', 'nicolas', 'id'), {
      userUrn: urn('user', 'nicolas', 'id'),
      userId: 'nicolas',
      reason: 'expired',
      refs: [],
    } as never);
    expect(await t.fga.check('user:nicolas', 'guest', `channel:${ch}`)).toBe(false);
    expect((await t.get('nicolas', `/api/channels/${ch}`)).status).toBe(401); // the account is disabled: no session left
    expect(await t.fga.canView('nicolas', `urn:tunako:acme:chat:channel:${ch}`)).toBe(false);
    expect(
      (await t.get<Array<{ status: string }>>('alice', `/api/channels/${ch}/guests`)).body[0].status,
    ).toBe('expired');
    const todo = (await t.get<{ count: number; items: Array<{ title: string }> }>('root', '/api/todo')).body;
    expect(todo.items.map((i) => i.title)).toContain("L'accès de l'invité Nicolas Verdier a expiré");
    expect(
      (await t.get<{ items: Array<{ status: string }> }>('root', '/api/admin/guests?status=expired')).body
        .items,
    ).toHaveLength(1);
    const types = (
      await t.get<{ items: Array<{ type: string }> }>('root', '/api/admin/audit?limit=200')
    ).body.items.map((i) => i.type);
    expect(types).toEqual(expect.arrayContaining(['guest.invited', 'guest.expired', 'settings.changed']));
  });

  it('the sweep expires a guest whose account was never reported disabled; a revocation asks People to end the record', async () => {
    await t.put('root', '/api/admin/settings', {
      channelCreation: 'everyone',
      guests: { maxDurationDays: 10, channelIds: [ch], maxActive: null },
    });
    const g = (
      await t.post<{ id: string }>('alice', `/api/channels/${ch}/guests`, {
        email: 'second@verdier.example',
        name: 'Second',
        days: 1,
      })
    ).body;
    await t.pool.query("UPDATE guests SET expires_at = now() - interval '1 minute' WHERE id = $1", [g.id]);
    await t.maintenance.sweep();
    expect(
      (await t.get<Array<{ id: string; status: string }>>('alice', `/api/channels/${ch}/guests`)).body.find(
        (x) => x.id === g.id,
      )?.status,
    ).toBe('expired');
    const g2 = (
      await t.post<{ id: string }>('alice', `/api/channels/${ch}/guests`, {
        email: 'third@verdier.example',
        name: 'Third',
        days: 1,
      })
    ).body;
    expect((await t.del('alice', `/api/channels/${ch}/guests/${g2.id}`)).status).toBe(204);
    expect(peopleCalls.some((c) => c.url === '/api/employees/e-guest/leave-now')).toBe(true);
  });

  it('the creation rule "leads" asks People who leads a team', async () => {
    await t.put('root', '/api/admin/settings', {
      channelCreation: 'leads',
      guests: { maxDurationDays: 10, channelIds: [], maxActive: null },
    });
    expect((await t.post('alice', '/api/channels', { name: 'by-alice', visibility: 'public' })).status).toBe(
      403,
    );
    expect((await t.post('lead', '/api/channels', { name: 'by-lead', visibility: 'public' })).status).toBe(
      201,
    );
    await waitFor(() => true);
  });
});
