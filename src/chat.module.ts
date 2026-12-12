import { type DynamicModule, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Access } from './access';
import { ActivityInterceptor } from './activity.interceptor';
import { Admin } from './admin';
import { AdminController } from './admin.controller';
import { AdminGuard } from './admin.guard';
import { Audit } from './audit';
import { Calls } from './calls';
import { CallsController } from './calls.controller';
import { Channels } from './channels';
import { ChannelsController, MessagesController, PeopleController } from './channels.controller';
import { CHAT_CONFIG, type ChatConfig, chatConfigFromEnv } from './config';
import { ConfigController } from './config.controller';
import { Consumers } from './consumers';
import { Conversations } from './conversations';
import { E2ee } from './e2ee';
import { ConversationsController, E2eeController } from './e2ee.controller';
import { Guests } from './guests';
import { Imports } from './imports';
import { Inbox } from './inbox';
import { Engine } from './livekit';
import { Maintenance } from './maintenance';
import { Messages } from './messages';
import { Names } from './names';
import { Notifier } from './notifier';
import { Peers } from './peers';
import { Search } from './search';
import { SettingsStore } from './settings';
import { Status } from './status';
import { Stream } from './stream';
import { Threads } from './threads';
import { Urns } from './urns';

const providers = [
  Access,
  Admin,
  AdminGuard,
  Audit,
  Calls,
  Channels,
  Consumers,
  Conversations,
  E2ee,
  Engine,
  Guests,
  Imports,
  Inbox,
  Maintenance,
  Messages,
  Names,
  Notifier,
  Peers,
  Search,
  SettingsStore,
  Status,
  Stream,
  Threads,
  Urns,
  { provide: APP_INTERCEPTOR, useClass: ActivityInterceptor },
];

@Module({})
// biome-ignore lint/complexity/noStaticOnlyClass: Nest's dynamic-module convention (`register`)
export class ChatModule {
  /** `overrides` is for tests (a throwaway engine, no background timers). */
  static register(overrides: Partial<ChatConfig> = {}): DynamicModule {
    return {
      module: ChatModule,
      controllers: [
        ChannelsController,
        MessagesController,
        PeopleController,
        CallsController,
        E2eeController,
        ConversationsController,
        AdminController,
        ConfigController,
      ],
      providers: [{ provide: CHAT_CONFIG, useValue: { ...chatConfigFromEnv(), ...overrides } }, ...providers],
      exports: [Calls, Channels, Consumers, Maintenance, Messages, Conversations, E2ee, Engine, Stream],
    };
  }
}
