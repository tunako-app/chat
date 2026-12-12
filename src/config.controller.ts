import { Controller, Get } from '@nestjs/common';
import { type AuthUser, CurrentUser } from '@tunako/nest';
import { Calls } from './calls';
import { Channels } from './channels';
import { Bearer } from './http';
import { Engine } from './livekit';
import { CIPHERSUITE } from './mls';
import { SettingsStore } from './settings';

@Controller()
export class ConfigController {
  private engineUp = { at: 0, up: false };

  constructor(
    private readonly settings: SettingsStore,
    private readonly channels: Channels,
    private readonly calls: Calls,
    private readonly engine: Engine,
  ) {}

  /** Asked at most every ten seconds: the web reads this on every load and the engine need not be hammered. */
  private async callsEnabled(): Promise<boolean> {
    if (Date.now() - this.engineUp.at > 10_000)
      this.engineUp = { at: Date.now(), up: await this.engine.reachable() };
    return this.engineUp.up;
  }

  @Get('config')
  async config(@CurrentUser() user: AuthUser, @Bearer() token: string) {
    const s = await this.settings.get();
    return {
      callsEnabled: await this.callsEnabled(),
      callMaxParticipants: s.calls.maxParticipants,
      channelCreation: s.channelCreation,
      canCreateChannel: await this.channels.mayCreate(user, token),
      guestsEnabled: s.guests.channelIds.length > 0,
      guestMaxDays: s.guests.maxDurationDays,
      messageMaxLength: 10_000,
      mls: { ciphersuite: CIPHERSUITE, maxParticipants: 8, keyPackageLowWater: 10 },
    };
  }
}
