import { Inject, Injectable } from '@nestjs/common';
import {
  type AuthUser,
  type Card,
  type CardProvider,
  Db,
  Fga,
  ForbiddenRefError,
  MissingRefError,
  parseUrn,
  TUNAKO_CONFIG,
  type TunakoConfig,
} from '@tunako/nest';

/**
 * Cards for `chat:channel`, `chat:message`, `chat:conversation` and `chat:call`. Built by the kit module, so it only
 * injects kit providers. OpenFGA answers FIRST: a person who may not see the object gets a restricted answer with
 * no title whether or not it exists. A conversation card shows only how many people take part; an encrypted message
 * has no card at all.
 */
@Injectable()
export class ChatCards implements CardProvider {
  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  async describe(urn: string, user: AuthUser): Promise<Card> {
    const p = parseUrn(urn);
    if (!p) throw new MissingRefError();
    const url = `${this.cfg.appUrls.chat}/r/${urn}`;
    const u = `user:${user.id}`;
    switch (p.type) {
      case 'channel':
        return this.channel(urn, url, p.id, await this.fga.check(u, 'member', `channel:${p.id}`));
      case 'message':
        return this.message(urn, url, p.id, user);
      case 'conversation':
        return this.conversation(
          urn,
          url,
          p.id,
          await this.fga.check(u, 'viewer', `conversation:${p.id}`),
          user,
        );
      case 'call':
        return this.call(urn, url, p.id, await this.fga.check(u, 'viewer', `call:${p.id}`));
      default:
        throw new MissingRefError();
    }
  }

  private async channel(urn: string, url: string, id: string, allowed: boolean): Promise<Card> {
    if (!allowed) throw new ForbiddenRefError();
    const { rows } = await this.db.query<{
      name: string;
      kind: string;
      description: string | null;
      archived: boolean;
      deleted_at: Date | null;
      members: string;
    }>(
      `SELECT c.name, c.kind, c.description, c.archived, c.deleted_at,
         (SELECT count(*) FROM channel_members m WHERE m.channel_id = c.id) AS members FROM channels c WHERE c.id = $1`,
      [id],
    );
    const c = rows[0];
    if (!c || c.kind === 'thread') throw new MissingRefError();
    return {
      urn,
      app: 'chat',
      type: 'channel',
      title: c.kind === 'system' ? c.name : `#${c.name}`,
      subtitle: `${c.kind === 'private' ? 'Canal privé' : 'Canal'} · ${Number(c.members)} membre${Number(c.members) > 1 ? 's' : ''}`,
      state: c.deleted_at ? 'deleted' : c.archived ? 'archived' : 'open',
      url,
      ...(c.description ? { preview: c.description } : {}),
    };
  }

  private async message(urn: string, url: string, id: string, user: AuthUser): Promise<Card> {
    const { rows } = await this.db.query<{
      text: string;
      deleted: boolean;
      author_id: string;
      channel_id: string;
      name: string;
      kind: string;
      about_urn: string | null;
    }>(
      `SELECT m.text, m.deleted, m.author_id, m.channel_id, c.name, c.kind, c.about_urn
         FROM messages m JOIN channels c ON c.id = m.channel_id WHERE m.id = $1`,
      [id],
    );
    const m = rows[0];
    // The message's own tuple (written after commit) first; the rights of the channel or of the object a discussion is about otherwise.
    const allowed =
      (await this.fga.check(`user:${user.id}`, 'viewer', `message:${id}`)) ||
      (m?.kind === 'thread' && m.about_urn ? await this.fga.canView(user.id, m.about_urn) : false) ||
      (m && m.kind !== 'thread'
        ? await this.fga.check(`user:${user.id}`, 'member', `channel:${m.channel_id}`)
        : false);
    if (!allowed) throw new ForbiddenRefError();
    if (!m) throw new MissingRefError();
    return {
      urn,
      app: 'chat',
      type: 'message',
      title: m.deleted ? 'Message supprimé' : `Message de ${m.author_id}`,
      subtitle: m.kind === 'thread' ? 'Discussion' : `#${m.name}`,
      state: m.deleted ? 'deleted' : 'available',
      url,
      ...(m.deleted ? {} : { preview: m.text }),
    };
  }

  private async conversation(
    urn: string,
    url: string,
    id: string,
    allowed: boolean,
    user: AuthUser,
  ): Promise<Card> {
    if (!allowed) throw new ForbiddenRefError();
    const { rows } = await this.db.query<{ kind: string; n: string; pending: boolean; created_by: string }>(
      `SELECT c.kind, c.pending, c.created_by, (SELECT count(*) FROM conversation_participants p WHERE p.conversation_id = c.id) AS n
         FROM conversations c WHERE c.id = $1`,
      [id],
    );
    const c = rows[0];
    if (!c || (c.pending && c.created_by !== user.id)) throw new MissingRefError();
    // Only who takes part. Not a word of what was said: the server does not have it.
    return {
      urn,
      app: 'chat',
      type: 'conversation',
      title: c.kind === 'dm' ? 'Message direct chiffré' : 'Groupe chiffré',
      subtitle: `${Number(c.n)} personnes`,
      state: 'open',
      url,
    };
  }

  private async call(urn: string, url: string, id: string, allowed: boolean): Promise<Card> {
    if (!allowed) throw new ForbiddenRefError();
    const { rows } = await this.db.query<{ title: string; ended_at: Date | null }>(
      'SELECT title, ended_at FROM calls WHERE id = $1',
      [id],
    );
    if (!rows[0]) throw new MissingRefError();
    return {
      urn,
      app: 'chat',
      type: 'call',
      title: rows[0].title,
      subtitle: 'Appel',
      state: rows[0].ended_at ? 'ended' : 'running',
      url,
    };
  }
}
