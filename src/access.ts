import { Inject, Injectable } from '@nestjs/common';
import { type AuthUser, Db, Fga, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { forbidden } from './http';
import type { ChannelRow } from './model';

/**
 * Who may do what. Reading a channel is OpenFGA's `member` relation on the channel (a public channel is
 * readable by the whole organization through its `org` tuple), posting is `poster`. The two hidden kinds
 * follow other rules: a `system` channel is read by its owner only and nobody posts there but the apps, a
 * `thread` channel (the discussion about an object) follows the right to view that object.
 */
@Injectable()
export class Access {
  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  async isAdmin(user: AuthUser): Promise<boolean> {
    if (user.role === 'admin') return true;
    return this.fga.check(`user:${user.id}`, 'admin', `organization:${this.cfg.org}`);
  }

  async channel(id: string): Promise<ChannelRow | null> {
    const { rows } = await this.db.query<ChannelRow>(
      'SELECT * FROM channels WHERE id = $1 AND deleted_at IS NULL',
      [id],
    );
    return rows[0] ?? null;
  }

  /** May this person view an object of any app, by its URN (OpenFGA, like its card)? */
  canViewUrn(user: AuthUser, urn: string): Promise<boolean> {
    return this.fga.canView(user.id, urn);
  }

  async canRead(user: AuthUser, ch: ChannelRow): Promise<boolean> {
    if (ch.kind === 'system') return ch.owner_user_id === user.id;
    if (ch.kind === 'thread') return ch.about_urn ? this.fga.canView(user.id, ch.about_urn) : false;
    return this.fga.check(`user:${user.id}`, 'member', `channel:${ch.id}`);
  }

  async canPost(user: AuthUser, ch: ChannelRow): Promise<boolean> {
    if (ch.archived || ch.kind === 'system') return false;
    if (ch.kind === 'thread') return this.canRead(user, ch);
    return this.fga.check(`user:${user.id}`, 'poster', `channel:${ch.id}`);
  }

  async isOwner(user: AuthUser, ch: ChannelRow): Promise<boolean> {
    return this.fga.check(`user:${user.id}`, 'owner', `channel:${ch.id}`);
  }

  /** The channel, or 403: the same answer for a channel that does not exist and one the caller may not read. */
  async readable(user: AuthUser, id: string): Promise<ChannelRow> {
    const ch = await this.channel(id);
    if (!ch || !(await this.canRead(user, ch))) throw forbidden();
    return ch;
  }

  async postable(user: AuthUser, id: string): Promise<ChannelRow> {
    const ch = await this.channel(id);
    if (!ch || !(await this.canPost(user, ch))) throw forbidden();
    return ch;
  }

  /** The channel owner or an admin (rename, archive, delete, members of a private channel). */
  async manageable(user: AuthUser, id: string): Promise<ChannelRow> {
    const ch = await this.channel(id);
    if (!ch) throw forbidden();
    if ((await this.isOwner(user, ch)) || (await this.isAdmin(user))) return ch;
    throw forbidden();
  }
}
