import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type AuthUser,
  Db,
  Fga,
  Outbox,
  parseUrn,
  TUNAKO_CONFIG,
  type TunakoConfig,
  type Tuple,
} from '@tunako/nest';
import type { PoolClient } from 'pg';
import { Access } from './access';
import { Channels } from './channels';
import { capacityEstimate } from './config';
import { bad, conflict, forbidden, gone, notFound } from './http';
import { Engine } from './livekit';
import { Messages } from './messages';
import { iso, newId } from './model';
import { Names } from './names';
import { SettingsStore } from './settings';
import { Stream } from './stream';
import { Urns } from './urns';

const DAY_MS = 24 * 3_600_000;
const hash = (token: string) => createHash('sha256').update(token).digest('hex');

interface CallRow {
  id: string;
  title: string;
  channel_id: string | null;
  conversation_id: string | null;
  event_urn: string | null;
  started_by: string;
  started_at: Date;
  ended_at: Date | null;
  guest_token_hash: string | null;
  guest_link_expires_at: Date | null;
}

interface ParticipantRow {
  identity: string;
  user_id: string | null;
  name: string;
  guest: boolean;
  joined_at: Date;
  left_at: Date | null;
}

/**
 * Calls on LiveKit. A call is one room named after its id. Chat decides who may join and signs the token;
 * LiveKit's webhooks tell it who is there. The room is never the place a message of Chat goes: the call's own chat
 * is LiveKit data and ends with the room.
 */
@Injectable()
export class Calls {
  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    private readonly outbox: Outbox,
    private readonly access: Access,
    private readonly channels: Channels,
    private readonly engine: Engine,
    private readonly messages: Messages,
    private readonly names: Names,
    private readonly settings: SettingsStore,
    private readonly stream: Stream,
    private readonly urns: Urns,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  // ---- reading ----

  private async row(id: string): Promise<CallRow | null> {
    const { rows } = await this.db.query<CallRow>('SELECT * FROM calls WHERE id = $1', [id]);
    return rows[0] ?? null;
  }

  private async people(id: string): Promise<ParticipantRow[]> {
    const { rows } = await this.db.query<ParticipantRow>(
      'SELECT identity, user_id, name, guest, joined_at, left_at FROM call_participants WHERE call_id = $1 ORDER BY id',
      [id],
    );
    return rows;
  }

  /** The cap in force: the admin's, never above what this server can hold. */
  async cap(): Promise<{ admin: number | null; effective: number }> {
    const admin = (await this.settings.get()).calls.maxParticipants;
    const estimate = capacityEstimate().estimate;
    return { admin, effective: admin === null ? estimate : Math.min(admin, estimate) };
  }

  async dto(c: CallRow) {
    const everyone = await this.people(c.id);
    const present = c.ended_at ? everyone : everyone.filter((p) => p.left_at === null);
    return {
      id: c.id,
      urn: this.urns.call(c.id),
      title: c.title,
      channelId: c.channel_id,
      conversationId: c.conversation_id,
      eventUrn: c.event_urn,
      startedBy: c.started_by,
      startedAt: c.started_at.toISOString(),
      endedAt: iso(c.ended_at),
      durationSeconds: c.ended_at ? Math.round((c.ended_at.getTime() - c.started_at.getTime()) / 1000) : null,
      participants: present.map((p) => ({
        userId: p.user_id,
        name: p.name,
        guest: p.guest,
        joinedAt: p.joined_at.toISOString(),
        leftAt: iso(p.left_at),
      })),
      maxParticipants: (await this.cap()).admin,
      guestLink: Boolean(
        c.guest_token_hash && c.guest_link_expires_at && c.guest_link_expires_at > new Date() && !c.ended_at,
      ),
    };
  }

  /** May this person see the call: the host, an invitee, a reader of its channel, a participant of its conversation, a viewer of its event. */
  private async viewer(user: AuthUser, c: CallRow): Promise<boolean> {
    if (await this.fga.check(`user:${user.id}`, 'viewer', `call:${c.id}`)) return true;
    if (c.event_urn) {
      const p = parseUrn(c.event_urn);
      if (p && (await this.fga.check(`user:${user.id}`, 'viewer', `event:${p.id}`))) return true;
    }
    return false;
  }

  async get(user: AuthUser, id: string) {
    const c = await this.row(id);
    if (!c || !(await this.viewer(user, c))) throw forbidden();
    return this.dto(c);
  }

  // ---- starting ----

  async start(
    user: AuthUser,
    body: { channelId?: string; conversationId?: string; eventUrn?: string; title?: string },
  ) {
    const targets = [body.channelId, body.conversationId, body.eventUrn, body.title].filter(
      (x) => x !== undefined,
    );
    if (targets.length !== 1) throw bad('one-target-only');
    const where = await this.target(user, body);
    const running = await this.db.query<CallRow>(
      `SELECT * FROM calls WHERE ended_at IS NULL AND ${where.column} = $1`,
      [where.value],
    );
    if (running.rows[0]) return { status: 200, call: await this.dto(running.rows[0]) };

    const id = newId();
    const cap = await this.cap();
    try {
      await this.engine.createRoom(id, cap.effective);
    } catch (err) {
      if ((err as Error).message === 'engine-busy') throw conflict('server-busy');
      throw new ServiceUnavailable();
    }
    let row: CallRow;
    try {
      row = await this.db.tx(async (c) => {
        const { rows } = await c.query<CallRow>(
          `INSERT INTO calls (id, title, channel_id, conversation_id, event_urn, started_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
          [
            id,
            where.title,
            body.channelId ?? null,
            body.conversationId ?? null,
            body.eventUrn ?? null,
            user.id,
          ],
        );
        return rows[0];
      });
    } catch (err) {
      // A second start raced the first: the unique index says one running call per place, return that one.
      await this.engine.deleteRoom(id);
      if ((err as { code?: string }).code !== '23505') throw err;
      const again = await this.db.query<CallRow>(
        `SELECT * FROM calls WHERE ended_at IS NULL AND ${where.column} = $1`,
        [where.value],
      );
      if (!again.rows[0]) throw err;
      return { status: 200, call: await this.dto(again.rows[0]) };
    }
    const tuples: Tuple[] = [{ user: `user:${user.id}`, relation: 'host', object: `call:${id}` }];
    if (body.channelId)
      tuples.push({ user: `channel:${body.channelId}`, relation: 'channel', object: `call:${id}` });
    if (body.conversationId)
      tuples.push({
        user: `conversation:${body.conversationId}`,
        relation: 'conversation',
        object: `call:${id}`,
      });
    await this.fga.write(tuples);
    await this.announce(row, user);
    return { status: 201, call: await this.dto(row) };
  }

  /** Checks the caller may start a call there, and says where the running-call lookup and the title come from. */
  private async target(
    user: AuthUser,
    body: { channelId?: string; conversationId?: string; eventUrn?: string; title?: string },
  ): Promise<{ column: string; value: string; title: string }> {
    if (body.channelId) {
      const ch = await this.access.readable(user, body.channelId);
      if (ch.kind === 'system' || ch.kind === 'thread') throw forbidden();
      return { column: 'channel_id', value: ch.id, title: body.title ?? `#${ch.name}` };
    }
    if (body.conversationId) {
      const mine = await this.db.query(
        'SELECT 1 FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2',
        [body.conversationId, user.id],
      );
      if (mine.rowCount === 0) throw forbidden();
      return { column: 'conversation_id', value: body.conversationId, title: 'Appel' };
    }
    if (body.eventUrn) {
      const p = parseUrn(body.eventUrn);
      if (
        p?.app !== 'mail' ||
        p.type !== 'event' ||
        !(await this.fga.check(`user:${user.id}`, 'viewer', `event:${p.id}`))
      ) {
        throw forbidden();
      }
      return { column: 'event_urn', value: body.eventUrn, title: 'Appel' };
    }
    const title = (body.title ?? '').trim();
    if (!title || title.length > 120) throw bad('invalid-title');
    // A room of its own: nothing to look up, only the host can find it again.
    return { column: 'id', value: newId(), title };
  }

  private async announce(c: CallRow, user: AuthUser): Promise<void> {
    if (c.channel_id) {
      this.stream.publish(await this.roster(c.channel_id), {
        type: 'call.started',
        callId: c.id,
        channelId: c.channel_id,
      });
    }
    if (c.conversation_id) {
      const others = (await this.conversationPeople(c.conversation_id)).filter((u) => u !== user.id);
      // Ringing: the other participants' browsers show the call and play the ring.
      this.stream.publish(others, { type: 'call.ringing', callId: c.id, conversationId: c.conversation_id });
    }
  }

  private async roster(channelId: string): Promise<string[]> {
    const { rows } = await this.db.query<{ user_id: string }>(
      'SELECT user_id FROM channel_members WHERE channel_id = $1',
      [channelId],
    );
    return rows.map((r) => r.user_id);
  }

  private async conversationPeople(conversationId: string): Promise<string[]> {
    const { rows } = await this.db.query<{ user_id: string }>(
      'SELECT user_id FROM conversation_participants WHERE conversation_id = $1',
      [conversationId],
    );
    return rows.map((r) => r.user_id);
  }

  // ---- joining ----

  private async present(id: string): Promise<number> {
    const { rows } = await this.db.query<{ n: string }>(
      'SELECT count(DISTINCT identity) AS n FROM call_participants WHERE call_id = $1 AND left_at IS NULL',
      [id],
    );
    return Number(rows[0].n);
  }

  /** Records that somebody is in the room. Joining twice with the same identity keeps one open row. */
  private async enter(
    callId: string,
    identity: string,
    userId: string | null,
    name: string,
    guest: boolean,
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO call_participants (call_id, identity, user_id, name, guest)
       SELECT $1, $2, $3, $4, $5 WHERE NOT EXISTS (
         SELECT 1 FROM call_participants WHERE call_id = $1 AND identity = $2 AND left_at IS NULL)`,
      [callId, identity, userId, name, guest],
    );
  }

  private async ticket(c: CallRow, identity: string, name: string, ttlMs: number, expiresAt: Date) {
    return {
      url: this.engine.url,
      token: await this.engine.token({
        identity,
        name,
        room: c.id,
        ttlSeconds: Math.max(60, Math.floor(ttlMs / 1000)),
      }),
      room: c.id,
      identity,
      expiresAt: expiresAt.toISOString(),
      call: await this.dto(c),
    };
  }

  async join(user: AuthUser, id: string) {
    const c = await this.row(id);
    if (!c || !(await this.viewer(user, c))) throw forbidden();
    if (c.ended_at) throw conflict('call-ended');
    const already = await this.db.query(
      'SELECT 1 FROM call_participants WHERE call_id = $1 AND identity = $2 AND left_at IS NULL',
      [id, user.id],
    );
    if (already.rowCount === 0 && (await this.present(id)) >= (await this.cap()).effective)
      throw conflict('call-full');
    await this.names.seen(user);
    await this.enter(id, user.id, user.id, user.name, false);
    return this.ticket(c, user.id, user.name, DAY_MS, new Date(Date.now() + DAY_MS));
  }

  // ---- ending ----

  async end(user: AuthUser, id: string) {
    const c = await this.row(id);
    if (!c || !(await this.viewer(user, c))) throw forbidden();
    const ch = c.channel_id ? await this.access.channel(c.channel_id) : null;
    const allowed =
      c.started_by === user.id ||
      (await this.fga.check(`user:${user.id}`, 'host', `call:${id}`)) ||
      (ch ? await this.access.isOwner(user, ch) : false) ||
      (await this.access.isAdmin(user));
    if (!allowed) throw forbidden();
    await this.finish(id, user.id);
    return this.dto((await this.row(id)) as CallRow);
  }

  /**
   * Ends a call once: removes everyone from the room, publishes `call.ended`, and posts the summary (duration and who
   * was there, never anything that was said). A channel call is summarised in the channel; a conversation call can
   * not be written into the conversation (the server cannot add a plaintext item to ciphertext), so each person
   * who was in it gets the summary in their "Tunako" channel instead.
   */
  async finish(id: string, actor: string): Promise<void> {
    const ended = await this.db.tx(async (c) => {
      const { rows } = await c.query<CallRow>(
        'UPDATE calls SET ended_at = now(), guest_token_hash = NULL WHERE id = $1 AND ended_at IS NULL RETURNING *',
        [id],
      );
      if (!rows[0]) return null;
      await c.query('UPDATE call_participants SET left_at = now() WHERE call_id = $1 AND left_at IS NULL', [
        id,
      ]);
      await this.publishEnded(c, rows[0], actor);
      return rows[0];
    });
    if (!ended) return;
    await this.engine.deleteRoom(id);
    await this.summarise(ended);
    this.stream.publish(
      ended.channel_id
        ? await this.roster(ended.channel_id)
        : ended.conversation_id
          ? await this.conversationPeople(ended.conversation_id)
          : [ended.started_by],
      {
        type: 'call.ended',
        callId: id,
        ...(ended.channel_id ? { channelId: ended.channel_id } : {}),
        ...(ended.conversation_id ? { conversationId: ended.conversation_id } : {}),
      },
    );
  }

  private async publishEnded(c: PoolClient, call: CallRow, actor: string): Promise<void> {
    const people = (
      await c.query<ParticipantRow>(
        'SELECT DISTINCT ON (identity) identity, user_id, name, guest, joined_at, left_at FROM call_participants WHERE call_id = $1 ORDER BY identity, id',
        [call.id],
      )
    ).rows;
    const endedAt = (
      await c.query<{ now: Date }>('SELECT ended_at AS now FROM calls WHERE id = $1', [call.id])
    ).rows[0].now;
    await this.outbox.add(
      c,
      'app.tunako.chat.call.ended',
      this.urns.call(call.id),
      {
        callUrn: this.urns.call(call.id),
        channelUrn: call.channel_id ? this.urns.channel(call.channel_id) : null,
        conversationUrn: call.conversation_id ? this.urns.conversation(call.conversation_id) : null,
        eventUrn: call.event_urn,
        startedBy: call.started_by,
        startedAt: call.started_at.toISOString(),
        endedAt: endedAt.toISOString(),
        durationSeconds: Math.max(0, Math.round((endedAt.getTime() - call.started_at.getTime()) / 1000)),
        participants: people.map((p) => ({ userId: p.user_id, name: p.name, guest: p.guest })),
        recordingFileUrn: null,
        refs: [],
      },
      actor,
    );
  }

  private async summarise(call: CallRow): Promise<void> {
    const ended = (await this.row(call.id)) as CallRow;
    const people = await this.people(call.id);
    const seconds = Math.max(
      0,
      Math.round(((ended.ended_at as Date).getTime() - call.started_at.getTime()) / 1000),
    );
    const minutes = Math.max(1, Math.round(seconds / 60));
    const names = [...new Set(people.map((p) => p.name))];
    const info = {
      callUrn: this.urns.call(call.id),
      durationSeconds: seconds,
      participantIds: [...new Set(people.map((p) => p.user_id).filter((u): u is string => u !== null))],
      recordingFileUrn: null,
    };
    const text = `Appel terminé · ${minutes} min${names.length ? ` · ${names.join(', ')}` : ''}`;
    if (call.channel_id) {
      const ch = await this.access.channel(call.channel_id);
      if (ch && !ch.archived) await this.systemMessage(ch.id, text, info, `call:${call.id}`);
    } else if (call.conversation_id) {
      for (const userId of info.participantIds) {
        await this.systemMessage(
          await this.channels.ensureSystemChannel(userId),
          text,
          info,
          `call:${call.id}`,
        );
      }
    }
  }

  private async systemMessage(
    channelId: string,
    text: string,
    call: Record<string, unknown>,
    dedupeKey: string,
  ): Promise<void> {
    const ch = await this.access.channel(channelId);
    if (!ch) return;
    const row = await this.messages.postSystem(ch, {
      authorId: 'system',
      kind: 'call-summary',
      text,
      call,
      dedupeKey,
    });
    if (row) await this.messages.afterCreate(ch, row);
  }

  // ---- guest link ----

  private async hostOf(user: AuthUser, id: string): Promise<CallRow> {
    const c = await this.row(id);
    if (!c || !(c.started_by === user.id || (await this.fga.check(`user:${user.id}`, 'host', `call:${id}`))))
      throw forbidden();
    return c;
  }

  /** The link is shown once; only its hash is kept. A new link replaces (revokes) the previous one. */
  async guestLink(user: AuthUser, id: string) {
    const c = await this.hostOf(user, id);
    if (c.ended_at) throw conflict('call-ended');
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + DAY_MS);
    await this.db.query('UPDATE calls SET guest_token_hash = $2, guest_link_expires_at = $3 WHERE id = $1', [
      id,
      hash(token),
      expiresAt,
    ]);
    await this.dropGuests(id);
    return {
      url: `${this.cfg.appUrls.chat.replace(/\/$/, '')}/call/${token}`,
      expiresAt: expiresAt.toISOString(),
    };
  }

  async revokeGuestLink(user: AuthUser, id: string): Promise<void> {
    await this.hostOf(user, id);
    await this.db.query('UPDATE calls SET guest_token_hash = NULL WHERE id = $1', [id]);
    await this.dropGuests(id);
  }

  /** Disconnects the guests of a call (a revoked link, an expired one). */
  async dropGuests(id: string): Promise<void> {
    const guests = await this.db.query<{ identity: string }>(
      'SELECT identity FROM call_participants WHERE call_id = $1 AND guest AND left_at IS NULL',
      [id],
    );
    for (const g of guests.rows) await this.engine.removeParticipant(id, g.identity);
    await this.db.query(
      'UPDATE call_participants SET left_at = now() WHERE call_id = $1 AND guest AND left_at IS NULL',
      [id],
    );
  }

  /** The call a link opens: unknown or revoked is 404 (one answer, so a token cannot be probed), over or expired is 410. */
  private async byToken(token: string): Promise<CallRow> {
    const { rows } = await this.db.query<CallRow>('SELECT * FROM calls WHERE guest_token_hash = $1', [
      hash(token),
    ]);
    const c = rows[0];
    if (!c) {
      // A link of a call that has ended lost its hash: it is gone, which is also what an unknown one says. Over
      // calls are told apart only for the 24 hours the hash is kept after expiry (see maintenance).
      throw notFound('unknown-link');
    }
    if (c.ended_at || !c.guest_link_expires_at || c.guest_link_expires_at <= new Date())
      throw gone('call-over');
    return c;
  }

  async publicCall(token: string) {
    const c = await this.byToken(token);
    const people = await this.people(c.id);
    return {
      title: c.title,
      organizerName: await this.names.of(c.started_by),
      startedAt: c.started_at.toISOString(),
      expiresAt: (c.guest_link_expires_at as Date).toISOString(),
      present: people.filter((p) => p.left_at === null).map((p) => p.name),
    };
  }

  async joinAsGuest(token: string, name: string) {
    const c = await this.byToken(token);
    if ((await this.present(c.id)) >= (await this.cap()).effective) throw conflict('call-full');
    const identity = `guest:${randomBytes(9).toString('base64url')}`;
    const clean = name.trim().slice(0, 80);
    await this.enter(c.id, identity, null, clean, true);
    const expiresAt = c.guest_link_expires_at as Date;
    return this.ticket(c, identity, clean, expiresAt.getTime() - Date.now(), expiresAt);
  }

  // ---- LiveKit webhooks and upkeep ----

  async onEngineEvent(e: { event: string; room?: string; identity?: string; name?: string }): Promise<void> {
    if (!e.room) return;
    const c = await this.row(e.room);
    if (!c || c.ended_at) return;
    if (e.event === 'participant_joined' && e.identity) {
      const guest = e.identity.startsWith('guest:');
      await this.enter(c.id, e.identity, guest ? null : e.identity, e.name ?? e.identity, guest);
    } else if (e.event === 'participant_left' && e.identity) {
      await this.db.query(
        'UPDATE call_participants SET left_at = now() WHERE call_id = $1 AND identity = $2 AND left_at IS NULL',
        [c.id, e.identity],
      );
      if ((await this.present(c.id)) === 0) await this.finish(c.id, 'system');
    } else if (e.event === 'room_finished') {
      await this.finish(c.id, 'system');
    }
  }

  /**
   * Upkeep, every minute: ends the guest access of a link past its 24 hours (the call goes on for members),
   * and compares the rooms with the engine, closing rows of people who are no longer there when a webhook was
   * missed, and ending a call nobody is in.
   */
  async sweep(): Promise<void> {
    const expired = await this.db.query<{ id: string }>(
      'SELECT id FROM calls WHERE ended_at IS NULL AND guest_link_expires_at IS NOT NULL AND guest_link_expires_at <= now()',
    );
    for (const c of expired.rows) {
      await this.dropGuests(c.id);
      await this.db.query(
        'UPDATE calls SET guest_token_hash = NULL, guest_link_expires_at = NULL WHERE id = $1',
        [c.id],
      );
    }
    const running = await this.db.query<{ id: string }>(
      "SELECT id FROM calls WHERE ended_at IS NULL AND started_at < now() - interval '1 minute'",
    );
    for (const c of running.rows) {
      const inRoom = await this.engine.participants(c.id);
      if (inRoom === null) continue;
      await this.db.query(
        "UPDATE call_participants SET left_at = now() WHERE call_id = $1 AND left_at IS NULL AND joined_at < now() - interval '1 minute' AND identity <> ALL($2)",
        [c.id, inRoom],
      );
      if (inRoom.length === 0 && (await this.present(c.id)) === 0) await this.finish(c.id, 'system');
    }
  }
}

import { HttpException } from '@nestjs/common';

/** 503: the call engine cannot be reached. Not in the contract (see the report); `callsEnabled` is the web's cue. */
class ServiceUnavailable extends HttpException {
  constructor() {
    super({ error: 'calls-unavailable' }, 503);
  }
}
