import { Injectable } from '@nestjs/common';
import { type AuthUser, Db, Fga, Outbox } from '@tunako/nest';
import type { PoolClient } from 'pg';
import { Audit } from './audit';
import { E2ee } from './e2ee';
import { bad, conflict, forbidden, notFound } from './http';
import { newId } from './model';
import { participantTuple } from './rights';
import { Stream } from './stream';
import { Urns } from './urns';

const MAX_PARTICIPANTS = 8;
const PAYLOAD_MAX_BYTES = 256 * 1024;

interface ConversationRow {
  id: string;
  kind: 'dm' | 'group';
  group_id: string;
  created_by: string;
  pending: boolean;
  epoch: number;
  last_seq: number;
  created_at: Date;
  read_seq: number;
  unread: string;
}

export interface ItemInput {
  kind: 'application' | 'commit' | 'proposal';
  epoch: number;
  deviceId: string;
  payload: string;
  clientId?: string;
  addUserIds?: string[];
  removeUserIds?: string[];
  welcomes?: Array<{ deviceId: string; payload: string }>;
}

interface ItemRow {
  seq: number;
  kind: 'application' | 'commit' | 'proposal';
  epoch: number;
  sender_id: string;
  sender_device_id: string;
  payload: string | null;
  deleted: boolean;
  created_at: Date;
}

/**
 * The delivery service of direct messages and groups. Everything a conversation holds is an opaque MLS object a
 * device made: Chat orders it (one sequence number per conversation), hands it to the participants, counts what is
 * unread by `kind`, and applies the one rule it can without reading anything: a commit must be for the next epoch.
 * No text, mention, reaction, card or attachment name ever reaches a column, an event or a log.
 */
@Injectable()
export class Conversations {
  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    private readonly outbox: Outbox,
    private readonly e2ee: E2ee,
    private readonly audit: Audit,
    private readonly stream: Stream,
    private readonly urns: Urns,
  ) {}

  // ---- reading ----

  private async participants(id: string): Promise<string[]> {
    const { rows } = await this.db.query<{ user_id: string }>(
      'SELECT user_id FROM conversation_participants WHERE conversation_id = $1 ORDER BY joined_at, user_id',
      [id],
    );
    return rows.map((r) => r.user_id);
  }

  private async dto(r: ConversationRow) {
    return {
      id: r.id,
      urn: this.urns.conversation(r.id),
      kind: r.kind,
      ...(r.pending ? { pending: true } : {}),
      participantIds: await this.participants(r.id),
      groupId: r.group_id,
      epoch: r.epoch,
      lastSeq: r.last_seq,
      readSeq: r.read_seq,
      unreadCount: Number(r.unread),
      createdAt: r.created_at.toISOString(),
    };
  }

  /** The conversation as the caller sees it, or null (not a participant, or pending and somebody else's). */
  private async row(userId: string, id: string): Promise<ConversationRow | null> {
    const { rows } = await this.db.query<ConversationRow>(
      `SELECT c.*, p.read_seq,
         (SELECT count(*) FROM conversation_items i WHERE i.conversation_id = c.id AND i.kind = 'application'
            AND i.sender_id <> $1 AND NOT i.deleted AND i.seq > p.read_seq) AS unread
       FROM conversations c JOIN conversation_participants p ON p.conversation_id = c.id AND p.user_id = $1
       WHERE c.id = $2 AND (NOT c.pending OR c.created_by = $1)`,
      [userId, id],
    );
    return rows[0] ?? null;
  }

  async list(user: AuthUser) {
    const { rows } = await this.db.query<ConversationRow>(
      `SELECT c.*, p.read_seq,
         (SELECT count(*) FROM conversation_items i WHERE i.conversation_id = c.id AND i.kind = 'application'
            AND i.sender_id <> $1 AND NOT i.deleted AND i.seq > p.read_seq) AS unread
       FROM conversations c JOIN conversation_participants p ON p.conversation_id = c.id AND p.user_id = $1
       WHERE NOT c.pending OR c.created_by = $1 ORDER BY c.last_activity_at DESC`,
      [user.id],
    );
    return Promise.all(rows.map((r) => this.dto(r)));
  }

  async get(user: AuthUser, id: string) {
    const r = await this.row(user.id, id);
    if (!r) throw forbidden();
    return this.dto(r);
  }

  // ---- creating ----

  /** `POST /api/conversations`: the creator already made the MLS group locally and claimed the key packages. */
  async create(user: AuthUser, b: { participantIds: string[]; groupId: string; deviceId: string }) {
    const others = b.participantIds;
    if (
      others.length < 1 ||
      others.length > MAX_PARTICIPANTS - 1 ||
      others.includes(user.id) ||
      new Set(others).size !== others.length
    ) {
      throw bad('participants');
    }
    if (!(await this.e2ee.mine(user, b.deviceId))) throw forbidden('not-your-device');
    const missing = await this.e2ee.withoutDevice(others);
    if (missing.length > 0) throw conflict('missing-devices', { missing });
    const dmKey = others.length === 1 ? [user.id, others[0]].sort().join(':') : null;
    if (dmKey) {
      const existing = await this.db.query<{ id: string }>(
        'SELECT id FROM conversations WHERE dm_key = $1 AND NOT pending',
        [dmKey],
      );
      if (existing.rows[0]) return { status: 200, conversation: await this.get(user, existing.rows[0].id) };
      // The creator's own pending attempt is returned too, so a retry does not pile up.
      const mine = await this.db.query<{ id: string }>(
        'SELECT id FROM conversations WHERE dm_key = $1 AND pending AND created_by = $2',
        [dmKey, user.id],
      );
      if (mine.rows[0]) return { status: 200, conversation: await this.get(user, mine.rows[0].id) };
    }
    const id = newId();
    const all = [user.id, ...others];
    await this.db.tx(async (c) => {
      await c.query(
        'INSERT INTO conversations (id, kind, group_id, created_by, dm_key) VALUES ($1,$2,$3,$4,$5)',
        [id, others.length === 1 ? 'dm' : 'group', b.groupId, user.id, dmKey],
      );
      for (const u of all)
        await c.query('INSERT INTO conversation_participants (conversation_id, user_id) VALUES ($1, $2)', [
          id,
          u,
        ]);
    });
    await this.fga.write(all.map((u) => participantTuple(id, u)));
    return { status: 201, conversation: await this.get(user, id) };
  }

  // ---- items ----

  private itemDto(r: ItemRow) {
    return {
      seq: r.seq,
      kind: r.kind,
      epoch: r.epoch,
      senderId: r.sender_id,
      senderDeviceId: r.sender_device_id,
      ...(r.deleted || r.payload === null ? {} : { payload: r.payload }),
      deleted: r.deleted,
      createdAt: r.created_at.toISOString(),
    };
  }

  /**
   * Items after a sequence number, in order, handshakes and messages interleaved. A deleted one is a tombstone with
   * no payload so numbering has no hole.
   * TODO(contract): "a device only receives items from the epoch at which it joined" needs the calling device
   * (a `deviceId` query parameter); without it every participant device gets the whole history and a device that
   * joined late simply cannot decrypt what is older than its welcome.
   */
  async items(user: AuthUser, id: string, afterSeq: number, limit: number) {
    const conv = await this.row(user.id, id);
    if (!conv) throw forbidden();
    const { rows } = await this.db.query<ItemRow>(
      'SELECT seq, kind, epoch, sender_id, sender_device_id, payload, deleted, created_at FROM conversation_items WHERE conversation_id = $1 AND seq > $2 ORDER BY seq LIMIT $3',
      [id, afterSeq, limit],
    );
    return { items: rows.map((r) => this.itemDto(r)), lastSeq: conv.last_seq };
  }

  async post(user: AuthUser, id: string, b: ItemInput) {
    if (!(await this.row(user.id, id))) throw forbidden();
    if (Math.ceil((b.payload.length * 3) / 4) > PAYLOAD_MAX_BYTES) throw bad('payload-too-large');
    const device = await this.e2ee.mine(user, b.deviceId);
    if (!device) throw forbidden('not-your-device');
    const result = await this.db.tx(async (c) => {
      const locked = await c.query<{ epoch: number; last_seq: number; pending: boolean; created_by: string }>(
        'SELECT epoch, last_seq, pending, created_by FROM conversations WHERE id = $1 FOR UPDATE',
        [id],
      );
      const conv = locked.rows[0];
      if (b.clientId) {
        const dup = await c.query<ItemRow>(
          `SELECT seq, kind, epoch, sender_id, sender_device_id, payload, deleted, created_at FROM conversation_items
             WHERE conversation_id = $1 AND sender_device_id = $2 AND client_id = $3`,
          [id, b.deviceId, b.clientId],
        );
        if (dup.rows[0])
          return {
            item: dup.rows[0],
            welcomeUsers: [] as string[],
            recipients: [] as string[],
            notify: false,
          };
      }
      // The one rule the server can enforce blind: a commit is for the next epoch, anything else for this one.
      const expected = b.kind === 'commit' ? conv.epoch + 1 : conv.epoch;
      if (b.epoch !== expected) throw conflict('epoch-conflict', { epoch: conv.epoch });
      if (conv.pending && b.kind !== 'commit') throw conflict('conversation-pending');
      const current = (
        await c.query<{ user_id: string }>(
          'SELECT user_id FROM conversation_participants WHERE conversation_id = $1',
          [id],
        )
      ).rows.map((r) => r.user_id);
      const add = b.kind === 'commit' ? (b.addUserIds ?? []).filter((u) => !current.includes(u)) : [];
      const remove = b.kind === 'commit' ? (b.removeUserIds ?? []).filter((u) => current.includes(u)) : [];
      const after = current.length + add.length - remove.length;
      if (after > MAX_PARTICIPANTS) throw bad('more-than-8-participants');
      if (after < 2 && b.kind === 'commit' && !conv.pending) throw bad('fewer-than-2-participants');
      const welcomeDevices = b.kind === 'commit' ? (b.welcomes ?? []) : [];
      const targets = await this.welcomeTargets(
        c,
        welcomeDevices.map((w) => w.deviceId),
        [...current, ...add],
      );
      const seq = conv.last_seq + 1;
      const inserted = await c.query<ItemRow>(
        `INSERT INTO conversation_items (conversation_id, seq, kind, epoch, sender_id, sender_device_id, payload, client_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING seq, kind, epoch, sender_id, sender_device_id, payload, deleted, created_at`,
        [id, seq, b.kind, b.epoch, user.id, b.deviceId, b.payload, b.clientId ?? null],
      );
      await c.query(
        `UPDATE conversations SET last_seq = $2, epoch = $3, pending = false, last_activity_at = now() WHERE id = $1`,
        [id, seq, b.kind === 'commit' ? b.epoch : conv.epoch],
      );
      for (const u of add) {
        await c.query(
          'INSERT INTO conversation_participants (conversation_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [id, u],
        );
      }
      if (remove.length > 0) {
        await c.query(
          'DELETE FROM conversation_participants WHERE conversation_id = $1 AND user_id = ANY($2)',
          [id, remove],
        );
      }
      for (const w of welcomeDevices) {
        await c.query('INSERT INTO welcomes (id, conversation_id, device_id, payload) VALUES ($1,$2,$3,$4)', [
          newId(),
          id,
          w.deviceId,
          w.payload,
        ]);
      }
      const recipients = [...current, ...add].filter((u) => u !== user.id && !remove.includes(u));
      if (b.kind === 'application' && recipients.length > 0) {
        // No content, no message URN: who, which conversation, which sequence number (CHAT-055).
        await this.outbox.add(
          c,
          'app.tunako.chat.conversation.notified',
          this.urns.conversation(id),
          {
            conversationUrn: this.urns.conversation(id),
            senderId: user.id,
            recipientIds: recipients as [string],
            seq,
            refs: [],
          }, // 1 to 7 by the 8-person limit
          user.id,
        );
      }
      return {
        item: inserted.rows[0],
        welcomeUsers: targets,
        recipients,
        notify: true,
        add,
        remove,
        all: [...current, ...add],
      };
    });
    if (!result.notify) return this.itemDto(result.item);
    const {
      add = [],
      remove = [],
      all = [],
    } = result as { add?: string[]; remove?: string[]; all?: string[] };
    await this.fga.write(add.map((u) => participantTuple(id, u)));
    await this.fga.delete(remove.map((u) => participantTuple(id, u)));
    await this.e2ee.touch(b.deviceId);
    this.stream.publish(all, { type: 'conversation.item', conversationId: id, seq: result.item.seq });
    for (const w of b.welcomes ?? []) {
      const owner = await this.db.query<{ user_id: string }>('SELECT user_id FROM devices WHERE id = $1', [
        w.deviceId,
      ]);
      if (owner.rows[0])
        this.stream.publish([owner.rows[0].user_id], { type: 'welcome.available', deviceId: w.deviceId });
    }
    return this.itemDto(result.item);
  }

  /** A welcome is for an active device of somebody who is in the group after the commit; anything else is refused. */
  private async welcomeTargets(c: PoolClient, deviceIds: string[], members: string[]): Promise<string[]> {
    if (deviceIds.length === 0) return [];
    const { rows } = await c.query<{ id: string; user_id: string }>(
      'SELECT id, user_id FROM devices WHERE id = ANY($1) AND revoked_at IS NULL',
      [deviceIds],
    );
    if (rows.length !== new Set(deviceIds).size || rows.some((r) => !members.includes(r.user_id)))
      throw bad('welcome-for-an-unknown-device');
    return rows.map((r) => r.user_id);
  }

  /** The sender erases their ciphertext for everybody; handshakes are not deletable, the group would break. */
  async deleteItem(user: AuthUser, id: string, seq: number): Promise<void> {
    if (!(await this.row(user.id, id))) throw forbidden();
    const found = await this.db.query<{ sender_id: string; kind: string }>(
      'SELECT sender_id, kind FROM conversation_items WHERE conversation_id = $1 AND seq = $2',
      [id, seq],
    );
    if (!found.rows[0]) throw notFound('unknown-item');
    if (found.rows[0].sender_id !== user.id || found.rows[0].kind !== 'application') throw forbidden();
    await this.db.tx(async (c) => {
      await c.query(
        'UPDATE conversation_items SET payload = NULL, deleted = true WHERE conversation_id = $1 AND seq = $2',
        [id, seq],
      );
      // The fact, never a content (CHAT-006).
      await this.audit.add('conversation.item.deleted', user.id, this.urns.conversation(id), { seq }, c);
    });
    this.stream.publish(await this.participants(id), { type: 'conversation.item', conversationId: id, seq });
  }

  async setRead(user: AuthUser, id: string, seq: number) {
    const conv = await this.row(user.id, id);
    if (!conv) throw forbidden();
    await this.db.query(
      'UPDATE conversation_participants SET read_seq = $3 WHERE conversation_id = $1 AND user_id = $2',
      [id, user.id, Math.min(Math.max(seq, 0), conv.last_seq)],
    );
    this.stream.publish([user.id], { type: 'conversation.item', conversationId: id, seq: conv.last_seq });
    return this.get(user, id);
  }
}
