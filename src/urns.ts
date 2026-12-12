import { Inject, Injectable } from '@nestjs/common';
import { TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';

/** The URNs of Chat's objects. A conversation message has none (a ciphertext is not an object). */
@Injectable()
export class Urns {
  constructor(@Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig) {}

  private make = (type: string, id: string) => `urn:tunako:${this.cfg.org}:chat:${type}:${id}`;
  channel = (id: string) => this.make('channel', id);
  message = (id: string) => this.make('message', id);
  conversation = (id: string) => this.make('conversation', id);
  call = (id: string) => this.make('call', id);
  thread = (id: string) => this.make('thread', id);
}
