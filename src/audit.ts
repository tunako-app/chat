import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import type { PoolClient } from 'pg';
import { newId } from './model';

/**
 * The Chat journal. For a conversation only the fact is written (who, which conversation, when), never a
 * content; for a channel message deletion the actor and the place, never the text (CHAT-006).
 */
@Injectable()
export class Audit {
  constructor(private readonly db: Db) {}

  async add(
    type: string,
    actorId: string,
    subject: string | null,
    detail: Record<string, unknown> = {},
    client?: PoolClient,
  ): Promise<void> {
    const sql = 'INSERT INTO audit (id, type, actor_id, subject, detail) VALUES ($1, $2, $3, $4, $5)';
    const params = [newId(), type, actorId, subject, JSON.stringify(detail)];
    if (client) await client.query(sql, params);
    else await this.db.query(sql, params);
  }
}
