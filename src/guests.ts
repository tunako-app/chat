import { Injectable } from '@nestjs/common';
import { type AuthUser, Db, Fga } from '@tunako/nest';
import { Access } from './access';
import { Audit } from './audit';
import { Channels } from './channels';
import { bad, conflict, forbidden } from './http';
import { newId } from './model';
import { Peers } from './peers';
import { guestTuple } from './rights';
import { SettingsStore } from './settings';
import { Urns } from './urns';

interface GuestRow {
  id: string;
  channel_id: string;
  email: string;
  name: string;
  status: 'pending' | 'active' | 'expired' | 'revoked';
  invited_by: string;
  user_id: string | null;
  employee_urn: string | null;
  expires_at: Date;
}

const DAY_MS = 86_400_000;
const day = (d: Date) => d.toISOString().slice(0, 10);

/**
 * External guests of a channel. Nobody creates a guest in ID: People holds the record (type `guest`, with a sponsor
 * and an end date) and ID makes the account from it. Chat asks People, keeps the invitation `pending`, and writes the
 * `guest` tuple only when ID announces the account. The account ends by itself; Chat removes the tuple.
 */
@Injectable()
export class Guests {
  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    private readonly access: Access,
    private readonly audit: Audit,
    private readonly channels: Channels,
    private readonly peers: Peers,
    private readonly settings: SettingsStore,
    private readonly urns: Urns,
  ) {}

  private dto(g: GuestRow) {
    return {
      id: g.id,
      channelId: g.channel_id,
      email: g.email,
      name: g.name,
      status: g.status,
      invitedBy: g.invited_by,
      userId: g.user_id,
      employeeUrn: g.employee_urn,
      expiresAt: g.expires_at.toISOString(),
    };
  }

  async list(user: AuthUser, channelId: string) {
    await this.access.manageable(user, channelId);
    const { rows } = await this.db.query<GuestRow>(
      'SELECT * FROM guests WHERE channel_id = $1 ORDER BY created_at DESC',
      [channelId],
    );
    return rows.map((g) => this.dto(g));
  }

  async listAll(status: string | undefined, limit: number, cursor?: string) {
    const offset = cursor ? Number(Buffer.from(cursor, 'base64url').toString()) : 0;
    const { rows } = await this.db.query<GuestRow>(
      'SELECT * FROM guests WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC OFFSET $2 LIMIT $3',
      [status ?? null, offset, limit + 1],
    );
    return {
      items: rows.slice(0, limit).map((g) => this.dto(g)),
      nextCursor: rows.length > limit ? Buffer.from(String(offset + limit)).toString('base64url') : null,
    };
  }

  async invite(
    user: AuthUser,
    token: string,
    channelId: string,
    b: { email: string; name: string; days: number },
  ) {
    const ch = await this.access.manageable(user, channelId);
    const s = await this.settings.get();
    if (
      (ch.kind !== 'public' && ch.kind !== 'private') ||
      ch.archived ||
      !s.guests.channelIds.includes(ch.id)
    ) {
      throw forbidden('guests-not-allowed-here');
    }
    if (!Number.isInteger(b.days) || b.days < 1 || b.days > s.guests.maxDurationDays)
      throw bad('days-above-maximum');
    if (s.guests.maxActive !== null) {
      const n = await this.db.query<{ n: string }>(
        "SELECT count(*) AS n FROM guests WHERE status IN ('pending', 'active')",
      );
      if (Number(n.rows[0].n) >= s.guests.maxActive) throw conflict('guest-limit-reached');
    }
    const expiresAt = new Date(Date.now() + b.days * DAY_MS);
    const employeeUrn = await this.askPeople(token, b, expiresAt);
    const id = newId();
    try {
      await this.db.tx(async (c) => {
        await c.query(
          `INSERT INTO guests (id, channel_id, email, name, invited_by, employee_urn, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [id, channelId, b.email, b.name, user.id, employeeUrn, expiresAt],
        );
        await this.audit.add(
          'guest.invited',
          user.id,
          this.urns.channel(channelId),
          { guestId: id, days: b.days },
          c,
        );
      });
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw conflict('already-invited');
      throw err;
    }
    const { rows } = await this.db.query<GuestRow>('SELECT * FROM guests WHERE id = $1', [id]);
    return this.dto(rows[0]);
  }

  /** The People record of type `guest` that the sponsor answers for. Without People the invitation cannot be made. */
  private async askPeople(
    token: string,
    b: { email: string; name: string },
    expiresAt: Date,
  ): Promise<string | null> {
    if (!this.peers.enabled('people')) throw forbidden('people-is-not-enabled');
    const me = await this.peers.call<{ id: string }>('people', token, 'GET', '/api/me/employee');
    if (!me.ok || !me.body) throw forbidden('no-employee-record-for-the-sponsor');
    const made = await this.peers.call<{ id: string; urn: string }>(
      'people',
      token,
      'POST',
      '/api/employees',
      {
        name: b.name,
        email: b.email,
        type: 'guest',
        jobTitle: 'Invité',
        startDate: day(new Date()),
        endDate: day(expiresAt),
        sponsorId: me.body.id,
      },
    );
    if (!made.ok || !made.body) throw forbidden('people-refused-the-guest');
    // The record is validated by the sponsor's own call; People then publishes the arrival and ID makes the account.
    await this.peers.call('people', token, 'POST', `/api/employees/${made.body.id}/validate`, {});
    return made.body.urn;
  }

  async revoke(user: AuthUser, token: string, channelId: string, guestId: string): Promise<void> {
    await this.access.manageable(user, channelId);
    const { rows } = await this.db.query<GuestRow>(
      "SELECT * FROM guests WHERE id = $1 AND channel_id = $2 AND status IN ('pending', 'active')",
      [guestId, channelId],
    );
    const g = rows[0];
    if (!g) throw forbidden();
    await this.close(g, 'revoked', user.id);
    // Ask People to end the record, which makes ID close the account. A failure leaves the account to expire on its own.
    if (g.employee_urn) {
      const employeeId = g.employee_urn.split(':').pop();
      await this.peers.call('people', token, 'POST', `/api/employees/${employeeId}/leave-now`, {});
    }
  }

  private async close(g: GuestRow, status: 'expired' | 'revoked', actor: string): Promise<void> {
    await this.db.tx(async (c) => {
      await c.query('UPDATE guests SET status = $2 WHERE id = $1', [g.id, status]);
      if (g.user_id)
        await c.query('DELETE FROM channel_members WHERE channel_id = $1 AND user_id = $2', [
          g.channel_id,
          g.user_id,
        ]);
      await this.audit.add(
        status === 'expired' ? 'guest.expired' : 'guest.revoked',
        actor,
        this.urns.channel(g.channel_id),
        { guestId: g.id },
        c,
      );
    });
    if (g.user_id) {
      await this.fga.delete([guestTuple(g.channel_id, g.user_id)]);
      await this.channels.notifyRoster(g.channel_id, { type: 'channel.updated', channelId: g.channel_id });
    }
  }

  // ---- what ID announces ----

  /** ID made the account of an invited guest: the invitation becomes active and the guest enters the channel. */
  async accountCreated(employeeUrn: string | null | undefined, userId: string): Promise<void> {
    if (!employeeUrn) return;
    const { rows } = await this.db.query<GuestRow>(
      "SELECT * FROM guests WHERE employee_urn = $1 AND status = 'pending'",
      [employeeUrn],
    );
    for (const g of rows) {
      await this.db.query("UPDATE guests SET user_id = $2, status = 'active' WHERE id = $1", [g.id, userId]);
      await this.channels.addTrusted(g.channel_id, userId, 'guest');
      await this.audit.add('guest.activated', userId, this.urns.channel(g.channel_id), { guestId: g.id });
      await this.channels.notifyRoster(g.channel_id, { type: 'channel.updated', channelId: g.channel_id });
    }
  }

  /** The account is disabled (expired or not): the guest leaves the channels, the invitation closes. */
  async accountDisabled(userId: string, reason: string): Promise<void> {
    const { rows } = await this.db.query<GuestRow>(
      "SELECT * FROM guests WHERE user_id = $1 AND status = 'active'",
      [userId],
    );
    for (const g of rows) await this.close(g, reason === 'expired' ? 'expired' : 'revoked', 'system');
  }

  /** Safety net for an `id.user.disabled` that never came: an invitation past its end is closed. */
  async sweep(): Promise<void> {
    const { rows } = await this.db.query<GuestRow>(
      "SELECT * FROM guests WHERE status IN ('pending', 'active') AND expires_at <= now()",
    );
    for (const g of rows) await this.close(g, 'expired', 'system');
  }

  /** The admins' "À faire": guests that expired in the last week. */
  async expiredRecently(): Promise<Array<{ id: string; name: string; channelId: string }>> {
    const { rows } = await this.db.query<GuestRow>(
      "SELECT * FROM guests WHERE status = 'expired' AND expires_at > now() - interval '7 days' ORDER BY expires_at DESC",
    );
    return rows.map((g) => ({ id: g.id, name: g.name, channelId: g.channel_id }));
  }
}
