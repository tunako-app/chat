import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Res } from '@nestjs/common';
import { type AuthUser, CurrentUser } from '@tunako/nest';
import type { Response } from 'express';
import { Conversations, type ItemInput } from './conversations';
import { E2ee } from './e2ee';
import { bad } from './http';

const int = (v: string | undefined, def: number, min: number, max: number) => {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw bad('invalid-number');
  return n;
};

@Controller()
export class E2eeController {
  constructor(private readonly e2ee: E2ee) {}

  @Get('e2ee/status')
  status(@CurrentUser() user: AuthUser) {
    return this.e2ee.status(user);
  }

  @Get('e2ee/devices')
  devices(@CurrentUser() user: AuthUser) {
    return this.e2ee.listMine(user);
  }

  @Post('e2ee/devices')
  enrol(
    @CurrentUser() user: AuthUser,
    @Body() b: {
      name: string;
      platform: 'web' | 'desktop' | 'ios' | 'android';
      signaturePublicKey: string;
      credential: string;
      ciphersuite: number;
    },
  ) {
    if (
      !b.name ||
      !['web', 'desktop', 'ios', 'android'].includes(b.platform) ||
      !b.signaturePublicKey ||
      !b.credential
    )
      throw bad('invalid-device');
    return this.e2ee.enrol(user, b);
  }

  @Delete('e2ee/devices/:id')
  @HttpCode(204)
  async revoke(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    await this.e2ee.revoke(user, id);
  }

  @Get('e2ee/devices/:id/key-packages')
  count(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.e2ee.countPackages(user, id);
  }

  @Post('e2ee/devices/:id/key-packages')
  @HttpCode(200)
  upload(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() b: { keyPackages: Array<{ keyPackage: string; lastResort?: boolean }> },
  ) {
    return this.e2ee.uploadPackages(user, id, b.keyPackages ?? []);
  }

  @Post('e2ee/key-packages/claim')
  @HttpCode(200)
  claim(@Body() b: { userIds: string[] }) {
    if (!Array.isArray(b.userIds) || b.userIds.length < 1 || b.userIds.length > 8)
      throw bad('between-1-and-8-users');
    return this.e2ee.claim(b.userIds);
  }

  @Get('e2ee/users/:userId/devices')
  userDevices(@Param('userId') userId: string) {
    return this.e2ee.publicDevices(userId);
  }

  @Get('e2ee/recovery')
  recovery(@CurrentUser() user: AuthUser) {
    return this.e2ee.recovery(user);
  }

  @Put('e2ee/recovery')
  setRecovery(@CurrentUser() user: AuthUser, @Body() b: { blob: string }) {
    if (typeof b.blob !== 'string') throw bad('blob-required');
    return this.e2ee.setRecovery(user, b.blob);
  }

  @Get('e2ee/welcomes')
  welcomes(@CurrentUser() user: AuthUser, @Query('deviceId') deviceId?: string) {
    if (!deviceId) throw bad('deviceId-required');
    return this.e2ee.welcomes(user, deviceId);
  }

  @Delete('e2ee/welcomes/:id')
  @HttpCode(204)
  async deleteWelcome(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    await this.e2ee.deleteWelcome(user, id);
  }
}

@Controller()
export class ConversationsController {
  constructor(private readonly conversations: Conversations) {}

  @Get('conversations')
  list(@CurrentUser() user: AuthUser) {
    return this.conversations.list(user);
  }

  @Post('conversations')
  async create(
    @CurrentUser() user: AuthUser,
    @Body() b: { participantIds: string[]; groupId: string; deviceId: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!Array.isArray(b.participantIds) || !b.groupId || !b.deviceId) throw bad('invalid-conversation');
    const out = await this.conversations.create(user, b);
    res.status(out.status);
    return out.conversation;
  }

  @Get('conversations/:id')
  one(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.conversations.get(user, id);
  }

  @Get('conversations/:id/items')
  items(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Query('afterSeq') afterSeq?: string,
    @Query('limit') limit?: string,
  ) {
    return this.conversations.items(
      user,
      id,
      int(afterSeq, 0, 0, Number.MAX_SAFE_INTEGER),
      int(limit, 100, 1, 500),
    );
  }

  @Post('conversations/:id/items')
  post(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() b: ItemInput) {
    if (
      !['application', 'commit', 'proposal'].includes(b.kind) ||
      !Number.isInteger(b.epoch) ||
      !b.deviceId ||
      typeof b.payload !== 'string'
    ) {
      throw bad('invalid-item');
    }
    return this.conversations.post(user, id, b);
  }

  @Delete('conversations/:id/items/:seq')
  @HttpCode(204)
  async deleteItem(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('seq') seq: string,
  ): Promise<void> {
    await this.conversations.deleteItem(user, id, int(seq, 0, 1, Number.MAX_SAFE_INTEGER));
  }

  @Put('conversations/:id/read')
  read(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() b: { seq: number }) {
    if (!Number.isInteger(b.seq) || b.seq < 0) throw bad('invalid-seq');
    return this.conversations.setRead(user, id, b.seq);
  }
}
