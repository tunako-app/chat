import { Inject, Injectable, Logger } from '@nestjs/common';
import { AccessToken, RoomServiceClient, WebhookReceiver } from 'livekit-server-sdk';
import { CHAT_CONFIG, type ChatConfig } from './config';

export interface RoomToken {
  identity: string;
  name: string;
  room: string;
  /** Seconds the token can still be used to connect. */
  ttlSeconds: number;
}

export interface EngineEvent {
  event: string;
  room?: string;
  identity?: string;
  name?: string;
}

/**
 * Chat's only door to LiveKit: Chat is the only party that mints tokens, and the one that tells the engine which
 * rooms exist. Everything else about a call (media, the room's own chat) never touches this server. A test swaps
 * this class for a fake; the signing itself is always the real SDK.
 */
@Injectable()
export class Engine {
  private readonly log = new Logger('Engine');
  private readonly rooms: RoomServiceClient;
  private readonly receiver: WebhookReceiver;

  constructor(@Inject(CHAT_CONFIG) private readonly cfg: ChatConfig) {
    this.rooms = new RoomServiceClient(cfg.livekit.apiUrl, cfg.livekit.apiKey, cfg.livekit.apiSecret);
    this.receiver = new WebhookReceiver(cfg.livekit.apiKey, cfg.livekit.apiSecret);
  }

  get url(): string {
    return this.cfg.livekit.publicUrl;
  }

  /** A short-lived access token: join this one room, publish audio, video and screen, and nothing else. */
  async token(t: RoomToken): Promise<string> {
    const jwt = new AccessToken(this.cfg.livekit.apiKey, this.cfg.livekit.apiSecret, {
      identity: t.identity,
      name: t.name,
      ttl: t.ttlSeconds,
    });
    jwt.addGrant({
      room: t.room,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });
    return jwt.toJwt();
  }

  /** Makes the room with its participant cap. Throws `engine-busy` when LiveKit has no capacity, `engine-down` otherwise. */
  async createRoom(name: string, maxParticipants: number | null): Promise<void> {
    try {
      await this.rooms.createRoom({
        name,
        emptyTimeout: 300,
        departureTimeout: 20,
        maxParticipants: maxParticipants ?? 0,
      });
    } catch (err) {
      const text = String((err as Error).message ?? err);
      this.log.warn(`createRoom failed: ${text}`);
      throw new Error(/exhaust|capacity|429|limit/i.test(text) ? 'engine-busy' : 'engine-down');
    }
  }

  async deleteRoom(name: string): Promise<void> {
    await this.rooms
      .deleteRoom(name)
      .catch((err) => this.log.warn(`deleteRoom ${name}: ${(err as Error).message}`));
  }

  async removeParticipant(room: string, identity: string): Promise<void> {
    await this.rooms
      .removeParticipant(room, identity)
      .catch((err) => this.log.warn(`removeParticipant ${identity}: ${(err as Error).message}`));
  }

  /** Who the engine says is in the room, or null when it cannot be asked. */
  async participants(room: string): Promise<string[] | null> {
    try {
      return (await this.rooms.listParticipants(room)).map((p) => p.identity);
    } catch {
      return null;
    }
  }

  /** Checks the signature LiveKit put on a webhook (the shared API secret, the body's hash) and reads it. */
  async webhook(body: string, authorization: string | undefined): Promise<EngineEvent> {
    const e = await this.receiver.receive(body, authorization);
    return {
      event: e.event,
      room: e.room?.name,
      identity: e.participant?.identity,
      name: e.participant?.name,
    };
  }

  async reachable(): Promise<boolean> {
    try {
      await this.rooms.listRooms();
      return true;
    } catch {
      return false;
    }
  }
}
