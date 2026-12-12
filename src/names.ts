import { Injectable } from '@nestjs/common';
import { type AuthUser, Db } from '@tunako/nest';

/**
 * Display names of the people Chat has met, learned from tokens and ID events. A call summary and a guest list
 * need a name and the token of the person asking is not the token of the person named.
 */
@Injectable()
export class Names {
  private readonly known = new Map<string, string>();

  constructor(private readonly db: Db) {}

  /** Remembers the name in a token; writes only when it is new or changed. */
  async seen(user: AuthUser): Promise<void> {
    if (this.known.get(user.id) === user.name) return;
    await this.set(user.id, user.name);
  }

  async set(userId: string, name: string): Promise<void> {
    await this.db.query(
      `INSERT INTO people (user_id, name) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET name = EXCLUDED.name, updated_at = now()`,
      [userId, name],
    );
    this.known.set(userId, name);
  }

  async of(userId: string): Promise<string> {
    const { rows } = await this.db.query<{ name: string }>('SELECT name FROM people WHERE user_id = $1', [
      userId,
    ]);
    return rows[0]?.name ?? userId;
  }

  /** Marks an account as disabled: its messages show "Ancien salarié" (CHAT-061). */
  async markFormer(userId: string, former: boolean): Promise<void> {
    await this.db.query(
      `INSERT INTO people (user_id, name, former) VALUES ($1, $1, $2)
       ON CONFLICT (user_id) DO UPDATE SET former = EXCLUDED.former, updated_at = now()`,
      [userId, former],
    );
  }
}
