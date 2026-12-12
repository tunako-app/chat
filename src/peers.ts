import { Inject, Injectable, Logger } from '@nestjs/common';
import { Apps, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';

export interface PeerAnswer<T> {
  ok: boolean;
  status: number;
  body: T | null;
}

/**
 * Calls to the other apps, made with the caller's own token so that the other app's rules apply, never Chat's.
 * An app that is not enabled is never called and answers as "not there"; a failure is reported to the caller as
 * an answer, never thrown, because a Chat feature that needs another app degrades instead of breaking
 * (the file deposit is off without Drive, a card is a plain link without its app).
 */
@Injectable()
export class Peers {
  private readonly log = new Logger('Peers');

  constructor(
    private readonly apps: Apps,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  enabled(app: 'drive' | 'people' | 'tasks' | 'mail'): boolean {
    return this.apps.isEnabled(app);
  }

  async call<T>(
    app: 'drive' | 'people' | 'tasks' | 'mail',
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<PeerAnswer<T>> {
    if (!this.enabled(app)) return { ok: false, status: 0, body: null };
    try {
      const res = await fetch(`${this.cfg.appUrls[app].replace(/\/$/, '')}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text();
      return { ok: res.ok, status: res.status, body: text ? (JSON.parse(text) as T) : null };
    } catch (err) {
      this.log.warn(`${app} ${method} ${path} failed: ${(err as Error).message}`);
      return { ok: false, status: 0, body: null };
    }
  }
}
