import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Db, Outbox } from '@tunako/nest';
import { Calls } from './calls';
import { CHAT_CONFIG, type ChatConfig } from './config';
import { Guests } from './guests';
import { Stream } from './stream';
import { Urns } from './urns';

/**
 * Upkeep that has no request to hang on: guests past their end, call links past their 24 hours, a call nobody is in,
 * and the final purge of a deleted channel once its Drive folder has had its 90 days. Idempotent by construction (each
 * step selects what is due), so two API replicas running it at once do no harm. `sweep()` is what tests call.
 */
@Injectable()
export class Maintenance implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Maintenance');
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly db: Db,
    private readonly outbox: Outbox,
    private readonly calls: Calls,
    private readonly guests: Guests,
    private readonly stream: Stream,
    private readonly urns: Urns,
    @Inject(CHAT_CONFIG) private readonly cfg: ChatConfig,
  ) {}

  onModuleInit(): void {
    if (!this.cfg.background || this.cfg.maintenanceMs <= 0) return;
    this.timer = setInterval(() => void this.sweep(), this.cfg.maintenanceMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.stream.close();
  }

  async sweep(): Promise<void> {
    for (const step of [() => this.calls.sweep(), () => this.guests.sweep(), () => this.purge()]) {
      await step().catch((err) => this.log.error(`sweep step failed: ${(err as Error).message}`));
    }
  }

  /** A channel deleted more than `channelPurgeDays` ago disappears for good, and so do its messages in the hub. */
  async purge(): Promise<void> {
    const due = await this.db.query<{ id: string }>(
      `SELECT id FROM channels WHERE deleted_at IS NOT NULL AND purged_at IS NULL
         AND deleted_at < now() - ($1 || ' days')::interval`,
      [String(this.cfg.channelPurgeDays)],
    );
    for (const ch of due.rows) {
      await this.db.tx(async (c) => {
        const messages = await c.query<{ id: string }>(
          'SELECT id FROM messages WHERE channel_id = $1 AND NOT deleted',
          [ch.id],
        );
        for (const m of messages.rows) await this.outbox.addDeleted(c, this.urns.message(m.id));
        await this.outbox.addDeleted(c, this.urns.channel(ch.id));
        await c.query('DELETE FROM messages WHERE channel_id = $1', [ch.id]);
        await c.query('UPDATE channels SET purged_at = now() WHERE id = $1', [ch.id]);
      });
    }
  }
}
