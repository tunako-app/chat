import { Inject, Injectable } from '@nestjs/common';
import { type AuthUser, Db, Fga, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { decodeJwt } from 'jose';
import { Access } from './access';
import { Channels } from './channels';
import { bad, forbidden, notFound } from './http';
import { Messages } from './messages';
import type { ChannelRow, MessageRow } from './model';

export interface NotificationInput {
  userId: string;
  text?: string;
  cards?: string[];
  actions?: unknown[];
  dedupeKey: string;
}

/**
 * The "Tunako" channel of each person: where the other apps' notifications arrive. It is plaintext on purpose: the
 * server must be able to write a card and a button there, which it could not in an end to end encrypted
 * conversation. Nobody replies in it.
 */
@Injectable()
export class Notifier {
  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    private readonly channels: Channels,
    private readonly messages: Messages,
    private readonly access: Access,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  /** Only an ID service account holding the app role `chat:notifier` may post cards for the other apps. */
  assertNotifier(user: AuthUser, bearer: string): void {
    let roles: unknown;
    try {
      roles = decodeJwt(bearer).app_roles; // the guard already verified the signature
    } catch {
      roles = undefined;
    }
    if (user.kind !== 'service' || !Array.isArray(roles) || !roles.includes('chat:notifier'))
      throw forbidden('not-a-notifier');
  }

  /** `POST /api/notifications`: a card with buttons in somebody's "Tunako" channel. A retry with the same key posts once. */
  async post(caller: AuthUser, b: NotificationInput) {
    if (!b.text && (b.cards?.length ?? 0) === 0) throw bad('no-text-and-no-card');
    const member = await this.fga.check(`user:${b.userId}`, 'member', `organization:${this.cfg.org}`);
    const former = await this.db.query('SELECT 1 FROM people WHERE user_id = $1 AND former', [b.userId]);
    if (!member || former.rowCount === 1) throw notFound('unknown-recipient');
    const known = await this.db.query<{ message_id: string }>(
      'SELECT message_id FROM notification_keys WHERE caller = $1 AND dedupe_key = $2',
      [caller.id, b.dedupeKey],
    );
    if (known.rows[0]) {
      const first = await this.messages.one(known.rows[0].message_id);
      if (first) return { status: 200, message: (await this.messages.hydrate([first], b.userId))[0] };
    }
    const row = await this.deliver(b.userId, {
      text: b.text,
      cards: b.cards,
      actions: b.actions,
      dedupeKey: `${caller.id}:${b.dedupeKey}`,
    });
    await this.db.query(
      'INSERT INTO notification_keys (caller, dedupe_key, message_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [caller.id, b.dedupeKey, row.id],
    );
    return { status: 201, message: (await this.messages.hydrate([row], b.userId))[0] };
  }

  /** Writes a notification message into a person's system channel (also what Chat's own task events use). */
  async deliver(
    userId: string,
    m: { text?: string; cards?: string[]; actions?: unknown[]; dedupeKey: string; taskUrn?: string },
  ): Promise<MessageRow> {
    const channelId = await this.channels.ensureSystemChannel(userId);
    const ch = (await this.access.channel(channelId)) as ChannelRow;
    const row = await this.messages.postSystem(ch, {
      authorId: 'system',
      kind: 'notification',
      text: m.text ?? '',
      cards: m.cards,
      actions: m.actions,
      taskUrn: m.taskUrn,
      dedupeKey: m.dedupeKey,
    });
    if (row) await this.messages.afterCreate(ch, row);
    // A repeat (the same dedupe key) returns the message that is already there.
    return (
      row ??
      (
        await this.db.query<MessageRow>('SELECT * FROM messages WHERE channel_id = $1 AND dedupe_key = $2', [
          ch.id,
          m.dedupeKey,
        ])
      ).rows[0]
    );
  }
}
