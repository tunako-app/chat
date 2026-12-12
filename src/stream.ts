import { Injectable } from '@nestjs/common';
import type { Response } from 'express';

/** A notice for the browser: what happened and where, never a message body, a ciphertext or a name. */
export interface StreamEvent {
  type: string;
  channelId?: string;
  conversationId?: string;
  messageId?: string;
  seq?: number;
  callId?: string;
  deviceId?: string;
  userId?: string;
}

interface Entry {
  id: number;
  /** Who gets it; null = every connected person (presence). */
  to: Set<string> | null;
  event: StreamEvent;
}

const RING = 500;
const HEARTBEAT_MS = 20_000;

/**
 * Server-Sent Events for the signed-in people. Keeps the last 500 notices in memory so a browser that
 * reconnects with `Last-Event-ID` gets what it missed, or `stream.reset` when it missed more than we kept.
 * In memory means one API process: with several replicas a notice only reaches the browsers connected to the
 * replica that handled the request (the browser then catches up on its next 30 s poll). Fanning out through
 * NATS is the next step and changes nothing for the callers.
 */
@Injectable()
export class Stream {
  private readonly clients = new Map<string, Set<Response>>();
  private readonly ring: Entry[] = [];
  private nextId = 1;
  private beat?: NodeJS.Timeout;
  /** Told when somebody comes online or goes offline, so presence can be announced. */
  onPresence: (userId: string) => void = () => undefined;

  online(userId: string): boolean {
    return (this.clients.get(userId)?.size ?? 0) > 0;
  }

  onlineUsers(): string[] {
    return [...this.clients.keys()];
  }

  publish(to: Iterable<string> | null, event: StreamEvent): void {
    const entry: Entry = { id: this.nextId++, to: to ? new Set(to) : null, event };
    this.ring.push(entry);
    if (this.ring.length > RING) this.ring.shift();
    for (const [userId, responses] of this.clients) {
      if (entry.to && !entry.to.has(userId)) continue;
      for (const res of responses) this.write(res, entry);
    }
  }

  open(userId: string, res: Response, lastEventId: number | null): void {
    res.status(200).set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    if (lastEventId !== null) this.replay(userId, res, lastEventId);
    const wasOnline = this.online(userId);
    const set = this.clients.get(userId) ?? new Set();
    set.add(res);
    this.clients.set(userId, set);
    res.on('close', () => {
      set.delete(res);
      if (set.size === 0) {
        this.clients.delete(userId);
        this.onPresence(userId);
      }
    });
    if (!wasOnline) this.onPresence(userId);
    this.startHeartbeat();
  }

  private replay(userId: string, res: Response, lastEventId: number): void {
    const oldest = this.ring[0]?.id ?? this.nextId;
    if (lastEventId + 1 < oldest) {
      res.write(`id: ${this.nextId - 1}\ndata: ${JSON.stringify({ type: 'stream.reset' })}\n\n`);
      return;
    }
    for (const entry of this.ring) {
      if (entry.id > lastEventId && (!entry.to || entry.to.has(userId))) this.write(res, entry);
    }
  }

  private write(res: Response, entry: Entry): void {
    res.write(`id: ${entry.id}\ndata: ${JSON.stringify(entry.event)}\n\n`);
  }

  private startHeartbeat(): void {
    this.beat ??= setInterval(() => {
      for (const set of this.clients.values()) for (const res of set) res.write(': ping\n\n');
    }, HEARTBEAT_MS);
    this.beat.unref();
  }

  /** Ends every stream of a person (their account was disabled). */
  drop(userId: string): void {
    for (const res of this.clients.get(userId) ?? []) res.end();
  }

  close(): void {
    if (this.beat) clearInterval(this.beat);
    for (const set of this.clients.values()) for (const res of set) res.end();
    this.clients.clear();
  }
}
