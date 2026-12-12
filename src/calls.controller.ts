import { Body, Controller, Delete, Get, HttpCode, Param, Post, Req, Res } from '@nestjs/common';
import { type AuthUser, CurrentUser, Public } from '@tunako/nest';
import type { Request, Response } from 'express';
import { Calls } from './calls';
import { bad, tooMany } from './http';
import { Engine } from './livekit';

/** At most 30 calls a minute per address on the endpoints that need no sign-in, so a link token cannot be probed. */
class RateLimit {
  private readonly hits = new Map<string, number[]>();

  hit(key: string, perMinute = 30): void {
    const now = Date.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < 60_000);
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) this.hits.clear();
    if (recent.length > perMinute) throw tooMany();
  }
}

const body = (req: Request): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

@Controller()
export class CallsController {
  private readonly limit = new RateLimit();

  constructor(
    private readonly calls: Calls,
    private readonly engine: Engine,
  ) {}

  @Post('calls')
  async start(
    @CurrentUser() user: AuthUser,
    @Body() b: { channelId?: string; conversationId?: string; eventUrn?: string; title?: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    const out = await this.calls.start(user, b);
    res.status(out.status);
    return out.call;
  }

  @Get('calls/:id')
  one(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.calls.get(user, id);
  }

  @Post('calls/:id/join')
  @HttpCode(200)
  join(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.calls.join(user, id);
  }

  @Post('calls/:id/end')
  @HttpCode(200)
  end(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.calls.end(user, id);
  }

  @Post('calls/:id/guest-link')
  guestLink(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.calls.guestLink(user, id);
  }

  @Delete('calls/:id/guest-link')
  @HttpCode(204)
  async revoke(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    await this.calls.revokeGuestLink(user, id);
  }

  // ---- no sign-in ----

  @Public()
  @Get('public/calls/:token')
  publicCall(@Param('token') token: string, @Req() req: Request) {
    this.limit.hit(req.ip ?? 'unknown');
    return this.calls.publicCall(token);
  }

  @Public()
  @Post('public/calls/:token/join')
  @HttpCode(200)
  joinAsGuest(@Param('token') token: string, @Body() b: { name?: string }, @Req() req: Request) {
    this.limit.hit(req.ip ?? 'unknown');
    if (!b.name || b.name.trim() === '' || b.name.length > 80) throw bad('name-required');
    return this.calls.joinAsGuest(token, b.name);
  }

  /** LiveKit's webhook: signed with the shared secret, the signature covers the body, so the raw body is read here. */
  @Public()
  @Post('livekit/webhook')
  @HttpCode(200)
  async webhook(@Req() req: Request): Promise<Record<string, never>> {
    let event: Awaited<ReturnType<Engine['webhook']>>;
    try {
      event = await this.engine.webhook(await body(req), req.headers.authorization);
    } catch {
      throw new (await import('@nestjs/common')).UnauthorizedException({ error: 'bad-signature' });
    }
    await this.calls.onEngineEvent(event);
    return {};
  }
}
