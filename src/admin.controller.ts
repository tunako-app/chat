import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { type AuthUser, CurrentUser } from '@tunako/nest';
import Busboy from 'busboy';
import type { Request } from 'express';
import { Admin, type AdminSettingsBody } from './admin';
import { AdminGuard } from './admin.guard';
import { Channels } from './channels';
import { Guests } from './guests';
import { bad } from './http';
import { Imports } from './imports';

const int = (v: string | undefined, def: number, max: number) => {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > max) throw bad('invalid-number');
  return n;
};

@Controller('admin')
@UseGuards(AdminGuard)
export class AdminController {
  constructor(
    private readonly admin: Admin,
    private readonly channels: Channels,
    private readonly guests: Guests,
    private readonly imports: Imports,
  ) {}

  @Get('settings')
  settings() {
    return this.admin.getSettings();
  }

  @Put('settings')
  putSettings(@CurrentUser() user: AuthUser, @Body() b: AdminSettingsBody) {
    return this.admin.putSettings(user, b);
  }

  @Get('default-channels')
  defaults() {
    return this.admin.defaults();
  }

  @Put('default-channels')
  putDefaults(
    @CurrentUser() user: AuthUser,
    @Body() b: { teamId: string; channelIds: string[]; applyToCurrentMembers?: boolean },
  ) {
    return this.admin.putDefaults(user, b);
  }

  @Get('channels')
  list(
    @CurrentUser() user: AuthUser,
    @Query('q') q?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.channels.adminList(user, q, int(limit, 50, 200), cursor);
  }

  @Get('guests')
  guestList(
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    if (status !== undefined && !['pending', 'active', 'expired', 'revoked'].includes(status))
      throw bad('invalid-status');
    return this.guests.listAll(status, int(limit, 50, 200), cursor);
  }

  @Get('audit')
  audit(
    @Query('type') type?: string,
    @Query('actorId') actorId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.admin.auditList({ type, actorId, from, to, limit: int(limit, 50, 200), cursor });
  }

  @Get('e2ee/enrolment')
  enrolment() {
    return this.admin.enrolment();
  }

  // ---- Microsoft Teams import ----

  @Get('imports')
  importList() {
    return this.imports.list();
  }

  /** `multipart/form-data` with `source` then `file`; the archive is held in memory up to 50 MB (413 beyond). */
  @Post('imports')
  async importCreate(@CurrentUser() user: AuthUser, @Req() req: Request) {
    const { source, file } = await readUpload(req);
    return this.imports.analyse(user, source, file);
  }

  @Get('imports/:id')
  importOne(@Param('id') id: string) {
    return this.imports.get(id);
  }

  @Delete('imports/:id')
  @HttpCode(204)
  async importCancel(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    await this.imports.cancel(user, id);
  }

  @Post('imports/:id/run')
  @HttpCode(202)
  importRun(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() b: { confirmClearTextHandling?: boolean },
  ) {
    return this.imports.run(user, id, b?.confirmClearTextHandling === true);
  }
}

const MAX_ARCHIVE = 50 * 1024 * 1024;

function readUpload(req: Request): Promise<{ source: string; file: Buffer }> {
  return new Promise((resolve, reject) => {
    if (!req.headers['content-type']?.startsWith('multipart/form-data'))
      return reject(bad('multipart-required'));
    const bb = Busboy({ headers: req.headers, limits: { fileSize: MAX_ARCHIVE, files: 1 } });
    let source = '';
    const chunks: Buffer[] = [];
    let tooBig = false;
    bb.on('field', (name, value) => {
      if (name === 'source') source = value;
    });
    bb.on('file', (_name, stream) => {
      stream.on('data', (d: Buffer) => chunks.push(d));
      stream.on('limit', () => {
        tooBig = true;
      });
    });
    bb.on('close', () => {
      if (tooBig) reject(new HttpException({ error: 'archive-too-large' }, 413));
      else if (chunks.length === 0) reject(bad('file-required'));
      else resolve({ source, file: Buffer.concat(chunks) });
    });
    bb.on('error', reject);
    req.pipe(bb);
  });
}
