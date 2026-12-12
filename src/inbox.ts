import { Injectable } from '@nestjs/common';
import { type AuthUser, Db } from '@tunako/nest';
import { Access } from './access';
import { Guests } from './guests';
import { notFound } from './http';
import { Messages } from './messages';
import { type MessageRow } from './model';
import { Names } from './names';
import { Urns } from './urns';

const cursorOf = (n: number) => Buffer.from(String(n)).toString('base64url');
const fromCursor = (c?: string) => (c ? Number(Buffer.from(c, 'base64url').toString()) : 0);

/** What waits for the caller: their mentions, their threads, and the "À faire" list Home shows. */
@Injectable()
export class Inbox {
  constructor(
    private readonly db: Db,
    private readonly messages: Messages,
    private readonly names: Names,
    private readonly access: Access,
    private readonly urns: Urns,
    private readonly guests: Guests,
  ) {}

  /** Mentions of the caller, the ones still waiting by default, the oldest wait first. */
  async mentions(user: AuthUser, handled: boolean, limit: number, cursor?: string) {
    const { rows } = await this.db.query<MessageRow & { handled_at: Date | null; mention_at: Date }>(
      `SELECT g.*, m.handled_at, m.created_at AS mention_at FROM mentions m JOIN messages g ON g.id = m.message_id
         JOIN channels c ON c.id = g.channel_id
         WHERE m.user_id = $1 AND m.active AND NOT g.deleted AND c.deleted_at IS NULL
           AND ($2 OR m.handled_at IS NULL) AND g.seq > $3
         ORDER BY g.seq LIMIT $4`,
      [user.id, handled, fromCursor(cursor), limit + 1],
    );
    const page = rows.slice(0, limit);
    const hydrated = await this.messages.hydrate(page, user.id);
    return {
      items: page.map((r, i) => ({
        message: hydrated[i],
        channelId: r.channel_id,
        handled: r.handled_at !== null,
        waitingSince: r.mention_at.toISOString(),
      })),
      nextCursor: rows.length > limit ? cursorOf(Number(page[page.length - 1].seq)) : null,
    };
  }

  async markHandled(user: AuthUser, messageId: string): Promise<void> {
    const res = await this.db.query(
      'UPDATE mentions SET handled_at = COALESCE(handled_at, now()) WHERE message_id = $1 AND user_id = $2 AND active',
      [messageId, user.id],
    );
    if (res.rowCount === 0) throw notFound('not-mentioned');
  }

  /** The threads the caller started or answered in, latest activity first, with what they have not read. */
  async threads(user: AuthUser, unreadOnly: boolean, limit: number, cursor?: string) {
    const offset = fromCursor(cursor);
    const { rows } = await this.db.query<
      MessageRow & { unread_replies: string; last_reply_id: string | null }
    >(
      `SELECT r.*,
         (SELECT count(*) FROM messages x WHERE x.thread_of = r.id AND x.author_id <> $1 AND NOT x.deleted
            AND x.seq > COALESCE((SELECT t.read_seq FROM thread_reads t WHERE t.root_id = r.id AND t.user_id = $1), 0)) AS unread_replies,
         (SELECT x.id FROM messages x WHERE x.thread_of = r.id AND NOT x.deleted ORDER BY x.seq DESC LIMIT 1) AS last_reply_id
       FROM messages r JOIN channels c ON c.id = r.channel_id
       WHERE r.thread_of IS NULL AND r.reply_count > 0 AND c.deleted_at IS NULL AND c.kind IN ('public', 'private')
         AND (r.author_id = $1 OR EXISTS (SELECT 1 FROM messages x WHERE x.thread_of = r.id AND x.author_id = $1))
         AND EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = r.channel_id AND m.user_id = $1)
       ORDER BY r.last_reply_at DESC NULLS LAST, r.seq DESC OFFSET $2 LIMIT $3`,
      [user.id, offset, limit + 1],
    );
    const page = rows.slice(0, limit);
    const kept = unreadOnly ? page.filter((r) => Number(r.unread_replies) > 0) : page;
    const roots = await this.messages.hydrate(kept, user.id);
    const lastIds = kept.map((r) => r.last_reply_id).filter((x): x is string => x !== null);
    const lastRows = lastIds.length
      ? (await this.db.query<MessageRow>('SELECT * FROM messages WHERE id = ANY($1)', [lastIds])).rows
      : [];
    const lasts = await this.messages.hydrate(lastRows, user.id);
    return {
      items: kept.map((r, i) => ({
        root: roots[i],
        channelId: r.channel_id,
        replyCount: r.reply_count,
        unreadReplies: Number(r.unread_replies),
        lastReply: lasts.find((m) => m.id === r.last_reply_id) ?? null,
      })),
      nextCursor: rows.length > limit ? cursorOf(offset + limit) : null,
    };
  }

  /**
   * `GET /api/todo`: mentions that have waited more than 24 hours for an answer (CHAT-057, T-050). The action
   * marks it handled; the object to open is the message itself.
   */
  async todo(user: AuthUser, limit: number) {
    const { rows } = await this.db.query<{
      message_id: string;
      author_id: string;
      channel_name: string;
      created_at: Date;
    }>(
      `SELECT m.message_id, g.author_id, c.name AS channel_name, m.created_at
         FROM mentions m JOIN messages g ON g.id = m.message_id JOIN channels c ON c.id = g.channel_id
         WHERE m.user_id = $1 AND m.active AND m.handled_at IS NULL AND NOT g.deleted AND c.deleted_at IS NULL
           AND m.created_at < now() - interval '24 hours'
         ORDER BY m.created_at`,
      [user.id],
    );
    const items = [];
    for (const r of rows.slice(0, limit)) {
      items.push({
        urn: this.urns.message(r.message_id),
        title: `${await this.names.of(r.author_id)} vous a mentionné dans #${r.channel_name}`,
        due: null,
        actions: [
          {
            id: 'handled',
            label: 'Marquer comme traité',
            method: 'PUT',
            path: `/api/my/mentions/${r.message_id}/handled`,
          },
        ],
      });
    }
    let count = rows.length;
    // The admins are also told when a guest's access ended on its own (T-012).
    if (await this.access.isAdmin(user)) {
      for (const g of await this.guests.expiredRecently()) {
        count++;
        items.push({
          urn: this.urns.channel(g.channelId),
          title: `L'accès de l'invité ${g.name} a expiré`,
          due: null,
          actions: [],
        });
      }
    }
    return { count, items: items.slice(0, limit) };
  }
}
