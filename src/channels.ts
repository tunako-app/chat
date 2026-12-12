import { Inject, Injectable, Logger } from '@nestjs/common';
import { type AuthUser, Db, Fga, Outbox, TUNAKO_CONFIG, type TunakoConfig, type Tuple } from '@tunako/nest';
import type { PoolClient } from 'pg';
import { Access } from './access';
import { Audit } from './audit';
import { CHAT_CONFIG, type ChatConfig } from './config';
import { bad, conflict, forbidden, notFound } from './http';
import { type ChannelListRow, type ChannelRow, iso, newId } from './model';
import { Peers } from './peers';
import { folderTuples, guestTuple, orgTuple, ownerTuple, rosterTuple } from './rights';
import { SettingsStore } from './settings';
import { Stream } from './stream';
import { Urns } from './urns';

/** The caller's own state in each channel, computed in SQL: roster role, counters, call, pins. $1 = the caller. */
const CHANNEL_SQL = `
  SELECT c.*, m.role, m.notification_level,
    (SELECT count(*) FROM channel_members x WHERE x.channel_id = c.id) AS member_count,
    CASE WHEN m.user_id IS NULL THEN 0 ELSE (
      SELECT count(*) FROM messages g WHERE g.channel_id = c.id AND g.thread_of IS NULL AND NOT g.deleted
        AND g.seq > m.read_seq AND g.author_id <> $1) END AS unread,
    CASE WHEN m.user_id IS NULL THEN 0 ELSE (
      SELECT count(*) FROM mentions mm JOIN messages mg ON mg.id = mm.message_id
        WHERE mm.channel_id = c.id AND mm.user_id = $1 AND mm.active AND NOT mg.deleted
          AND mg.seq > m.read_seq) END AS mention_count,
    (SELECT max(g.created_at) FROM messages g WHERE g.channel_id = c.id AND NOT g.deleted) AS last_message_at,
    (SELECT count(*) FROM pins p WHERE p.channel_id = c.id) AS pin_count,
    (SELECT k.id FROM calls k WHERE k.channel_id = c.id AND k.ended_at IS NULL) AS active_call
  FROM channels c LEFT JOIN channel_members m ON m.channel_id = c.id AND m.user_id = $1`;

export interface ChannelCreateInput {
  name: string;
  description?: string;
  visibility: 'public' | 'private';
  memberIds?: string[];
  teamIds?: string[];
  linkedProjectUrn?: string;
  createDriveFolder?: boolean;
}

const NAME = /^\S{1,80}$/;

/** Channels: the directory, creation, rename and archive, the roster. Messages are in `messages.ts`. */
@Injectable()
export class Channels {
  private readonly log = new Logger('Channels');

  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    private readonly outbox: Outbox,
    private readonly access: Access,
    private readonly audit: Audit,
    private readonly urns: Urns,
    private readonly peers: Peers,
    private readonly settings: SettingsStore,
    private readonly stream: Stream,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
    @Inject(CHAT_CONFIG) private readonly chat: ChatConfig,
  ) {}

  // ---- reading ----

  dto(r: ChannelListRow) {
    const joined = r.role !== null;
    return {
      id: r.id,
      urn: this.urns.channel(r.id),
      name: r.name,
      description: r.description,
      kind: r.kind as 'public' | 'private' | 'system',
      archived: r.archived,
      createdBy: r.created_by,
      createdAt: r.created_at.toISOString(),
      memberCount: Number(r.member_count),
      joined,
      role: r.role,
      unreadCount: Number(r.unread),
      mentionCount: Number(r.mention_count),
      lastMessageAt: iso(r.last_message_at),
      notificationLevel: r.notification_level ?? undefined,
      driveFolderUrn: r.drive_folder_urn,
      linkedProjectUrn: r.linked_project_urn,
      activeCallUrn: r.active_call ? this.urns.call(r.active_call) : null,
      pinCount: Number(r.pin_count),
    };
  }

  /** The channels the caller is on, plus their "Tunako" channel first. */
  async listMine(user: AuthUser, archived: boolean) {
    await this.ensureSystemChannel(user.id);
    const { rows } = await this.db.query<ChannelListRow>(
      `${CHANNEL_SQL} WHERE m.user_id IS NOT NULL AND c.deleted_at IS NULL AND c.kind <> 'thread'
         AND (c.archived = false OR $2)
       ORDER BY (c.kind = 'system') DESC, lower(c.name)`,
      [user.id, archived],
    );
    return rows.map((r) => this.dto(r));
  }

  async get(user: AuthUser, id: string) {
    const ch = await this.access.readable(user, id);
    const { rows } = await this.db.query<ChannelListRow>(`${CHANNEL_SQL} WHERE c.id = $2`, [user.id, ch.id]);
    return this.dto(rows[0]);
  }

  /** Every public channel and the private ones the caller is on. Never lists nor counts a private one they are not on. */
  async directory(
    user: AuthUser,
    q: string | undefined,
    visibility: string | undefined,
    limit: number,
    cursor?: string,
  ) {
    const { rows } = await this.db.query<ChannelListRow>(
      `${CHANNEL_SQL}
       WHERE c.deleted_at IS NULL AND c.archived = false AND c.kind IN ('public', 'private')
         AND (c.kind = 'public' OR m.user_id IS NOT NULL)
         AND ($2::text IS NULL OR c.kind = $2)
         AND ($3::text IS NULL OR c.name ILIKE '%' || $3 || '%' OR c.description ILIKE '%' || $3 || '%')
         AND ($4::text IS NULL OR lower(c.name) > $4)
       ORDER BY lower(c.name) LIMIT $5`,
      [
        user.id,
        visibility ?? null,
        q?.replace(/[%_]/g, '') || null,
        cursor ? Buffer.from(cursor, 'base64url').toString() : null,
        limit + 1,
      ],
    );
    const page = rows.slice(0, limit);
    const next =
      rows.length > limit
        ? Buffer.from(page[page.length - 1].name.toLowerCase()).toString('base64url')
        : null;
    return { items: page.map((r) => this.dto(r)), nextCursor: next };
  }

  /** The admin's view: every channel with its numbers and no content. */
  async adminList(user: AuthUser, q: string | undefined, limit: number, cursor?: string) {
    const { rows } = await this.db.query<ChannelListRow>(
      `${CHANNEL_SQL}
       WHERE c.deleted_at IS NULL AND c.kind IN ('public', 'private')
         AND ($2::text IS NULL OR c.name ILIKE '%' || $2 || '%')
         AND ($3::text IS NULL OR lower(c.name) > $3)
       ORDER BY lower(c.name) LIMIT $4`,
      [
        user.id,
        q?.replace(/[%_]/g, '') || null,
        cursor ? Buffer.from(cursor, 'base64url').toString() : null,
        limit + 1,
      ],
    );
    const page = rows.slice(0, limit);
    const next =
      rows.length > limit
        ? Buffer.from(page[page.length - 1].name.toLowerCase()).toString('base64url')
        : null;
    return {
      items: page.map((r) => ({ ...this.dto(r), joined: undefined, role: undefined })),
      nextCursor: next,
    };
  }

  // ---- creation ----

  async mayCreate(user: AuthUser, token: string): Promise<boolean> {
    const rule = (await this.settings.get()).channelCreation;
    if (rule === 'everyone') return true;
    if (await this.access.isAdmin(user)) return true;
    if (rule === 'admins') return false;
    // `leads`: a team lead according to People. Without People nobody is one.
    const teams = await this.peers.call<Array<{ leadId: string | null }>>(
      'people',
      token,
      'GET',
      '/api/teams',
    );
    return Boolean(teams.ok && teams.body?.some((t) => t.leadId === user.id));
  }

  async create(user: AuthUser, token: string, input: ChannelCreateInput) {
    const name = input.name.trim();
    if (!NAME.test(name) || name !== name.toLowerCase()) throw bad('invalid-name');
    if ((input.memberIds?.length ?? 0) > 500) throw bad('too-many-members');
    if (!(await this.mayCreate(user, token))) throw forbidden('channel-creation-closed');
    const members = await this.expand(input.memberIds ?? [], input.teamIds ?? []);
    const id = newId();
    try {
      await this.db.tx(async (c) => {
        await c.query(
          `INSERT INTO channels (id, name, description, kind, created_by, linked_project_urn)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [id, name, input.description ?? null, input.visibility, user.id, input.linkedProjectUrn ?? null],
        );
        await c.query("INSERT INTO channel_members (channel_id, user_id, role) VALUES ($1, $2, 'owner')", [
          id,
          user.id,
        ]);
        for (const m of members.filter((m) => m !== user.id)) {
          await c.query(
            "INSERT INTO channel_members (channel_id, user_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING",
            [id, m],
          );
        }
        await this.outbox.add(
          c,
          'app.tunako.chat.channel.created',
          this.urns.channel(id),
          {
            channelUrn: this.urns.channel(id),
            name,
            description: input.description ?? null,
            visibility: input.visibility,
            createdBy: user.id,
            driveFolderUrn: null,
            linkedProjectUrn: input.linkedProjectUrn ?? null,
            refs: input.linkedProjectUrn ? [{ urn: input.linkedProjectUrn, rel: 'source' }] : [],
          },
          user.id,
        );
        await this.audit.add(
          'channel.created',
          user.id,
          this.urns.channel(id),
          { name, visibility: input.visibility },
          c,
        );
      });
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw conflict('name-taken');
      throw err;
    }
    const tuples: Tuple[] = [ownerTuple(id, user.id), rosterTuple(id, user.id)];
    if (input.visibility === 'public') tuples.push(orgTuple(id, this.cfg.org));
    for (const m of members.filter((m) => m !== user.id)) tuples.push(rosterTuple(id, m));
    await this.fga.write(tuples);
    if (input.createDriveFolder !== false) await this.makeDriveFolder(id, name, token);
    this.stream.publish([user.id, ...members], { type: 'channel.updated', channelId: id });
    return this.get(user, id);
  }

  /**
   * The Drive folder for the files of the channel, in the creator's personal space (the only place a plain
   * member may create a folder), shared with the channel: the roster edits, every reader reads. Without Drive,
   * or when Drive refuses, the channel simply has no folder and file deposit stays off (T-002).
   */
  private async makeDriveFolder(channelId: string, name: string, token: string): Promise<void> {
    const spaces = await this.peers.call<Array<{ id: string; spaceKind: string }>>(
      'drive',
      token,
      'GET',
      '/api/spaces',
    );
    const personal = spaces.body?.find((s) => s.spaceKind === 'personal');
    if (!personal) return;
    const folder = await this.peers.call<{ id: string; urn?: string }>(
      'drive',
      token,
      'POST',
      '/api/folders',
      {
        name: `#${name}`,
        parentId: personal.id,
      },
    );
    if (!folder.ok || !folder.body) return;
    const urn = folder.body.urn ?? `urn:tunako:${this.cfg.org}:drive:folder:${folder.body.id}`;
    await this.db.query('UPDATE channels SET drive_folder_urn = $2 WHERE id = $1', [channelId, urn]);
    await this.fga.write(folderTuples(folder.body.id, channelId));
  }

  /** People and the members of ID groups, once (the channel does not follow the group). */
  private async expand(userIds: string[], teamIds: string[]): Promise<string[]> {
    const out = new Set(userIds);
    const client = await this.fga.ready();
    for (const team of teamIds) {
      const res = await client.listUsers({
        object: { type: 'team', id: team },
        relation: 'member',
        user_filters: [{ type: 'user' }],
      });
      for (const u of res.users ?? []) if (u.object) out.add(u.object.id);
    }
    return [...out];
  }

  /** Makes sure the person has their "Tunako" notification channel; safe to call again. */
  async ensureSystemChannel(userId: string): Promise<string> {
    const found = await this.db.query<{ id: string }>(
      "SELECT id FROM channels WHERE kind = 'system' AND owner_user_id = $1",
      [userId],
    );
    if (found.rows[0]) return found.rows[0].id;
    const id = newId();
    const { rows } = await this.db.query<{ id: string }>(
      `INSERT INTO channels (id, name, kind, owner_user_id, created_by) VALUES ($1, 'Tunako', 'system', $2, 'system')
       ON CONFLICT (owner_user_id) WHERE kind = 'system' DO NOTHING RETURNING id`,
      [id, userId],
    );
    const channelId =
      rows[0]?.id ??
      (
        await this.db.query<{ id: string }>(
          "SELECT id FROM channels WHERE kind = 'system' AND owner_user_id = $1",
          [userId],
        )
      ).rows[0].id;
    await this.db.query(
      "INSERT INTO channel_members (channel_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING",
      [channelId, userId],
    );
    await this.fga.write([ownerTuple(channelId, userId)]);
    return channelId;
  }

  // ---- change ----

  async patch(
    user: AuthUser,
    id: string,
    body: {
      name?: string;
      description?: string | null;
      archived?: boolean;
      linkedProjectUrn?: string | null;
    },
  ) {
    const ch = await this.access.manageable(user, id);
    if (ch.kind === 'system' || ch.kind === 'thread') throw bad('system-channel');
    const name = body.name === undefined ? ch.name : body.name.trim();
    if (!NAME.test(name) || name !== name.toLowerCase()) throw bad('invalid-name');
    try {
      await this.db.tx(async (c) => {
        await c.query(
          `UPDATE channels SET name = $2, description = $3, archived = $4, linked_project_urn = $5 WHERE id = $1`,
          [
            id,
            name,
            body.description === undefined ? ch.description : body.description,
            body.archived ?? ch.archived,
            body.linkedProjectUrn === undefined ? ch.linked_project_urn : body.linkedProjectUrn,
          ],
        );
        if (body.archived !== undefined && body.archived !== ch.archived && body.archived) {
          await this.announceArchived(c, ch, name, false, user.id);
        }
      });
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw conflict('name-taken');
      throw err;
    }
    await this.notifyRoster(id, { type: 'channel.updated', channelId: id });
    return this.get(user, id);
  }

  private async announceArchived(
    c: PoolClient,
    ch: ChannelRow,
    name: string,
    deleted: boolean,
    actor: string,
  ) {
    await this.outbox.add(
      c,
      'app.tunako.chat.channel.archived',
      this.urns.channel(ch.id),
      {
        channelUrn: this.urns.channel(ch.id),
        name,
        deleted,
        archivedBy: actor,
        driveFolderUrn: ch.drive_folder_urn,
        retainFilesDays: deleted ? this.chat.channelPurgeDays : 0,
        refs: [],
      },
      actor,
    );
    await this.audit.add(
      deleted ? 'channel.deleted' : 'channel.archived',
      actor,
      this.urns.channel(ch.id),
      { name },
      c,
    );
  }

  async remove(user: AuthUser, id: string): Promise<void> {
    const ch = await this.access.manageable(user, id);
    if (ch.kind === 'system' || ch.kind === 'thread') throw bad('system-channel');
    await this.notifyRoster(id, { type: 'channel.updated', channelId: id });
    await this.db.tx(async (c) => {
      await c.query('UPDATE channels SET deleted_at = now() WHERE id = $1', [id]);
      await this.announceArchived(c, ch, ch.name, true, user.id);
    });
  }

  // ---- roster ----

  async join(user: AuthUser, id: string) {
    const ch = await this.access.channel(id);
    if (ch?.kind !== 'public' || ch.archived || user.kind === 'guest') throw forbidden();
    await this.db.query(
      "INSERT INTO channel_members (channel_id, user_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING",
      [id, user.id],
    );
    await this.fga.write([rosterTuple(id, user.id)]);
    await this.notifyRoster(id, { type: 'channel.updated', channelId: id });
    return this.get(user, id);
  }

  async leave(user: AuthUser, id: string): Promise<void> {
    const ch = await this.access.channel(id);
    if (!ch || ch.kind === 'system') throw bad('system-channel');
    await this.leaveChannel(ch, user.id, true);
  }

  /** Takes a person off the roster. A sole owner cannot leave a channel that has others unless `force` (a departure). */
  async leaveChannel(ch: ChannelRow, userId: string, guardLastOwner: boolean): Promise<void> {
    const mine = await this.db.query<{ role: string }>(
      'SELECT role FROM channel_members WHERE channel_id = $1 AND user_id = $2',
      [ch.id, userId],
    );
    if (!mine.rows[0]) return;
    if (guardLastOwner && mine.rows[0].role === 'owner') {
      const others = await this.db.query<{ owners: string; members: string }>(
        `SELECT count(*) FILTER (WHERE role = 'owner' AND user_id <> $2) AS owners,
                count(*) FILTER (WHERE user_id <> $2) AS members FROM channel_members WHERE channel_id = $1`,
        [ch.id, userId],
      );
      if (Number(others.rows[0].owners) === 0 && Number(others.rows[0].members) > 0) throw bad('last-owner');
    }
    await this.db.query('DELETE FROM channel_members WHERE channel_id = $1 AND user_id = $2', [
      ch.id,
      userId,
    ]);
    await this.fga.delete([rosterTuple(ch.id, userId), ownerTuple(ch.id, userId), guestTuple(ch.id, userId)]);
    this.stream.publish([userId], { type: 'channel.updated', channelId: ch.id });
    await this.notifyRoster(ch.id, { type: 'channel.updated', channelId: ch.id });
  }

  async members(user: AuthUser, id: string) {
    await this.access.readable(user, id);
    return this.roster(id);
  }

  async roster(id: string) {
    const { rows } = await this.db.query<{
      user_id: string;
      role: 'owner' | 'member' | 'guest';
      joined_at: Date;
      former: boolean | null;
      guest_expires_at: Date | null;
    }>(
      `SELECT m.user_id, m.role, m.joined_at, p.former,
         (SELECT g.expires_at FROM guests g WHERE g.channel_id = m.channel_id AND g.user_id = m.user_id
            AND g.status = 'active') AS guest_expires_at
       FROM channel_members m LEFT JOIN people p ON p.user_id = m.user_id
       WHERE m.channel_id = $1
       ORDER BY (m.role = 'owner') DESC, (m.role = 'guest'), m.joined_at, m.user_id`,
      [id],
    );
    return rows.map((r) => ({
      userId: r.user_id,
      role: r.role,
      joinedAt: r.joined_at.toISOString(),
      former: r.former ?? false,
      guestExpiresAt: iso(r.guest_expires_at),
    }));
  }

  /**
   * Adds people and the current members of groups. A public channel's roster may add colleagues; a private
   * channel needs its owner. Also what answers a `suggestAdd`: mentions of the newly added people that were
   * waiting for this confirmation become active (T-008).
   */
  async addMembers(user: AuthUser, id: string, userIds: string[], teamIds: string[]) {
    const ch = await this.access.channel(id);
    if (!ch || (ch.kind !== 'public' && ch.kind !== 'private') || ch.archived) throw forbidden();
    const allowed =
      (await this.access.isAdmin(user)) ||
      (await this.access.isOwner(user, ch)) ||
      (ch.kind === 'public' && (await this.fga.check(`user:${user.id}`, 'roster', `channel:${id}`)));
    if (!allowed) throw forbidden();
    const ids = await this.expand(userIds, teamIds);
    for (const u of ids) {
      if (!(await this.fga.check(`user:${u}`, 'member', `organization:${this.cfg.org}`)))
        throw notFound('unknown-user');
    }
    await this.db.tx(async (c) => {
      for (const u of ids) {
        await c.query(
          "INSERT INTO channel_members (channel_id, user_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING",
          [id, u],
        );
      }
      await c.query('UPDATE mentions SET active = true WHERE channel_id = $1 AND user_id = ANY($2)', [
        id,
        ids,
      ]);
      await this.audit.add('channel.members.added', user.id, this.urns.channel(id), { count: ids.length }, c);
    });
    await this.fga.write(ids.map((u) => rosterTuple(id, u)));
    await this.notifyRoster(id, { type: 'channel.updated', channelId: id });
    return this.roster(id);
  }

  async setRole(user: AuthUser, id: string, userId: string, role: 'owner' | 'member') {
    const ch = await this.access.manageable(user, id);
    const member = await this.db.query<{ role: string }>(
      'SELECT role FROM channel_members WHERE channel_id = $1 AND user_id = $2',
      [id, userId],
    );
    if (!member.rows[0] || member.rows[0].role === 'guest') throw notFound('not-a-member');
    if (role === 'member') {
      const owners = await this.db.query<{ n: string }>(
        "SELECT count(*) AS n FROM channel_members WHERE channel_id = $1 AND role = 'owner' AND user_id <> $2",
        [id, userId],
      );
      if (Number(owners.rows[0].n) === 0) throw bad('last-owner');
    }
    await this.db.query('UPDATE channel_members SET role = $3 WHERE channel_id = $1 AND user_id = $2', [
      id,
      userId,
      role,
    ]);
    if (role === 'owner') await this.fga.write([ownerTuple(ch.id, userId)]);
    else await this.fga.delete([ownerTuple(ch.id, userId)]);
    return (await this.roster(id)).find((m) => m.userId === userId);
  }

  async removeMember(user: AuthUser, id: string, userId: string): Promise<void> {
    const ch = await this.access.manageable(user, id);
    await this.leaveChannel(ch, userId, false);
  }

  // ---- helpers ----

  /** Everyone who should hear about a change in the channel. */
  async rosterIds(channelId: string): Promise<string[]> {
    const { rows } = await this.db.query<{ user_id: string }>(
      'SELECT user_id FROM channel_members WHERE channel_id = $1',
      [channelId],
    );
    return rows.map((r) => r.user_id);
  }

  async notifyRoster(channelId: string, event: Parameters<Stream['publish']>[1]): Promise<void> {
    this.stream.publish(await this.rosterIds(channelId), event);
  }

  /** Joins a person to a channel without any right check: the default channels, an accepted guest, an import. */
  async addTrusted(
    channelId: string,
    userId: string,
    role: 'member' | 'guest' = 'member',
    c?: PoolClient,
  ): Promise<void> {
    const sql =
      'INSERT INTO channel_members (channel_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING';
    if (c) await c.query(sql, [channelId, userId, role]);
    else await this.db.query(sql, [channelId, userId, role]);
    await this.fga.write([role === 'guest' ? guestTuple(channelId, userId) : rosterTuple(channelId, userId)]);
    this.log.debug(`${userId} joined ${channelId}`);
  }
}
