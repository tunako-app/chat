import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';

export type ChannelCreation = 'everyone' | 'leads' | 'admins';

export interface Settings {
  channelCreation: ChannelCreation;
  guests: { maxDurationDays: number; channelIds: string[]; maxActive: number | null };
  calls: { maxParticipants: number | null };
}

interface Row {
  channel_creation: ChannelCreation;
  guest_max_days: number;
  guest_channel_ids: string[];
  guest_max_active: number | null;
  call_max_participants: number | null;
}

/** The admin settings: one row. Read on every call that depends on them, it is a primary key lookup. */
@Injectable()
export class SettingsStore {
  constructor(private readonly db: Db) {}

  async get(): Promise<Settings> {
    const { rows } = await this.db.query<Row>('SELECT * FROM settings WHERE id = 1');
    const r = rows[0];
    return {
      channelCreation: r.channel_creation,
      guests: {
        maxDurationDays: r.guest_max_days,
        channelIds: r.guest_channel_ids,
        maxActive: r.guest_max_active,
      },
      calls: { maxParticipants: r.call_max_participants },
    };
  }

  async put(s: Settings): Promise<void> {
    await this.db.query(
      `UPDATE settings SET channel_creation = $1, guest_max_days = $2, guest_channel_ids = $3,
         guest_max_active = $4, call_max_participants = $5 WHERE id = 1`,
      [
        s.channelCreation,
        s.guests.maxDurationDays,
        s.guests.channelIds,
        s.guests.maxActive,
        s.calls.maxParticipants,
      ],
    );
  }
}
