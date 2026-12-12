import { Injectable } from '@nestjs/common';
import { type AuthUser, Db, Fga } from '@tunako/nest';
import { Messages } from './messages';
import { type MessageRow } from './model';

export interface SearchQuery {
  q: string;
  authorId?: string;
  channelId?: string;
  from?: string;
  to?: string;
  hasFile?: boolean;
  limit: number;
  cursor?: string;
}

const MARK_OPEN = '\u0001';
const MARK_CLOSE = '\u0002';
const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Search in the messages of channels (never in conversations: they are encrypted, the device searches them).
 * Candidates come from Postgres full text, narrowed in SQL to public channels and the ones the caller is on, then
 * every channel of the answer is checked against OpenFGA before a hit leaves (O-083).
 */
@Injectable()
export class Search {
  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    private readonly messages: Messages,
  ) {}

  /** `devis ver` becomes `devis:* & ver:*`: every word is a prefix, so a half typed word still finds. */
  private tsquery(q: string): string | null {
    const words = q.match(/[\p{L}\p{N}_]+/gu) ?? [];
    return words.length ? words.map((w) => `${w}:*`).join(' & ') : null;
  }

  async messagesFor(user: AuthUser, s: SearchQuery) {
    const query = this.tsquery(s.q);
    if (!query) return { items: [], nextCursor: null };
    const offset = s.cursor ? Number(Buffer.from(s.cursor, 'base64url').toString()) : 0;
    const { rows } = await this.db.query<MessageRow & { channel_name: string; headline: string }>(
      `SELECT g.*, c.name AS channel_name,
         ts_headline('simple', g.text, to_tsquery('simple', $2),
           'StartSel=${MARK_OPEN}, StopSel=${MARK_CLOSE}, MaxFragments=0, HighlightAll=true') AS headline
       FROM messages g JOIN channels c ON c.id = g.channel_id
       WHERE to_tsvector('simple', g.text) @@ to_tsquery('simple', $2)
         AND NOT g.deleted AND c.deleted_at IS NULL AND c.kind IN ('public', 'private')
         AND (c.kind = 'public' OR EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id AND m.user_id = $1))
         AND ($3::text IS NULL OR g.author_id = $3) AND ($4::text IS NULL OR g.channel_id = $4)
         AND ($5::timestamptz IS NULL OR g.created_at >= $5) AND ($6::timestamptz IS NULL OR g.created_at <= $6)
         AND ($7::boolean IS NULL OR (cardinality(g.attachments) > 0) = $7)
       ORDER BY ts_rank(to_tsvector('simple', g.text), to_tsquery('simple', $2)) DESC, g.seq DESC
       OFFSET $8 LIMIT $9`,
      [
        user.id,
        query,
        s.authorId ?? null,
        s.channelId ?? null,
        s.from ?? null,
        s.to ?? null,
        s.hasFile ?? null,
        offset,
        s.limit + 1,
      ],
    );
    const page = rows.slice(0, s.limit);
    const channels = [...new Set(page.map((r) => r.channel_id))];
    const ok = await this.fga.batchCheck(
      channels.map((id) => ({ user: `user:${user.id}`, relation: 'member', object: `channel:${id}` })),
    );
    const allowed = new Set(channels.filter((_, i) => ok[i]));
    const visible = page.filter((r) => allowed.has(r.channel_id));
    const hydrated = await this.messages.hydrate(visible, user.id);
    return {
      items: visible.map((r, i) => ({
        message: hydrated[i],
        channelId: r.channel_id,
        channelName: r.channel_name,
        highlight: escapeHtml(r.headline).replaceAll(MARK_OPEN, '<mark>').replaceAll(MARK_CLOSE, '</mark>'),
      })),
      nextCursor: rows.length > s.limit ? Buffer.from(String(offset + s.limit)).toString('base64url') : null,
    };
  }
}
