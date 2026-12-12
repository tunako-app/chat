import { Inject, Injectable } from '@nestjs/common';
import {
  type AuthUser,
  Db,
  extractMentions,
  extractUrns,
  Fga,
  Outbox,
  parseUrn,
  TUNAKO_CONFIG,
  type TunakoConfig,
} from '@tunako/nest';
import type { PoolClient } from 'pg';
import { Access } from './access';
import { Audit } from './audit';
import { bad, forbidden, notFound } from './http';
import { type ChannelRow, iso, MESSAGE_MAX, type MessageRow, newId } from './model';
import { messageTuple } from './rights';
import { Stream } from './stream';
import { Urns } from './urns';

/** What anyone who writes a message (a person, an app, Chat itself) hands to {@link Messages.create}. */
export interface NewMessage {
  authorId: string;
  text?: string;
  kind?: MessageRow['kind'];
  threadOf?: string | null;
  attachments?: string[];
  taskUrn?: string | null;
  cards?: string[];
  actions?: unknown[];
  call?: Record<string, unknown>;
  clientId?: string;
  /** Makes a retry or a redelivered event post once. */
  dedupeKey?: string;
  /** A guest's internal URNs are not refs. */
  guest?: boolean;
  /** An import keeps the original date. */
  createdAt?: Date;
}

export interface Created {
  row: MessageRow;
  /** Mentioned people who are not on the channel's roster: nothing was sent to them (T-008). */
  suggestAdd: string[];
  /** False when `clientId` or `dedupeKey` found the message already there. */
  fresh: boolean;
}

/** Reads a hydrated message out of rows: the contract's `Message`, with the caller's own reactions. */
@Injectable()
export class Messages {
  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    private readonly outbox: Outbox,
    private readonly access: Access,
    private readonly audit: Audit,
    private readonly urns: Urns,
    private readonly stream: Stream,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  // ---- the contract's Message ----

  async hydrate(rows: MessageRow[], userId: string) {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const reactions = await this.db.query<{
      message_id: string;
      emoji: string;
      count: string;
      mine: boolean;
      user_ids: string[];
    }>(
      `SELECT message_id, emoji, count(*) AS count, bool_or(user_id = $2) AS mine,
         (array_agg(user_id ORDER BY created_at))[1:10] AS user_ids
       FROM reactions WHERE message_id = ANY($1) GROUP BY message_id, emoji ORDER BY min(created_at)`,
      [ids, userId],
    );
    const pinned = await this.db.query<{ message_id: string }>(
      'SELECT message_id FROM pins WHERE message_id = ANY($1)',
      [ids],
    );
    const former = await this.db.query<{ user_id: string }>(
      'SELECT user_id FROM people WHERE former AND user_id = ANY($1)',
      [[...new Set(rows.map((r) => r.author_id))]],
    );
    const pins = new Set(pinned.rows.map((p) => p.message_id));
    const gone = new Set(former.rows.map((f) => f.user_id));
    return rows.map((r) =>
      this.dto(
        r,
        reactions.rows.filter((x) => x.message_id === r.id),
        pins.has(r.id),
        gone.has(r.author_id),
      ),
    );
  }

  private dto(
    r: MessageRow,
    reactions: Array<{ emoji: string; count: string; mine: boolean; user_ids: string[] }>,
    pinned: boolean,
    former: boolean,
  ) {
    return {
      id: r.id,
      urn: this.urns.message(r.id),
      channelId: r.channel_id,
      channelUrn: this.urns.channel(r.channel_id),
      authorId: r.author_id,
      former,
      text: r.deleted ? '' : r.text,
      kind: r.kind,
      threadOf: r.thread_of,
      replyCount: r.reply_count,
      lastReplyAt: iso(r.last_reply_at),
      editedAt: iso(r.edited_at),
      deleted: r.deleted,
      reactions: reactions.map((x) => ({
        emoji: x.emoji,
        count: Number(x.count),
        mine: x.mine,
        userIds: x.user_ids,
      })),
      pinned,
      attachments: r.attachments.map((fileUrn) => ({ fileUrn })),
      mentions: r.mentions,
      everyone: r.everyone,
      taskUrn: r.task_urn,
      cards: r.cards,
      actions: r.actions ?? [],
      ...(r.call ? { call: r.call } : {}),
      refs: r.refs,
      createdAt: r.created_at.toISOString(),
    };
  }

  async one(id: string): Promise<MessageRow | null> {
    const { rows } = await this.db.query<MessageRow>('SELECT * FROM messages WHERE id = $1', [id]);
    return rows[0] ?? null;
  }

  /** The message and its channel, for a caller who may read it; 403 otherwise, whether or not it exists. */
  async readable(user: AuthUser, id: string): Promise<{ row: MessageRow; channel: ChannelRow }> {
    const row = await this.one(id);
    const channel = row ? await this.access.channel(row.channel_id) : null;
    if (!row || !channel || !(await this.access.canRead(user, channel))) throw forbidden();
    return { row, channel };
  }

  async get(user: AuthUser, id: string) {
    const { row } = await this.readable(user, id);
    return (await this.hydrate([row], user.id))[0];
  }

  // ---- writing ----

  /**
   * The one place a message is inserted. Parses mentions and references, counts the reply on its root, writes the
   * mention rows (inactive for somebody off the roster), and emits `message.created` for what a person wrote.
   * Runs inside the caller's transaction; what has to happen after the commit is {@link afterCreate}.
   */
  async create(c: PoolClient, ch: ChannelRow, nm: NewMessage): Promise<Created> {
    const text = nm.text ?? '';
    if (nm.clientId) {
      const dup = await c.query<MessageRow>(
        'SELECT * FROM messages WHERE channel_id = $1 AND author_id = $2 AND client_id = $3',
        [ch.id, nm.authorId, nm.clientId],
      );
      if (dup.rows[0]) return { row: dup.rows[0], suggestAdd: [], fresh: false };
    }
    if (nm.dedupeKey) {
      const dup = await c.query<MessageRow>(
        'SELECT * FROM messages WHERE channel_id = $1 AND dedupe_key = $2',
        [ch.id, nm.dedupeKey],
      );
      if (dup.rows[0]) return { row: dup.rows[0], suggestAdd: [], fresh: false };
    }
    const kind = nm.kind ?? 'user';
    const parsed =
      kind === 'user' ? this.parse(text, nm.guest ?? false) : { mentions: [], everyone: false, refs: [] };
    const id = newId();
    const { rows } = await c.query<MessageRow>(
      `INSERT INTO messages (id, channel_id, author_id, text, kind, thread_of, attachments, mentions, everyone, refs,
         task_urn, cards, actions, call, client_id, dedupe_key, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16, COALESCE($17, now())) RETURNING *`,
      [
        id,
        ch.id,
        nm.authorId,
        text,
        kind,
        nm.threadOf ?? null,
        nm.attachments ?? [],
        parsed.mentions,
        parsed.everyone,
        parsed.refs,
        nm.taskUrn ?? null,
        nm.cards ?? [],
        nm.actions ? JSON.stringify(nm.actions) : null,
        nm.call ? JSON.stringify(nm.call) : null,
        nm.clientId ?? null,
        nm.dedupeKey ?? null,
        nm.createdAt ?? null,
      ],
    );
    const row = rows[0];
    if (nm.threadOf) {
      await c.query(
        'UPDATE messages SET reply_count = reply_count + 1, last_reply_at = now() WHERE id = $1',
        [nm.threadOf],
      );
      // Answering is reading, and answering a thread you were mentioned in settles the mention.
      await c.query(
        `INSERT INTO thread_reads (root_id, user_id, read_seq) VALUES ($1, $2, $3)
         ON CONFLICT (root_id, user_id) DO UPDATE SET read_seq = EXCLUDED.read_seq`,
        [nm.threadOf, nm.authorId, row.seq],
      );
      await c.query(
        `UPDATE mentions SET handled_at = now() WHERE user_id = $2 AND handled_at IS NULL
           AND message_id IN (SELECT id FROM messages WHERE id = $1 OR thread_of = $1)`,
        [nm.threadOf, nm.authorId],
      );
    }
    const { active, suggestAdd } = await this.mentionRows(c, ch, row, nm.authorId);
    await this.emitCreated(c, ch, row, active, parsed.everyone);
    return { row, suggestAdd, fresh: true };
  }

  /** `<@id>` mentions, `@canal`, and the URNs and app URLs in the text (a guest's internal URNs are dropped). */
  parse(text: string, guest: boolean) {
    const refs = guest ? [] : extractUrns(text, { org: this.cfg.org, apps: this.cfg.appUrls });
    return { mentions: extractMentions(text), everyone: /(^|\s)@canal(?![A-Za-z0-9_])/i.test(text), refs };
  }

  /** Active mention rows for people on the roster; inactive ones (and a suggestion) for the others. */
  private async mentionRows(c: PoolClient, ch: ChannelRow, row: MessageRow, authorId: string) {
    const active: string[] = [];
    const suggestAdd: string[] = [];
    const others = row.mentions.filter((u) => u !== authorId);
    if (others.length === 0) return { active, suggestAdd };
    const roster =
      ch.kind === 'thread'
        ? new Set(others) // the discussion about an object has no roster: whoever can see it, sees the mention
        : new Set(
            (
              await c.query<{ user_id: string }>(
                'SELECT user_id FROM channel_members WHERE channel_id = $1 AND user_id = ANY($2)',
                [ch.id, others],
              )
            ).rows.map((r) => r.user_id),
          );
    for (const u of others) {
      const on = roster.has(u);
      await c.query(
        `INSERT INTO mentions (message_id, channel_id, user_id, active) VALUES ($1, $2, $3, $4)
         ON CONFLICT (message_id, user_id) DO NOTHING`,
        [row.id, ch.id, u, on],
      );
      (on ? active : suggestAdd).push(u);
    }
    return { active, suggestAdd };
  }

  private async emitCreated(
    c: PoolClient,
    ch: ChannelRow,
    row: MessageRow,
    mentions: string[],
    everyone: boolean,
  ) {
    if (row.kind !== 'user' || ch.kind === 'system') return;
    const channelUrn = ch.kind === 'thread' ? this.urns.thread(ch.id) : this.urns.channel(ch.id);
    const refs = [
      ...(ch.kind === 'thread' && ch.about_urn ? [{ urn: ch.about_urn, rel: 'mentions' as const }] : []),
      ...row.refs.map((urn) => ({ urn, rel: 'mentions' as const })),
      ...row.attachments.map((urn) => ({ urn, rel: 'attachment' as const })),
    ];
    await this.outbox.add(
      c,
      'app.tunako.chat.message.created',
      this.urns.message(row.id),
      {
        messageUrn: this.urns.message(row.id),
        channelUrn,
        authorId: row.author_id,
        text: row.text,
        ...(row.thread_of ? { threadOf: this.urns.message(row.thread_of) } : {}),
        mentions,
        refs,
        attachments: row.attachments,
        everyone,
      },
      row.author_id,
    );
  }

  /** A message Chat or an app writes (no right check, no author session): the row when it was new, null on a repeat. */
  async postSystem(ch: ChannelRow, nm: NewMessage): Promise<MessageRow | null> {
    const created = await this.db.tx((c) => this.create(c, ch, nm));
    return created.fresh ? created.row : null;
  }

  /** After the commit: the message's tuple (so the hub and the cards can check it) and the live notice. */
  async afterCreate(ch: ChannelRow, row: MessageRow): Promise<void> {
    if (ch.kind !== 'thread') await this.fga.write([messageTuple(row.id, ch.id)]).catch(() => undefined);
    const to = ch.kind === 'thread' ? [] : await this.rosterOf(ch.id);
    this.stream.publish(to, { type: 'message.created', channelId: ch.id, messageId: row.id });
  }

  private async rosterOf(channelId: string): Promise<string[]> {
    const { rows } = await this.db.query<{ user_id: string }>(
      'SELECT user_id FROM channel_members WHERE channel_id = $1',
      [channelId],
    );
    return rows.map((r) => r.user_id);
  }

  /** `POST /api/channels/{id}/messages`. */
  async post(
    user: AuthUser,
    channelId: string,
    body: { text?: string; threadOf?: string; attachments?: Array<{ fileUrn: string }>; clientId?: string },
  ) {
    const ch = await this.access.postable(user, channelId);
    return this.postIn(user, ch, body);
  }

  async postIn(
    user: AuthUser,
    ch: ChannelRow,
    body: { text?: string; threadOf?: string; attachments?: Array<{ fileUrn: string }>; clientId?: string },
  ) {
    const text = body.text ?? '';
    const files = (body.attachments ?? []).map((a) => a.fileUrn);
    if (text.length > MESSAGE_MAX || (text.trim() === '' && files.length === 0) || files.length > 20)
      throw bad('invalid-message');
    const guest = user.kind === 'guest';
    if (guest && files.length > 0) throw forbidden('guests-have-no-drive');
    for (const urn of files) {
      const p = parseUrn(urn);
      if (p?.app !== 'drive' || p.type !== 'file' || !(await this.fga.canView(user.id, urn)))
        throw notFound('file-not-found');
    }
    let root: MessageRow | null = null;
    if (body.threadOf) {
      root = await this.one(body.threadOf);
      if (!root || root.channel_id !== ch.id) throw notFound('thread-root-not-found');
      if (root.thread_of) throw bad('reply-to-a-reply');
    }
    const created = await this.db.tx((c) =>
      this.create(c, ch, {
        authorId: user.id,
        text,
        threadOf: root?.id,
        attachments: files,
        clientId: body.clientId,
        guest,
      }),
    );
    if (created.fresh) {
      // Posting moves the author's own read marker: they have seen everything up to their message.
      if (!root) {
        await this.db.query(
          'UPDATE channel_members SET read_seq = GREATEST(read_seq, $3) WHERE channel_id = $1 AND user_id = $2',
          [ch.id, user.id, created.row.seq],
        );
      }
      await this.afterCreate(ch, created.row);
    }
    const [message] = await this.hydrate([created.row], user.id);
    return { ...message, suggestAdd: created.suggestAdd };
  }

  /** `PATCH /api/messages/{id}`: the author, the text only. Newly mentioned people are notified (through the event). */
  async edit(user: AuthUser, id: string, text: string) {
    const { row, channel } = await this.readable(user, id);
    if (row.author_id !== user.id || row.deleted || row.kind !== 'user') throw forbidden();
    if (text.length === 0 || text.length > MESSAGE_MAX) throw bad('invalid-message');
    const parsed = this.parse(text, user.kind === 'guest');
    const updated = await this.db.tx(async (c) => {
      const { rows } = await c.query<MessageRow>(
        `UPDATE messages SET text = $2, edited_at = now(), mentions = $3, everyone = $4, refs = $5 WHERE id = $1 RETURNING *`,
        [id, text, parsed.mentions, parsed.everyone, parsed.refs],
      );
      const before = new Set(
        (
          await c.query<{ user_id: string }>('SELECT user_id FROM mentions WHERE message_id = $1', [id])
        ).rows.map((r) => r.user_id),
      );
      await c.query('DELETE FROM mentions WHERE message_id = $1 AND user_id <> ALL($2)', [
        id,
        parsed.mentions,
      ]);
      const { active } = await this.mentionRows(c, channel, rows[0], user.id);
      // The event is how the hub reindexes the text; only the newly mentioned are listed so nobody is told twice.
      // TODO(contract): there is no `message.updated` event, so an edit republishes `message.created`.
      await this.emitCreated(
        c,
        channel,
        rows[0],
        active.filter((u) => !before.has(u)),
        false,
      );
      return rows[0];
    });
    this.stream.publish(await this.rosterOf(channel.id), {
      type: 'message.updated',
      channelId: channel.id,
      messageId: id,
    });
    const [message] = await this.hydrate([updated], user.id);
    return { ...message, suggestAdd: [] };
  }

  /** `DELETE /api/messages/{id}`: the author, a channel owner or an admin. The text is erased, replies stay. */
  async remove(user: AuthUser, id: string): Promise<void> {
    const { row, channel } = await this.readable(user, id);
    const allowed =
      row.author_id === user.id ||
      (await this.access.isOwner(user, channel)) ||
      (await this.access.isAdmin(user));
    if (!allowed) throw forbidden();
    await this.db.tx(async (c) => {
      await c.query(
        `UPDATE messages SET text = '', deleted = true, attachments = '{}', mentions = '{}', refs = '{}', everyone = false,
           cards = '{}', actions = NULL WHERE id = $1`,
        [id],
      );
      await c.query('DELETE FROM mentions WHERE message_id = $1', [id]);
      await c.query('DELETE FROM pins WHERE message_id = $1', [id]);
      await c.query('DELETE FROM reactions WHERE message_id = $1', [id]);
      await this.outbox.addDeleted(c, this.urns.message(id), user.id);
      // The actor and the place, never the text.
      await this.audit.add(
        'message.deleted',
        user.id,
        this.urns.message(id),
        { channelId: channel.id, authorId: row.author_id },
        c,
      );
    });
    this.stream.publish(await this.rosterOf(channel.id), {
      type: 'message.deleted',
      channelId: channel.id,
      messageId: id,
    });
  }

  // ---- reading lists ----

  /** `GET /api/channels/{id}/messages`: top-level messages, oldest first within the page. */
  async list(
    user: AuthUser,
    channelId: string,
    q: { before?: string; after?: string; around?: string; limit: number },
  ) {
    const ch = await this.access.readable(user, channelId);
    const anchorId = q.before ?? q.after ?? q.around;
    let anchor: MessageRow | null = null;
    if (anchorId) {
      anchor = await this.one(anchorId);
      if (!anchor || anchor.channel_id !== ch.id) throw notFound('anchor-not-found');
    }
    const top = (cond: string, order: 'ASC' | 'DESC', n: number) =>
      this.db
        .query<MessageRow>(
          `SELECT * FROM messages WHERE channel_id = $1 AND thread_of IS NULL ${cond} ORDER BY seq ${order} LIMIT ${n}`,
          anchor ? [ch.id, anchor.seq] : [ch.id],
        )
        .then((r) => r.rows);
    let rows: MessageRow[];
    if (q.around && anchor) {
      const half = Math.max(1, Math.floor(q.limit / 2));
      const older = await top('AND seq <= $2', 'DESC', half);
      const newer = await top('AND seq > $2', 'ASC', half);
      rows = [...older.reverse(), ...newer];
    } else if (q.before && anchor) {
      rows = (await top('AND seq < $2', 'DESC', q.limit)).reverse();
    } else if (q.after && anchor) {
      rows = await top('AND seq > $2', 'ASC', q.limit);
    } else {
      rows = (await top('', 'DESC', q.limit)).reverse();
    }
    const first = rows[0];
    const last = rows[rows.length - 1];
    const exists = async (cond: string, seq: string) =>
      (
        await this.db.query(
          `SELECT 1 FROM messages WHERE channel_id = $1 AND thread_of IS NULL AND ${cond} LIMIT 1`,
          [ch.id, seq],
        )
      ).rowCount === 1;
    const marker = await this.db.query<{ id: string }>(
      `SELECT g.id FROM messages g JOIN channel_members m ON m.channel_id = g.channel_id AND m.user_id = $2
         WHERE g.channel_id = $1 AND g.thread_of IS NULL AND g.seq <= m.read_seq ORDER BY g.seq DESC LIMIT 1`,
      [ch.id, user.id],
    );
    return {
      items: await this.hydrate(rows, user.id),
      hasOlder: first ? await exists('seq < $2', first.seq) : false,
      hasNewer: last ? await exists('seq > $2', last.seq) : false,
      lastReadMessageId: marker.rows[0]?.id ?? null,
    };
  }

  /** `GET /api/messages/{id}/replies`. Opening a thread reads it. */
  async replies(user: AuthUser, id: string, limit: number, after?: string) {
    const { row } = await this.readable(user, id);
    if (row.thread_of) throw bad('reply-has-no-thread');
    const anchor = after ? await this.one(after) : null;
    const { rows } = await this.db.query<MessageRow>(
      'SELECT * FROM messages WHERE thread_of = $1 AND seq > $2 ORDER BY seq LIMIT $3',
      [id, anchor?.seq ?? 0, limit],
    );
    const lastSeq = rows[rows.length - 1]?.seq;
    if (lastSeq) {
      await this.db.query(
        `INSERT INTO thread_reads (root_id, user_id, read_seq) VALUES ($1, $2, $3)
         ON CONFLICT (root_id, user_id) DO UPDATE SET read_seq = GREATEST(thread_reads.read_seq, EXCLUDED.read_seq)`,
        [id, user.id, lastSeq],
      );
    }
    const all = await this.hydrate([row, ...rows], user.id);
    return { root: all[0], replies: all.slice(1) };
  }

  // ---- reactions, pins, read marker, files ----

  async react(user: AuthUser, id: string, emoji: string, on: boolean) {
    const { row, channel } = await this.readable(user, id);
    if (on) {
      if (!(await this.access.canPost(user, channel))) throw forbidden();
      if (row.deleted) throw bad('deleted');
      await this.db.query(
        'INSERT INTO reactions (message_id, user_id, emoji) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [id, user.id, emoji],
      );
    } else {
      await this.db.query('DELETE FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3', [
        id,
        user.id,
        emoji,
      ]);
    }
    this.stream.publish(await this.rosterOf(channel.id), {
      type: 'message.updated',
      channelId: channel.id,
      messageId: id,
    });
    return (await this.hydrate([row], user.id))[0].reactions;
  }

  /** Public channel: anyone on the roster. Private channel: its owner. */
  private async mayPin(user: AuthUser, ch: ChannelRow): Promise<boolean> {
    if (ch.kind === 'public') return this.fga.check(`user:${user.id}`, 'roster', `channel:${ch.id}`);
    return (await this.access.isOwner(user, ch)) || (await this.access.isAdmin(user));
  }

  async pin(user: AuthUser, channelId: string, messageId: string, on: boolean): Promise<void> {
    const ch = await this.access.readable(user, channelId);
    if (!(await this.mayPin(user, ch))) throw forbidden();
    const m = await this.one(messageId);
    if (!m || m.channel_id !== ch.id) throw notFound('message-not-in-channel');
    if (on) {
      await this.db.query(
        'INSERT INTO pins (channel_id, message_id, pinned_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [ch.id, messageId, user.id],
      );
    } else {
      await this.db.query('DELETE FROM pins WHERE channel_id = $1 AND message_id = $2', [ch.id, messageId]);
    }
    this.stream.publish(await this.rosterOf(ch.id), { type: 'channel.updated', channelId: ch.id });
  }

  async pins(user: AuthUser, channelId: string) {
    const ch = await this.access.readable(user, channelId);
    const { rows } = await this.db.query<MessageRow>(
      `SELECT g.* FROM pins p JOIN messages g ON g.id = p.message_id WHERE p.channel_id = $1 AND NOT g.deleted
       ORDER BY p.pinned_at DESC`,
      [ch.id],
    );
    return this.hydrate(rows, user.id);
  }

  /** Moves the read marker; pointing at an older message marks the later ones unread, `null` the whole channel. */
  async setReadMarker(user: AuthUser, channelId: string, messageId: string | null) {
    const ch = await this.access.readable(user, channelId);
    let seq = '0';
    if (messageId) {
      const m = await this.one(messageId);
      if (!m || m.channel_id !== ch.id) throw notFound('message-not-in-channel');
      seq = m.seq;
    }
    const res = await this.db.query(
      'UPDATE channel_members SET read_seq = $3 WHERE channel_id = $1 AND user_id = $2',
      [ch.id, user.id, seq],
    );
    if (res.rowCount === 0) throw forbidden('not-on-the-roster');
    const { rows } = await this.db.query<{ unread: string; mentions: string }>(
      `SELECT (SELECT count(*) FROM messages g WHERE g.channel_id = $1 AND g.thread_of IS NULL AND NOT g.deleted
                 AND g.seq > $3 AND g.author_id <> $2) AS unread,
              (SELECT count(*) FROM mentions mm JOIN messages mg ON mg.id = mm.message_id
                 WHERE mm.channel_id = $1 AND mm.user_id = $2 AND mm.active AND NOT mg.deleted AND mg.seq > $3) AS mentions`,
      [ch.id, user.id, seq],
    );
    this.stream.publish([user.id], { type: 'channel.updated', channelId: ch.id });
    return { channelId: ch.id, unreadCount: Number(rows[0].unread), mentionCount: Number(rows[0].mentions) };
  }

  /** The "Fichiers" tab: the Drive files attached to the channel's messages, newest first. */
  async files(user: AuthUser, channelId: string, limit: number, cursor?: string) {
    const ch = await this.access.readable(user, channelId);
    const before = cursor ? Number(Buffer.from(cursor, 'base64url').toString()) : Number.MAX_SAFE_INTEGER;
    const { rows } = await this.db.query<{
      file_urn: string;
      id: string;
      author_id: string;
      created_at: Date;
      seq: string;
    }>(
      `SELECT unnest(attachments) AS file_urn, id, author_id, created_at, seq FROM messages
         WHERE channel_id = $1 AND NOT deleted AND cardinality(attachments) > 0 AND seq < $2
         ORDER BY seq DESC LIMIT $3`,
      [ch.id, before, limit + 1],
    );
    const page = rows.slice(0, limit);
    return {
      items: page.map((r) => ({
        fileUrn: r.file_urn,
        messageId: r.id,
        postedBy: r.author_id,
        postedAt: r.created_at.toISOString(),
      })),
      nextCursor: rows.length > limit ? Buffer.from(page[page.length - 1].seq).toString('base64url') : null,
    };
  }
}
