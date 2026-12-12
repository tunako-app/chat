import { Injectable, type OnModuleInit } from '@nestjs/common';
import { type AuthUser, Db } from '@tunako/nest';
import { bad } from './http';
import { Stream } from './stream';

const IDLE_MS = 10 * 60_000;
const LEVELS = ['all', 'mentions', 'none'] as const;
type Level = (typeof LEVELS)[number];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface NotificationSettings {
  defaultLevel: Level;
  channels: Record<string, Level>;
  quietHours: { enabled: boolean; from?: string; to?: string; days?: string[]; timezone?: string };
}

/**
 * Presence, the free status text, and the notification choices. Having a stream open is what makes a person
 * `online`; ten minutes without any call makes them `away`; `dnd` is theirs to set and stays until changed.
 */
@Injectable()
export class Status implements OnModuleInit {
  private readonly activity = new Map<string, number>();

  constructor(
    private readonly db: Db,
    private readonly stream: Stream,
  ) {}

  onModuleInit(): void {
    this.stream.onPresence = (userId) => this.stream.publish(null, { type: 'presence', userId });
  }

  /** Any authenticated call counts as activity. */
  touch(userId: string): void {
    this.activity.set(userId, Date.now());
  }

  private async row(userId: string) {
    const { rows } = await this.db.query<{
      presence: 'online' | 'away' | 'dnd';
      text: string | null;
      clear_at: Date | null;
    }>('SELECT presence, text, clear_at FROM statuses WHERE user_id = $1', [userId]);
    const r = rows[0];
    const expired = r?.clear_at && r.clear_at.getTime() <= Date.now();
    return {
      presence: r?.presence ?? 'online',
      text: expired ? null : (r?.text ?? null),
      clearAt: expired ? null : (r?.clear_at ?? null),
    };
  }

  private effective(
    userId: string,
    stored: 'online' | 'away' | 'dnd',
  ): 'online' | 'away' | 'dnd' | 'offline' {
    if (!this.stream.online(userId)) return 'offline';
    if (stored !== 'online') return stored;
    return Date.now() - (this.activity.get(userId) ?? Date.now()) > IDLE_MS ? 'away' : 'online';
  }

  async mine(user: AuthUser) {
    const r = await this.row(user.id);
    return { presence: r.presence, text: r.text, clearAt: r.clearAt?.toISOString() ?? null };
  }

  async set(
    user: AuthUser,
    body: { presence?: 'online' | 'away' | 'dnd'; text?: string | null; clearAt?: string | null },
  ) {
    const now = await this.row(user.id);
    const text = body.text === undefined ? now.text : body.text;
    const clearAt = body.clearAt === undefined ? now.clearAt : body.clearAt ? new Date(body.clearAt) : null;
    if (text && text.length > 100) throw bad('status-too-long');
    await this.db.query(
      `INSERT INTO statuses (user_id, presence, text, clear_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id) DO UPDATE SET presence = EXCLUDED.presence, text = EXCLUDED.text, clear_at = EXCLUDED.clear_at`,
      [user.id, body.presence ?? now.presence, text || null, clearAt],
    );
    this.stream.publish(null, { type: 'presence', userId: user.id });
    return this.mine(user);
  }

  async presence(userIds: string[]) {
    const { rows } = await this.db.query<{
      user_id: string;
      presence: 'online' | 'away' | 'dnd';
      text: string | null;
      clear_at: Date | null;
      last_seen_at: Date | null;
    }>('SELECT user_id, presence, text, clear_at, last_seen_at FROM statuses WHERE user_id = ANY($1)', [
      userIds,
    ]);
    const by = new Map(rows.map((r) => [r.user_id, r]));
    return userIds.map((userId) => {
      const r = by.get(userId);
      const expired = r?.clear_at && r.clear_at.getTime() <= Date.now();
      return {
        userId,
        presence: this.effective(userId, r?.presence ?? 'online'),
        text: expired ? null : (r?.text ?? null),
        lastSeenAt: r?.last_seen_at?.toISOString() ?? null,
      };
    });
  }

  /** Remembered when somebody's last stream closes, for "vu pour la dernière fois". */
  async seenNow(userId: string): Promise<void> {
    await this.db.query(
      `INSERT INTO statuses (user_id, last_seen_at) VALUES ($1, now()) ON CONFLICT (user_id) DO UPDATE SET last_seen_at = now()`,
      [userId],
    );
  }

  // ---- notification settings ----

  async settings(user: AuthUser): Promise<NotificationSettings> {
    const saved = await this.db.query<{ settings: Omit<NotificationSettings, 'channels'> }>(
      'SELECT settings FROM notification_settings WHERE user_id = $1',
      [user.id],
    );
    const levels = await this.db.query<{ channel_id: string; notification_level: Level }>(
      'SELECT channel_id, notification_level FROM channel_members WHERE user_id = $1 AND notification_level IS NOT NULL',
      [user.id],
    );
    return {
      defaultLevel: saved.rows[0]?.settings.defaultLevel ?? 'all',
      channels: Object.fromEntries(levels.rows.map((r) => [r.channel_id, r.notification_level])),
      quietHours: saved.rows[0]?.settings.quietHours ?? { enabled: false },
    };
  }

  async putSettings(user: AuthUser, s: NotificationSettings): Promise<NotificationSettings> {
    if (!LEVELS.includes(s.defaultLevel)) throw bad('invalid-level');
    for (const level of Object.values(s.channels)) if (!LEVELS.includes(level)) throw bad('invalid-level');
    const q = s.quietHours;
    if (q.enabled && ((q.from && !HHMM.test(q.from)) || (q.to && !HHMM.test(q.to))))
      throw bad('invalid-time');
    if ((q.from && !HHMM.test(q.from)) || (q.to && !HHMM.test(q.to))) throw bad('invalid-time');
    const mine = await this.db.query<{ channel_id: string }>(
      'SELECT channel_id FROM channel_members WHERE user_id = $1',
      [user.id],
    );
    const known = new Set(mine.rows.map((r) => r.channel_id));
    for (const id of Object.keys(s.channels)) if (!known.has(id)) throw bad('unknown-channel');
    await this.db.tx(async (c) => {
      await c.query(
        `INSERT INTO notification_settings (user_id, settings) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET settings = EXCLUDED.settings`,
        [user.id, JSON.stringify({ defaultLevel: s.defaultLevel, quietHours: s.quietHours })],
      );
      await c.query('UPDATE channel_members SET notification_level = NULL WHERE user_id = $1', [user.id]);
      for (const [id, level] of Object.entries(s.channels)) {
        await c.query(
          'UPDATE channel_members SET notification_level = $3 WHERE channel_id = $1 AND user_id = $2',
          [id, user.id, level],
        );
      }
    });
    return this.settings(user);
  }

  async setChannelLevel(user: AuthUser, channelId: string, level: Level): Promise<boolean> {
    if (!LEVELS.includes(level)) throw bad('invalid-level');
    const res = await this.db.query(
      'UPDATE channel_members SET notification_level = $3 WHERE channel_id = $1 AND user_id = $2',
      [channelId, user.id, level],
    );
    return res.rowCount === 1;
  }
}
