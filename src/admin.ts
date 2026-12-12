import { Inject, Injectable } from '@nestjs/common';
import { type AuthUser, Db, Fga, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { Audit } from './audit';
import { Channels } from './channels';
import { capacityEstimate } from './config';
import { E2ee } from './e2ee';
import { bad } from './http';
import { type Settings, SettingsStore } from './settings';

export interface AdminSettingsBody {
  channelCreation: Settings['channelCreation'];
  guests: { maxDurationDays: number; channelIds: string[]; maxActive?: number | null };
  calls?: { maxParticipants?: number | null };
}

/** What the admin configures, and the journal. An admin gets no right to read a private channel or a conversation. */
@Injectable()
export class Admin {
  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    private readonly settings: SettingsStore,
    private readonly audit: Audit,
    private readonly channels: Channels,
    private readonly e2ee: E2ee,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  async getSettings() {
    const s = await this.settings.get();
    const cap = capacityEstimate();
    return {
      channelCreation: s.channelCreation,
      guests: s.guests,
      calls: {
        maxParticipants: s.calls.maxParticipants,
        capacityEstimate: cap.estimate,
        capacityBasis: cap.basis,
      },
      // What the admin can and cannot do about conversations: shown before encryption is turned on, never changes.
      e2ee: {
        adminCanRead: false,
        adminCanExport: false,
        adminCanRecoverKeys: false,
        legalHoldFreezesCiphertext: true,
      },
    };
  }

  async putSettings(user: AuthUser, b: AdminSettingsBody) {
    if (!['everyone', 'leads', 'admins'].includes(b.channelCreation)) throw bad('invalid-channel-creation');
    const days = b.guests?.maxDurationDays;
    if (!Number.isInteger(days) || days < 1 || days > 365) throw bad('invalid-duration');
    const maxParticipants = b.calls?.maxParticipants ?? null;
    if (
      maxParticipants !== null &&
      (!Number.isInteger(maxParticipants) ||
        maxParticipants < 2 ||
        maxParticipants > capacityEstimate().estimate)
    ) {
      throw bad('cap-above-capacity');
    }
    const maxActive = b.guests.maxActive ?? null;
    if (maxActive !== null && (!Number.isInteger(maxActive) || maxActive < 0))
      throw bad('invalid-guest-limit');
    const ids = b.guests.channelIds ?? [];
    if (ids.length > 0) {
      const found = await this.db.query<{ id: string }>(
        "SELECT id FROM channels WHERE id = ANY($1) AND kind IN ('public', 'private') AND deleted_at IS NULL",
        [ids],
      );
      if (found.rowCount !== new Set(ids).size) throw bad('unknown-channel');
    }
    const next: Settings = {
      channelCreation: b.channelCreation,
      guests: { maxDurationDays: days, channelIds: ids, maxActive },
      calls: { maxParticipants },
    };
    // A lower guest duration does not shorten the accounts that exist: nothing else to do here.
    await this.settings.put(next);
    await this.audit.add('settings.changed', user.id, null, {
      channelCreation: next.channelCreation,
      guestMaxDays: days,
    });
    return this.getSettings();
  }

  // ---- default channels ----

  async defaults() {
    const { rows } = await this.db.query<{ team_id: string; channel_ids: string[] }>(
      'SELECT * FROM default_channels ORDER BY team_id',
    );
    return rows.map((r) => ({ teamId: r.team_id, channelIds: r.channel_ids }));
  }

  async putDefaults(
    user: AuthUser,
    b: { teamId: string; channelIds: string[]; applyToCurrentMembers?: boolean },
  ) {
    const ids = [...new Set(b.channelIds ?? [])];
    if (!b.teamId) throw bad('team-required');
    if (ids.length > 0) {
      const found = await this.db.query<{ id: string }>(
        "SELECT id FROM channels WHERE id = ANY($1) AND kind = 'public' AND deleted_at IS NULL AND NOT archived",
        [ids],
      );
      if (found.rowCount !== ids.length) throw bad('unknown-or-private-channel');
    }
    await this.db.query(
      `INSERT INTO default_channels (team_id, channel_ids) VALUES ($1, $2)
       ON CONFLICT (team_id) DO UPDATE SET channel_ids = EXCLUDED.channel_ids`,
      [b.teamId, ids],
    );
    if (b.applyToCurrentMembers) {
      const client = await this.fga.ready();
      const res = await client.listUsers({
        object: { type: 'team', id: b.teamId },
        relation: 'member',
        user_filters: [{ type: 'user' }],
      });
      for (const u of res.users ?? []) {
        if (u.object) for (const id of ids) await this.channels.addTrusted(id, u.object.id);
      }
    }
    await this.audit.add('defaults.changed', user.id, null, { teamId: b.teamId, channelIds: ids });
    return { teamId: b.teamId, channelIds: ids };
  }

  // ---- journal ----

  async auditList(q: {
    type?: string;
    actorId?: string;
    from?: string;
    to?: string;
    limit: number;
    cursor?: string;
  }) {
    const offset = q.cursor ? Number(Buffer.from(q.cursor, 'base64url').toString()) : 0;
    const { rows } = await this.db.query<{
      id: string;
      at: Date;
      type: string;
      actor_id: string;
      subject: string | null;
      detail: Record<string, unknown> | null;
    }>(
      `SELECT * FROM audit WHERE ($1::text IS NULL OR type = $1) AND ($2::text IS NULL OR actor_id = $2)
         AND ($3::timestamptz IS NULL OR at >= $3) AND ($4::timestamptz IS NULL OR at <= $4)
       ORDER BY at DESC, id OFFSET $5 LIMIT $6`,
      [q.type ?? null, q.actorId ?? null, q.from ?? null, q.to ?? null, offset, q.limit + 1],
    );
    return {
      items: rows.slice(0, q.limit).map((r) => ({
        id: r.id,
        at: r.at.toISOString(),
        type: r.type,
        actorId: r.actor_id,
        subject: r.subject,
        detail: r.detail ?? {},
      })),
      nextCursor: rows.length > q.limit ? Buffer.from(String(offset + q.limit)).toString('base64url') : null,
    };
  }

  // ---- encryption enrolment ----

  async enrolment() {
    const client = await this.fga.ready();
    const res = await client.listUsers({
      object: { type: 'organization', id: this.cfg.org },
      relation: 'member',
      user_filters: [{ type: 'user' }],
    });
    const members = (res.users ?? []).flatMap((u) => (u.object ? [u.object.id] : []));
    return this.e2ee.enrolment(members);
  }
}
