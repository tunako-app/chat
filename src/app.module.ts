import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { TunakoModule } from '@tunako/nest';
import { ChatCards } from './cards';
import { ChatModule } from './chat.module';

@Module({
  imports: [
    TunakoModule.forRoot({
      app: 'chat',
      migrationsDir: join(__dirname, '..', 'migrations'),
      cards: ChatCards,
    }),
    ChatModule.register(),
  ],
})
export class AppModule {}
