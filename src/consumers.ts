import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Db, Events, Outbox, parseUrn, type TunakoEvent } from '@tunako/nest';
import type { PoolClient } from 'pg';
import { Access } from './access';
import { Calls } from './calls';
import { Channels } from './channels';
import { Guests } from './guests';
import { Messages } from './messages';
import type { ChannelRow, MessageRow } from './model';
import { Names } from './names';
import { Notifier } from './notifier';
import { Stream } from './stream';

export const CONSUMER_DURABLE = 'chat-events';

const idOf = (urn: string) => urn.split(':').pop() as string;
const doneButton = (taskUrn: string) => ({
  id: 'done',
  label: 'Marquer comme fait',
  app: 'tasks',
  method: 'POST',
  path: `/api/tasks/${idOf(taskUrn)}/complete`,
  style: 'primary',
});

interface TaskData {
  taskUrn: string;
  title: string;
  createdBy?: string;
  completedBy?: string;
  assigneeId?: string | null;
  assignedBy?: string;
  reason?: string;
  sourceUrn?: string | null;
  projectUrn?: string | null;
  dueOn?: string | null;
  previousDueOn?: string | null;
}

/**
 * What Chat does with what the other apps announce. One durable consumer for all of it: the kit dedupes per event, and
 * every handler is idempotent on its own as well (a unique index or a dedupe key), because a redelivery is normal.
 */
@Injectable()
export class Consumers implements OnModuleInit {
  private readonly log = new Logger('Consumers');

  constructor(
    private readonly db: Db,
    private readonly events: Events,
    private readonly outbox: Outbox,
    private readonly access: Access,
    private readonly channels: Channels,
    private readonly messages: Messages,
    private readonly guests: Guests,
    private readonly calls: Calls,
    private readonly names: Names,
    private readonly notifier: Notifier,
    private readonly stream: Stream,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.events.subscribe({
      durable: CONSUMER_DURABLE,
      subjects: [
        'app.tunako.people.employee.joined',
        'app.tunako.people.employee.team.changed',
        'app.tunako.people.employee.left',
        'app.tunako.id.user.created',
        'app.tunako.id.user.updated',
        'app.tunako.id.user.disabled',
        'app.tunako.id.user.enabled',
        'app.tunako.tasks.task.created',
        'app.tunako.tasks.task.assigned',
        'app.tunako.tasks.task.due.changed',
        'app.tunako.tasks.task.reminded',
        'app.tunako.tasks.task.completed',
        'app.tunako.tasks.handover.completed',
        'app.tunako.mail.event.updated',
        'app.tunako.mail.event.cancelled',
      ],
      handler: (e, tx) => this.handle(e, tx),
    });
  }

  async handle(event: TunakoEvent, tx: PoolClient): Promise<void> {
    const d = event.data as Record<string, never>;
    switch (event.type) {
      case 'app.tunako.people.employee.joined':
        return this.employeeJoined(d, tx);
      case 'app.tunako.people.employee.team.changed':
        return this.teamChanged(d);
      case 'app.tunako.people.employee.left':
        return this.employeeLeft(d, tx);
      case 'app.tunako.id.user.created':
        return this.userCreated(d, tx);
      case 'app.tunako.id.user.updated':
        return;
      case 'app.tunako.id.user.disabled':
        return this.userDisabled(d, tx);
      case 'app.tunako.id.user.enabled':
        return this.names.markFormer(d.userId as string, false);
      case 'app.tunako.tasks.task.created':
        return this.taskCreated(d as unknown as TaskData);
      case 'app.tunako.tasks.task.assigned':
        return this.taskAssigned(d as unknown as TaskData, event.id);
      case 'app.tunako.tasks.task.due.changed':
        return this.taskDueChanged(d as unknown as TaskData, event.id);
      case 'app.tunako.tasks.task.reminded':
        return this.taskReminded(d as unknown as TaskData);
      case 'app.tunako.tasks.task.completed':
        return this.taskCompleted(d as unknown as TaskData);
      case 'app.tunako.tasks.handover.completed':
        return this.handover(d, event.id);
      case 'app.tunako.mail.event.updated':
        await this.db.query('UPDATE calls SET title = $2 WHERE event_urn = $1 AND ended_at IS NULL', [
          d.eventUrn,
          d.title,
        ]);
        return;
      case 'app.tunako.mail.event.cancelled':
        return this.eventCancelled(d.eventUrn as string);
    }
  }

  // ---- people and ID ----

  private teamIds = (urns: string[] | undefined) => (urns ?? []).map(idOf);

  /** The channels a set of teams join people to, in no particular order, without repeats. */
  private async defaultsOf(teamIds: string[]): Promise<string[]> {
    if (teamIds.length === 0) return [];
    const { rows } = await this.db.query<{ channel_ids: string[] }>(
      'SELECT channel_ids FROM default_channels WHERE team_id = ANY($1)',
      [teamIds],
    );
    return [...new Set(rows.flatMap((r) => r.channel_ids))];
  }

  private async employeeJoined(d: Record<string, never>, tx: PoolClient): Promise<void> {
    const employeeUrn = d.employeeUrn as string;
    const userId = d.userId as string | null;
    const teamUrns = ((d.teamUrns as string[] | undefined) ??
      (d.teamUrn ? [d.teamUrn as string] : [])) as string[];
    if (d.type === 'guest') return; // a guest enters through the invitation of a channel, not the arrival flow
    if (!userId) {
      // No account yet: ID will announce it, and the arrival is finished then.
      await tx.query(
        'INSERT INTO pending_arrivals (employee_urn, team_urns) VALUES ($1, $2) ON CONFLICT (employee_urn) DO UPDATE SET team_urns = EXCLUDED.team_urns',
        [employeeUrn, teamUrns],
      );
      return;
    }
    await this.names.set(userId, d.name as string);
    await this.arrive(employeeUrn, userId, teamUrns, tx);
  }

  /** The default channels of the team, the welcome message, the "Tunako" channel; then tells People it is done. */
  private async arrive(
    employeeUrn: string,
    userId: string,
    teamUrns: string[],
    tx: PoolClient,
  ): Promise<void> {
    await tx.query('UPDATE people SET employee_urn = $2 WHERE user_id = $1', [userId, employeeUrn]);
    await this.channels.ensureSystemChannel(userId);
    const defaults = await this.defaultsOf(this.teamIds(teamUrns));
    const joined: string[] = [];
    for (const id of defaults) {
      const ch = await this.access.channel(id);
      if (!ch || ch.archived) continue;
      await this.channels.addTrusted(id, userId);
      joined.push(ch.name);
    }
    await this.notifier.deliver(userId, {
      text: joined.length
        ? `Bienvenue ! Vous avez rejoint ${joined.map((n) => `#${n}`).join(', ')}.`
        : 'Bienvenue sur Chat.',
      dedupeKey: `welcome:${employeeUrn}`,
    });
    await this.outbox.add(tx, 'app.tunako.chat.lifecycle.reported', employeeUrn, {
      employeeUrn,
      phase: 'arrival',
      status: 'done',
      reason: null,
      refs: [],
    });
    await tx.query('DELETE FROM pending_arrivals WHERE employee_urn = $1', [employeeUrn]);
  }

  private async teamChanged(d: Record<string, never>): Promise<void> {
    const userId = d.userId as string | null;
    if (!userId) return;
    const now = this.teamIds(d.teamUrns);
    const before = this.teamIds(d.previousTeamUrns);
    const stay = new Set(await this.defaultsOf(now));
    for (const id of await this.defaultsOf(now.filter((t) => !before.includes(t)))) {
      const ch = await this.access.channel(id);
      if (ch && !ch.archived) await this.channels.addTrusted(id, userId);
    }
    // Leaving a team removes its default channels, unless another team the person is still in gives the same one.
    for (const id of await this.defaultsOf(before.filter((t) => !now.includes(t)))) {
      const ch = await this.access.channel(id);
      if (ch && !stay.has(id)) await this.channels.leaveChannel(ch, userId, false);
    }
  }

  private async userCreated(d: Record<string, never>, tx: PoolClient): Promise<void> {
    const userId = d.userId as string;
    await this.names.set(userId, d.name as string);
    const employeeUrn = (d.employeeUrn as string | null | undefined) ?? null;
    if (employeeUrn)
      await tx.query('UPDATE people SET employee_urn = $2 WHERE user_id = $1', [userId, employeeUrn]);
    await this.guests.accountCreated(employeeUrn, userId);
    if (d.kind === 'guest' || !employeeUrn) return;
    const pending = await tx.query<{ team_urns: string[] }>(
      'SELECT team_urns FROM pending_arrivals WHERE employee_urn = $1',
      [employeeUrn],
    );
    if (pending.rows[0]) await this.arrive(employeeUrn, userId, pending.rows[0].team_urns, tx);
  }

  /** A departure: the leaver leaves the private channels (their messages stay under "Ancien salarié"). */
  private async employeeLeft(d: Record<string, never>, tx: PoolClient): Promise<void> {
    const userId = d.userId as string | null;
    const endDate = d.endDate as string;
    if (!userId) return;
    if (d.immediate === true || endDate <= new Date().toISOString().slice(0, 10))
      await this.depart(userId, d.employeeUrn as string, tx);
  }

  private async userDisabled(d: Record<string, never>, tx: PoolClient): Promise<void> {
    const userId = d.userId as string;
    await this.guests.accountDisabled(userId, d.reason as string);
    const person = await this.db.query<{ employee_urn: string | null }>(
      'SELECT employee_urn FROM people WHERE user_id = $1',
      [userId],
    );
    await this.depart(userId, person.rows[0]?.employee_urn ?? null, tx);
  }

  private async depart(userId: string, employeeUrn: string | null, tx: PoolClient): Promise<void> {
    await this.names.markFormer(userId, true);
    const { rows } = await this.db.query<ChannelRow>(
      `SELECT c.* FROM channels c JOIN channel_members m ON m.channel_id = c.id
         WHERE m.user_id = $1 AND c.kind = 'private' AND c.deleted_at IS NULL`,
      [userId],
    );
    for (const ch of rows) await this.channels.leaveChannel(ch, userId, false);
    this.stream.drop(userId); // sessions closed: the live stream ends, the token is revoked by the kit
    if (employeeUrn) {
      await this.outbox.add(tx, 'app.tunako.chat.lifecycle.reported', employeeUrn, {
        employeeUrn,
        phase: 'departure',
        status: 'done',
        reason: null,
        refs: [],
      });
    }
  }

  // ---- tasks ----

  /** The channel and the thread root of a chat message a task came from, or null for any other source. */
  private async sourceMessage(
    sourceUrn: string | null | undefined,
  ): Promise<{ channel: ChannelRow; root: MessageRow } | null> {
    const p = sourceUrn ? parseUrn(sourceUrn) : null;
    if (p?.app !== 'chat' || p.type !== 'message') return null;
    const msg = await this.messages.one(p.id);
    const channel = msg ? await this.access.channel(msg.channel_id) : null;
    if (!msg || !channel) return null;
    const root = msg.thread_of ? await this.messages.one(msg.thread_of) : msg;
    return root ? { channel, root } : null;
  }

  private async linkedChannel(projectUrn: string | null | undefined): Promise<ChannelRow | null> {
    if (!projectUrn) return null;
    const { rows } = await this.db.query<ChannelRow>(
      "SELECT * FROM channels WHERE linked_project_urn = $1 AND deleted_at IS NULL AND NOT archived AND kind IN ('public', 'private') LIMIT 1",
      [projectUrn],
    );
    return rows[0] ?? null;
  }

  private async say(
    ch: ChannelRow,
    authorId: string,
    text: string,
    taskUrn: string,
    dedupeKey: string,
    threadOf?: string,
  ): Promise<void> {
    const created = await this.messages.postSystem(ch, {
      authorId,
      kind: 'task',
      text,
      taskUrn,
      dedupeKey,
      threadOf,
    });
    if (created) await this.messages.afterCreate(ch, created);
  }

  private async taskCreated(d: TaskData): Promise<void> {
    const src = await this.sourceMessage(d.sourceUrn);
    if (src)
      await this.say(
        src.channel,
        d.createdBy ?? 'system',
        `Tâche créée : ${d.title}`,
        d.taskUrn,
        `created:${d.taskUrn}`,
        src.root.id,
      );
    const linked = await this.linkedChannel(d.projectUrn);
    if (linked && linked.id !== src?.channel.id) {
      await this.say(
        linked,
        'system',
        `Nouvelle tâche : ${d.title}${d.dueOn ? `, échéance ${d.dueOn}` : ''}`,
        d.taskUrn,
        `created:${d.taskUrn}`,
      );
    }
  }

  private async taskAssigned(d: TaskData, eventId: string): Promise<void> {
    if (!d.assigneeId || d.assignedBy === d.assigneeId) return; // nobody needs to be told about what they did themselves
    await this.notifier.deliver(d.assigneeId, {
      text: `Tâche assignée : ${d.title}${d.dueOn ? `, échéance ${d.dueOn}` : ''}`,
      cards: [d.taskUrn],
      actions: [doneButton(d.taskUrn)],
      taskUrn: d.taskUrn,
      dedupeKey: `assigned:${eventId}`,
    });
  }

  private async taskDueChanged(d: TaskData, eventId: string): Promise<void> {
    const linked = await this.linkedChannel(d.projectUrn);
    if (!linked) return;
    const text = d.dueOn
      ? `Nouvelle échéance pour « ${d.title} » : ${d.dueOn}`
      : `« ${d.title} » n'a plus d'échéance`;
    await this.say(linked, 'system', text, d.taskUrn, `due:${eventId}`);
  }

  private async taskReminded(d: TaskData): Promise<void> {
    if (!d.assigneeId) return;
    await this.notifier.deliver(d.assigneeId, {
      text: `Rappel : ${d.title}, échéance ${d.dueOn}`,
      cards: [d.taskUrn],
      actions: [doneButton(d.taskUrn)],
      taskUrn: d.taskUrn,
      dedupeKey: `reminded:${d.taskUrn}:${d.dueOn}`,
    });
  }

  private async taskCompleted(d: TaskData): Promise<void> {
    const src = await this.sourceMessage(d.sourceUrn);
    if (src)
      await this.say(
        src.channel,
        d.completedBy ?? 'system',
        `Tâche terminée : ${d.title}`,
        d.taskUrn,
        `completed:${d.taskUrn}`,
        src.root.id,
      );
  }

  private async handover(d: Record<string, never>, eventId: string): Promise<void> {
    const tasks = (d.tasks as Array<{ taskUrn: string; title: string }> | undefined) ?? [];
    const count = d.count as number;
    // One message with the list (the first ten), not one per task.
    const list = tasks.slice(0, 10).map((t) => `- ${t.title}`);
    await this.notifier.deliver(d.toUserId as string, {
      text: [
        `${count} tâche${count > 1 ? 's' : ''} vous ${count > 1 ? 'ont' : 'a'} été transmise${count > 1 ? 's' : ''} :`,
        ...list,
      ].join('\n'),
      cards: tasks.slice(0, 5).map((t) => t.taskUrn),
      dedupeKey: `handover:${eventId}`,
    });
  }

  // ---- calendar ----

  private async eventCancelled(eventUrn: string): Promise<void> {
    const { rows } = await this.db.query<{ id: string }>(
      'SELECT id FROM calls WHERE event_urn = $1 AND ended_at IS NULL',
      [eventUrn],
    );
    for (const c of rows) await this.calls.finish(c.id, 'system');
    this.log.debug(`event ${eventUrn} cancelled: ${rows.length} call(s) closed`);
  }
}
