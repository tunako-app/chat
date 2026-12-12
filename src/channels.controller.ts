import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { type AuthUser, CurrentUser } from '@tunako/nest';
import type { Request, Response } from 'express';
import { Access } from './access';
import { type ChannelCreateInput, Channels } from './channels';
import { Guests } from './guests';
import { Bearer, bad, notFound } from './http';
import { Inbox } from './inbox';
import { Messages } from './messages';
import { type NotificationInput, Notifier } from './notifier';
import { Search } from './search';
import { type NotificationSettings, Status } from './status';
import { Stream } from './stream';
import { Threads } from './threads';

/** Number from a query string, clamped; the contract's defaults and maxima are passed in. */
const num = (v: string | undefined, def: number, min: number, max: number) => {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw bad('invalid-number');
  return n;
};
const flag = (v: string | undefined) => (v === undefined ? undefined : v === 'true');

@Controller()
export class ChannelsController {
  constructor(
    private readonly channels: Channels,
    private readonly messages: Messages,
    private readonly guests: Guests,
  ) {}

  @Get('channels')
  list(@CurrentUser() user: AuthUser, @Query('archived') archived?: string) {
    return this.channels.listMine(user, archived === 'true');
  }

  @Post('channels')
  create(@CurrentUser() user: AuthUser, @Bearer() token: string, @Body() body: ChannelCreateInput) {
    return this.channels.create(user, token, body);
  }

  @Get('channel-directory')
  directory(
    @CurrentUser() user: AuthUser,
    @Query('q') q?: string,
    @Query('visibility') visibility?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    if (visibility !== undefined && visibility !== 'public' && visibility !== 'private')
      throw bad('invalid-visibility');
    return this.channels.directory(user, q, visibility, num(limit, 50, 1, 100), cursor);
  }

  @Get('channels/:id')
  one(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.channels.get(user, id);
  }

  @Patch('channels/:id')
  patch(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: Record<string, never>) {
    return this.channels.patch(user, id, body);
  }

  @Delete('channels/:id')
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    await this.channels.remove(user, id);
  }

  @Post('channels/:id/join')
  @HttpCode(200)
  join(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.channels.join(user, id);
  }

  @Post('channels/:id/leave')
  @HttpCode(204)
  async leave(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    await this.channels.leave(user, id);
  }

  @Get('channels/:id/members')
  members(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.channels.members(user, id);
  }

  @Post('channels/:id/members')
  @HttpCode(200)
  addMembers(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { userIds?: string[]; teamIds?: string[] },
  ) {
    return this.channels.addMembers(user, id, body.userIds ?? [], body.teamIds ?? []);
  }

  @Patch('channels/:id/members/:userId')
  setRole(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('userId') userId: string,
    @Body() body: { role: 'owner' | 'member' },
  ) {
    if (body.role !== 'owner' && body.role !== 'member') throw bad('invalid-role');
    return this.channels.setRole(user, id, userId, body.role);
  }

  @Delete('channels/:id/members/:userId')
  @HttpCode(204)
  async removeMember(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('userId') userId: string,
  ): Promise<void> {
    await this.channels.removeMember(user, id, userId);
  }

  // ---- guests ----

  @Get('channels/:id/guests')
  listGuests(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.guests.list(user, id);
  }

  @Post('channels/:id/guests')
  inviteGuest(
    @CurrentUser() user: AuthUser,
    @Bearer() token: string,
    @Param('id') id: string,
    @Body() body: { email: string; name: string; days: number },
  ) {
    if (!body.email || !body.name) throw bad('email-and-name-required');
    return this.guests.invite(user, token, id, body);
  }

  @Delete('channels/:id/guests/:guestId')
  @HttpCode(204)
  async revokeGuest(
    @CurrentUser() user: AuthUser,
    @Bearer() token: string,
    @Param('id') id: string,
    @Param('guestId') guestId: string,
  ): Promise<void> {
    await this.guests.revoke(user, token, id, guestId);
  }

  // ---- messages of a channel ----

  @Get('channels/:id/messages')
  listMessages(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Query('before') before?: string,
    @Query('after') after?: string,
    @Query('around') around?: string,
    @Query('limit') limit?: string,
  ) {
    return this.messages.list(user, id, { before, after, around, limit: num(limit, 50, 1, 100) });
  }

  @Post('channels/:id/messages')
  post(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: {
      text?: string;
      threadOf?: string;
      attachments?: Array<{ fileUrn: string }>;
      clientId?: string;
    },
  ) {
    return this.messages.post(user, id, body);
  }

  @Put('channels/:id/read-marker')
  readMarker(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { messageId: string | null },
  ) {
    if (body.messageId === undefined) throw bad('messageId-required');
    return this.messages.setReadMarker(user, id, body.messageId);
  }

  @Get('channels/:id/pins')
  pins(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.messages.pins(user, id);
  }

  @Put('channels/:id/pins/:messageId')
  @HttpCode(204)
  async pin(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('messageId') messageId: string,
  ): Promise<void> {
    await this.messages.pin(user, id, messageId, true);
  }

  @Delete('channels/:id/pins/:messageId')
  @HttpCode(204)
  async unpin(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('messageId') messageId: string,
  ): Promise<void> {
    await this.messages.pin(user, id, messageId, false);
  }

  @Get('channels/:id/files')
  files(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.messages.files(user, id, num(limit, 50, 1, 100), cursor);
  }
}

@Controller()
export class MessagesController {
  constructor(
    private readonly messages: Messages,
    private readonly inbox: Inbox,
    private readonly search: Search,
    private readonly status: Status,
    private readonly access: Access,
  ) {}

  @Put('channels/:id/notification-level')
  @HttpCode(204)
  async level(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { level: 'all' | 'mentions' | 'none' },
  ) {
    await this.access.readable(user, id);
    if (!(await this.status.setChannelLevel(user, id, body.level))) throw notFound('not-on-the-roster');
  }

  @Get('messages/:id')
  one(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.messages.get(user, id);
  }

  @Patch('messages/:id')
  edit(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: { text: string }) {
    return this.messages.edit(user, id, body.text ?? '');
  }

  @Delete('messages/:id')
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    await this.messages.remove(user, id);
  }

  @Get('messages/:id/replies')
  replies(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Query('limit') limit?: string,
    @Query('after') after?: string,
  ) {
    return this.messages.replies(user, id, num(limit, 100, 1, 200), after);
  }

  @Put('messages/:id/reactions/:emoji')
  addReaction(@CurrentUser() user: AuthUser, @Param('id') id: string, @Param('emoji') emoji: string) {
    return this.messages.react(user, id, emoji, true);
  }

  @Delete('messages/:id/reactions/:emoji')
  removeReaction(@CurrentUser() user: AuthUser, @Param('id') id: string, @Param('emoji') emoji: string) {
    return this.messages.react(user, id, emoji, false);
  }

  @Get('my/threads')
  myThreads(
    @CurrentUser() user: AuthUser,
    @Query('unread') unread?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.inbox.threads(user, unread === 'true', num(limit, 30, 1, 100), cursor);
  }

  @Get('my/mentions')
  myMentions(
    @CurrentUser() user: AuthUser,
    @Query('handled') handled?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.inbox.mentions(user, flag(handled) ?? false, num(limit, 30, 1, 100), cursor);
  }

  @Put('my/mentions/:messageId/handled')
  @HttpCode(204)
  async handled(@CurrentUser() user: AuthUser, @Param('messageId') messageId: string): Promise<void> {
    await this.inbox.markHandled(user, messageId);
  }

  @Get('search/messages')
  searchMessages(
    @CurrentUser() user: AuthUser,
    @Query('q') q: string,
    @Query('authorId') authorId?: string,
    @Query('channelId') channelId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('hasFile') hasFile?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    if (!q) throw bad('q-required');
    return this.search.messagesFor(user, {
      q,
      authorId,
      channelId,
      from,
      to,
      hasFile: flag(hasFile),
      limit: num(limit, 20, 1, 100),
      cursor,
    });
  }
}

@Controller()
export class PeopleController {
  constructor(
    private readonly status: Status,
    private readonly stream: Stream,
    private readonly notifier: Notifier,
    private readonly inbox: Inbox,
    private readonly threads: Threads,
  ) {}

  @Get('stream')
  open(@CurrentUser() user: AuthUser, @Req() req: Request, @Res() res: Response): void {
    const last = req.headers['last-event-id'];
    this.stream.open(user.id, res, typeof last === 'string' && /^\d+$/.test(last) ? Number(last) : null);
    // Remembered for "vu pour la dernière fois"; at shutdown the pool may be gone already, which is fine.
    res.on('close', () => void this.status.seenNow(user.id).catch(() => undefined));
  }

  @Get('me/status')
  myStatus(@CurrentUser() user: AuthUser) {
    return this.status.mine(user);
  }

  @Put('me/status')
  setStatus(
    @CurrentUser() user: AuthUser,
    @Body() body: { presence?: 'online' | 'away' | 'dnd'; text?: string | null; clearAt?: string | null },
  ) {
    if (body.presence !== undefined && !['online', 'away', 'dnd'].includes(body.presence))
      throw bad('invalid-presence');
    return this.status.set(user, body);
  }

  @Get('presence')
  presence(@Query('userIds') userIds?: string) {
    const ids = (userIds ?? '').split(',').filter(Boolean);
    if (ids.length === 0 || ids.length > 100) throw bad('between-1-and-100-ids');
    return this.status.presence(ids);
  }

  @Get('me/notification-settings')
  settings(@CurrentUser() user: AuthUser) {
    return this.status.settings(user);
  }

  @Put('me/notification-settings')
  putSettings(@CurrentUser() user: AuthUser, @Body() body: NotificationSettings) {
    return this.status.putSettings(user, body);
  }

  @Post('notifications')
  async notification(
    @CurrentUser() user: AuthUser,
    @Bearer() token: string,
    @Body() body: NotificationInput,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.notifier.assertNotifier(user, token);
    if (!body.userId || !body.dedupeKey) throw bad('userId-and-dedupeKey-required');
    const out = await this.notifier.post(user, body);
    res.status(out.status);
    return out.message;
  }

  @Get('todo')
  todo(@CurrentUser() user: AuthUser, @Query('limit') limit?: string) {
    return this.inbox.todo(user, num(limit, 20, 1, 100));
  }

  @Get('threads')
  thread(@CurrentUser() user: AuthUser, @Query('about') about?: string, @Query('limit') limit?: string) {
    return this.threads.get(user, about, num(limit, 50, 1, 200));
  }

  @Post('threads')
  postThread(
    @CurrentUser() user: AuthUser,
    @Query('about') about?: string,
    @Body() body?: { text?: string },
  ) {
    return this.threads.post(user, about, body?.text);
  }
}
