import { Inject, Injectable, Logger } from '@nestjs/common';
import { type AuthUser, Db, Fga, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { Audit } from './audit';
import { bad, conflict, notFound } from './http';
import { Messages } from './messages';
import { type ChannelRow, newId } from './model';
import { orgTuple, ownerTuple, rosterTuple } from './rights';

/** The part of a Microsoft Graph chat message Chat reads. */
interface TeamsMessage {
  id: string;
  createdDateTime: string;
  from?: { user?: { displayName?: string; userPrincipalName?: string } };
  body?: { content?: string };
  attachments?: unknown[];
  replies?: TeamsMessage[];
}

interface TeamsExport {
  channels?: Array<{ id: string; displayName: string; description?: string; messages?: TeamsMessage[] }>;
  chats?: Array<{ id: string; members?: Array<{ userPrincipalName?: string }>; messages?: TeamsMessage[] }>;
}

export interface Report {
  channels: number;
  threads: number;
  messages: number;
  files: number;
  privateChats: number;
  privateParticipants: number;
  skippedParticipants: string[];
  errors: string[];
}

interface JobRow {
  id: string;
  source: 'teams';
  status: 'analysing' | 'analysed' | 'running' | 'done' | 'failed' | 'cancelled';
  created_at: Date;
  created_by: string;
  progress: number;
  report: Report | null;
}

const slug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 70) || 'canal';
/** `camille.roux@acme.example` becomes `camille.roux`: the ID user id is what the organization chose, usually that. */
const userOf = (upn?: string) => (upn ? upn.split('@')[0].toLowerCase() : undefined);
const plain = (html: string) =>
  html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');

/**
 * Import from Microsoft Teams (CHAT-062). The archive is one JSON file in the shape of Graph's chat export (channels with
 * their messages and replies, and chats). Channels, threads and messages are imported as plaintext with their original
 * author and date; running twice does not duplicate (every message keeps its source id as its dedupe key).
 *
 * NOT IMPLEMENTED: private chats. The contract has the server encrypt them for the participants' devices and keep nothing
 * in clear; that needs the server to act as an MLS client, which this first version does not do. They are counted and
 * listed in the report, never written anywhere.
 */
@Injectable()
export class Imports {
  private readonly log = new Logger('Imports');

  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    private readonly audit: Audit,
    private readonly messages: Messages,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  private dto(r: JobRow) {
    return {
      id: r.id,
      source: r.source,
      status: r.status,
      createdAt: r.created_at.toISOString(),
      createdBy: r.created_by,
      progress: r.progress,
      ...(r.report ? { report: r.report } : {}),
    };
  }

  async list() {
    const { rows } = await this.db.query<JobRow>(
      'SELECT id, source, status, created_at, created_by, progress, report FROM imports ORDER BY created_at DESC',
    );
    return rows.map((r) => this.dto(r));
  }

  async get(id: string) {
    const { rows } = await this.db.query<JobRow>(
      'SELECT id, source, status, created_at, created_by, progress, report FROM imports WHERE id = $1',
      [id],
    );
    if (!rows[0]) throw notFound('unknown-import');
    return this.dto(rows[0]);
  }

  /** Reads the archive and answers with a report and no side effect. */
  async analyse(user: AuthUser, source: string, file: Buffer) {
    if (source !== 'teams') throw bad('unsupported-source');
    let data: TeamsExport;
    try {
      data = JSON.parse(file.toString('utf8')) as TeamsExport;
    } catch {
      throw bad('not-a-teams-export');
    }
    if (!Array.isArray(data.channels) && !Array.isArray(data.chats)) throw bad('not-a-teams-export');
    const report = await this.report(data);
    const id = newId();
    await this.db.query(
      "INSERT INTO imports (id, source, status, created_by, report, archive) VALUES ($1, 'teams', 'analysed', $2, $3, $4)",
      [id, user.id, JSON.stringify(report), file],
    );
    await this.audit.add('import.analysed', user.id, null, {
      importId: id,
      messages: report.messages,
      privateChats: report.privateChats,
    });
    return this.get(id);
  }

  private async report(data: TeamsExport): Promise<Report> {
    const count = (list: TeamsMessage[] = []) => ({
      messages: list.reduce((n, m) => n + 1 + (m.replies?.length ?? 0), 0),
      threads: list.filter((m) => (m.replies?.length ?? 0) > 0).length,
      files: list.reduce(
        (n, m) =>
          n +
          (m.attachments?.length ?? 0) +
          (m.replies ?? []).reduce((k, r) => k + (r.attachments?.length ?? 0), 0),
        0,
      ),
    });
    const channels = data.channels ?? [];
    const chats = data.chats ?? [];
    const sums = channels.map((c) => count(c.messages));
    const people = [
      ...new Set(
        chats.flatMap((c) =>
          (c.members ?? []).map((m) => userOf(m.userPrincipalName)).filter((u): u is string => !!u),
        ),
      ),
    ];
    const enrolled = await this.db.query<{ user_id: string }>(
      'SELECT DISTINCT user_id FROM devices WHERE user_id = ANY($1) AND revoked_at IS NULL',
      [people],
    );
    const have = new Set(enrolled.rows.map((r) => r.user_id));
    return {
      channels: channels.length,
      threads: sums.reduce((n, s) => n + s.threads, 0),
      messages: sums.reduce((n, s) => n + s.messages, 0),
      files: sums.reduce((n, s) => n + s.files, 0),
      privateChats: chats.length,
      privateParticipants: people.length,
      skippedParticipants: people.filter((p) => !have.has(p)),
      errors:
        chats.length > 0
          ? [
              'Les conversations privées ne sont pas importées par cette version : elles exigent un chiffrement côté serveur pour les appareils des participants.',
            ]
          : [],
    };
  }

  async cancel(user: AuthUser, id: string): Promise<void> {
    const res = await this.db.query(
      "UPDATE imports SET status = 'cancelled', archive = NULL WHERE id = $1 AND status IN ('analysed', 'running')",
      [id],
    );
    if (res.rowCount === 0) throw notFound('unknown-or-finished');
    await this.audit.add('import.cancelled', user.id, null, { importId: id });
  }

  async run(user: AuthUser, id: string, confirm: boolean) {
    const job = await this.get(id);
    if (job.status !== 'analysed') throw conflict('not-analysed');
    // The contract asks the admin to acknowledge the one place a server handles private messages in clear.
    if ((job.report?.privateChats ?? 0) > 0 && !confirm) throw bad('confirm-clear-text-handling');
    await this.db.query("UPDATE imports SET status = 'running' WHERE id = $1", [id]);
    await this.audit.add('import.run', user.id, null, {
      importId: id,
      channels: job.report?.channels,
      messages: job.report?.messages,
    });
    void this.execute(user, id).catch(async (err) => {
      this.log.error(`import ${id} failed: ${(err as Error).message}`);
      await this.db.query("UPDATE imports SET status = 'failed' WHERE id = $1", [id]);
    });
    return { ...job, status: 'running' as const };
  }

  private async execute(user: AuthUser, id: string): Promise<void> {
    const { rows } = await this.db.query<{ archive: Buffer }>('SELECT archive FROM imports WHERE id = $1', [
      id,
    ]);
    const data = JSON.parse(rows[0].archive.toString('utf8')) as TeamsExport;
    const channels = data.channels ?? [];
    for (const [i, c] of channels.entries()) {
      const status = await this.db.query<{ status: string }>('SELECT status FROM imports WHERE id = $1', [
        id,
      ]);
      if (status.rows[0].status !== 'running') return; // stopped: what was imported stays
      const ch = await this.channelFor(user, c.displayName, c.description);
      for (const m of c.messages ?? []) await this.importMessage(ch, m, `teams:${c.id}:${m.id}`);
      await this.db.query('UPDATE imports SET progress = $2 WHERE id = $1', [
        id,
        (i + 1) / Math.max(1, channels.length),
      ]);
    }
    await this.db.query("UPDATE imports SET status = 'done', progress = 1, archive = NULL WHERE id = $1", [
      id,
    ]);
  }

  private async channelFor(user: AuthUser, name: string, description?: string): Promise<ChannelRow> {
    const base = slug(name);
    const found = await this.db.query<ChannelRow>(
      "SELECT * FROM channels WHERE lower(name) = $1 AND kind = 'public' AND deleted_at IS NULL",
      [base],
    );
    if (found.rows[0]) return found.rows[0]; // a second run (or a channel of the same name) reuses it
    const channelId = newId();
    await this.db.query(
      "INSERT INTO channels (id, name, description, kind, created_by) VALUES ($1, $2, $3, 'public', $4) ON CONFLICT DO NOTHING",
      [channelId, base, description ?? null, user.id],
    );
    const ch = (
      await this.db.query<ChannelRow>("SELECT * FROM channels WHERE lower(name) = $1 AND kind = 'public'", [
        base,
      ])
    ).rows[0];
    await this.db.query(
      "INSERT INTO channel_members (channel_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING",
      [ch.id, user.id],
    );
    await this.fga.write([
      ownerTuple(ch.id, user.id),
      rosterTuple(ch.id, user.id),
      orgTuple(ch.id, this.cfg.org),
    ]);
    return ch;
  }

  private readonly members = new Map<string, boolean>();

  private async isMember(userId: string): Promise<boolean> {
    if (!this.members.has(userId))
      this.members.set(
        userId,
        await this.fga.check(`user:${userId}`, 'member', `organization:${this.cfg.org}`),
      );
    return this.members.get(userId) as boolean;
  }

  private async importMessage(
    ch: ChannelRow,
    m: TeamsMessage,
    key: string,
    threadOf?: string,
  ): Promise<void> {
    const upn = m.from?.user?.userPrincipalName;
    const candidate = userOf(upn);
    const known = candidate && (await this.isMember(candidate)) ? candidate : undefined;
    const name = m.from?.user?.displayName ?? upn ?? 'Inconnu';
    const text = plain(m.body?.content ?? '');
    // An author who is not an account here is named in the text; the original date is kept.
    const row = await this.messages.postSystem(ch, {
      authorId: known ?? 'system',
      text: known ? text : `[${name}] ${text}`,
      threadOf,
      dedupeKey: key,
      createdAt: new Date(m.createdDateTime),
    });
    const root =
      row ??
      (
        await this.db.query<{ id: string }>(
          'SELECT id FROM messages WHERE channel_id = $1 AND dedupe_key = $2',
          [ch.id, key],
        )
      ).rows[0];
    if (!threadOf && root)
      for (const r of m.replies ?? []) await this.importMessage(ch, r, `${key}:${r.id}`, root.id);
  }
}
