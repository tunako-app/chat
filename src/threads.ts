import { Injectable } from '@nestjs/common';
import { type AuthUser, Db, parseUrn } from '@tunako/nest';
import { Access } from './access';
import { bad, forbidden } from './http';
import { Messages } from './messages';
import { type ChannelRow, MESSAGE_MAX, type MessageRow, newId } from './model';
import { Urns } from './urns';

/**
 * The discussion about an object of any app (`threads.yaml`): one hidden `thread` channel per URN, made by the
 * first message. Whoever may view the object (the owning app's OpenFGA check, the same as its card) reads and
 * writes. The messages are ordinary Chat messages, so a task comment is a message the hub can search and link.
 */
@Injectable()
export class Threads {
  constructor(
    private readonly db: Db,
    private readonly access: Access,
    private readonly messages: Messages,
    private readonly urns: Urns,
  ) {}

  private async check(user: AuthUser, about: string | undefined): Promise<string> {
    if (!about || !parseUrn(about)) throw bad('about-malformed');
    // Same answer whether or not the object exists: only the right to view counts.
    if (!(await this.access.canViewUrn(user, about))) throw forbidden();
    return about;
  }

  private async find(about: string): Promise<ChannelRow | null> {
    const { rows } = await this.db.query<ChannelRow>(
      "SELECT * FROM channels WHERE kind = 'thread' AND about_urn = $1",
      [about],
    );
    return rows[0] ?? null;
  }

  private shape(m: Awaited<ReturnType<Messages['hydrate']>>[number]) {
    return { urn: m.urn, authorId: m.authorId, text: m.text, createdAt: m.createdAt };
  }

  async get(user: AuthUser, aboutParam: string | undefined, limit: number) {
    const about = await this.check(user, aboutParam);
    const ch = await this.find(about);
    if (!ch) return { about, threadUrn: null, messages: [] };
    const { rows } = await this.db.query<MessageRow>(
      `SELECT * FROM (SELECT * FROM messages WHERE channel_id = $1 AND NOT deleted ORDER BY seq DESC LIMIT $2) t ORDER BY seq`,
      [ch.id, limit],
    );
    return {
      about,
      threadUrn: this.urns.thread(ch.id),
      messages: (await this.messages.hydrate(rows, user.id)).map((m) => this.shape(m)),
    };
  }

  async post(user: AuthUser, aboutParam: string | undefined, text: string | undefined) {
    const about = await this.check(user, aboutParam);
    if (!text || text.trim() === '' || text.length > MESSAGE_MAX) throw bad('invalid-message');
    let ch = await this.find(about);
    if (!ch) {
      const id = newId();
      await this.db.query(
        `INSERT INTO channels (id, name, kind, created_by, about_urn) VALUES ($1, $2, 'thread', $3, $4)
         ON CONFLICT (about_urn) WHERE kind = 'thread' DO NOTHING`,
        [id, `thread-${id}`, user.id, about],
      );
      ch = (await this.find(about)) as ChannelRow;
    }
    const posted = await this.messages.postIn(user, ch, { text });
    return this.shape(posted);
  }
}
