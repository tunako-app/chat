import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { OpenFgaClient } from '@openfga/sdk';
import {
  buildEvent,
  type EventType,
  Fga,
  Nats,
  subjectForType,
  TUNAKO_CONFIG,
  type TunakoConfig,
  TunakoModule,
  type Tuple,
} from '@tunako/nest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { AccessToken } from 'livekit-server-sdk';
import pg from 'pg';
import { Calls } from '../src/calls';
import { ChatCards } from '../src/cards';
import { ChatModule } from '../src/chat.module';
import type { ChatConfig } from '../src/config';
import { CONSUMER_DURABLE } from '../src/consumers';
import { Maintenance } from '../src/maintenance';

// Real Postgres, NATS JetStream and OpenFGA (`npm run stack:services` of the platform) and LiveKit from
// compose.dev.yaml. A test file owns a database, a stream and an OpenFGA store, thrown away at the end.
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5132/postgres';
const FGA_URL = process.env.TEST_OPENFGA_URL ?? 'http://127.0.0.1:5180';
const PLATFORM = process.env.PLATFORM_DIR ?? join(__dirname, '../../platform');
const MODEL = JSON.parse(readFileSync(join(PLATFORM, 'stack/openfga/model.json'), 'utf8'), (_k, v) =>
  v === null ? undefined : v,
);

export const waitFor = async (cond: () => Promise<boolean> | boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('waitFor timed out');
};

export type TestChat = Awaited<ReturnType<typeof startChat>>;

export interface Reply<T = unknown> {
  status: number;
  body: T;
  headers: Headers;
}

export interface StartOptions {
  chat?: Partial<ChatConfig>;
  config?: Partial<TunakoConfig>;
}

export async function startChat(opts: StartOptions = {}) {
  const id = randomBytes(4).toString('hex');
  const dbName = `chat_test_${id}`;
  const storeName = `chat-test-${id}`;

  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();

  const storeId = (await new OpenFgaClient({ apiUrl: FGA_URL }).createStore({ name: storeName })).id;
  await new OpenFgaClient({ apiUrl: FGA_URL, storeId }).writeAuthorizationModel(MODEL);

  // Tunako ID stand-in: a JWKS endpoint and a key to sign tokens with.
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const jwks: Server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((r) => jwks.listen(0, '127.0.0.1', r));

  const module = await Test.createTestingModule({
    imports: [
      TunakoModule.forRoot({
        app: 'chat',
        migrationsDir: join(__dirname, '..', 'migrations'),
        cards: ChatCards,
        config: {
          databaseUrl: ADMIN_URL.replace(/\/postgres$/, `/${dbName}`),
          natsStream: `TEST_${id}`,
          natsSubjectPrefix: `tunakotest${id}`,
          openfgaUrl: FGA_URL,
          openfgaStoreName: storeName,
          oidcJwksUrl: `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/jwks`,
          relay: false,
          enabledApps: ['id', 'chat'],
          ...opts.config,
        },
      }),
      ChatModule.register({ background: false, maintenanceMs: 0, ...opts.chat }),
    ],
  }).compile();
  const app: INestApplication = module.createNestApplication();
  app.setGlobalPrefix('api', { exclude: ['config.json'] });
  await app.listen(0, '127.0.0.1');
  const url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;

  const cfg = app.get<TunakoConfig>(TUNAKO_CONFIG);
  const chatCfg = app.get<ChatConfig>('CHAT_CONFIG');
  const nats = app.get(Nats);
  const fga = app.get(Fga);
  const pool = new pg.Pool({ connectionString: cfg.databaseUrl, max: 2 });

  const token = async (userId: string, claims: Record<string, unknown> = {}) =>
    new SignJWT({ name: userId[0].toUpperCase() + userId.slice(1), org: 'acme', ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(cfg.oidcIssuer)
      .setAudience(cfg.oidcResource)
      .setSubject(userId)
      .setIssuedAt()
      .setExpirationTime('30m')
      .sign(privateKey);

  async function call<T = unknown>(
    userId: string | null,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    claims: Record<string, unknown> = {},
  ): Promise<Reply<T>> {
    const h: Record<string, string> = { ...headers };
    if (userId) h.Authorization = `Bearer ${await token(userId, claims)}`;
    let payload: RequestInit['body'];
    if (body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body);
      if (typeof body !== 'string') h['content-type'] = 'application/json';
    }
    const res = await fetch(`${url}${path}`, { method, headers: h, body: payload });
    const type = res.headers.get('content-type') ?? '';
    const parsed = type.includes('json') ? await res.json() : await res.text();
    return { status: res.status, body: parsed as T, headers: res.headers };
  }

  const outbox = async (type?: string) =>
    (
      await pool.query<{
        type: string;
        subject: string;
        envelope: { data: Record<string, unknown>; actor?: string };
      }>('SELECT type, subject, envelope FROM outbox WHERE ($1::text IS NULL OR type = $1) ORDER BY seq', [
        type ?? null,
      ])
    ).rows;

  /** A LiveKit webhook as the engine signs it: a JWT over the shared secret whose `sha256` claim covers the body. */
  async function webhook(event: Record<string, unknown>): Promise<Reply> {
    const body = JSON.stringify(event);
    const at = new AccessToken(chatCfg.livekit.apiKey, chatCfg.livekit.apiSecret);
    at.sha256 = createHash('sha256').update(body).digest('base64');
    const res = await fetch(`${url}/api/livekit/webhook`, {
      method: 'POST',
      headers: { Authorization: await at.toJwt(), 'content-type': 'application/webhook+json' },
      body,
    });
    return { status: res.status, body: await res.text(), headers: res.headers };
  }

  return {
    app,
    url,
    cfg,
    chatCfg,
    nats,
    fga,
    pool,
    token,
    call,
    outbox,
    webhook,
    calls: app.get(Calls),
    maintenance: app.get(Maintenance),
    get: <T = unknown>(u: string | null, p: string) => call<T>(u, 'GET', p),
    post: <T = unknown>(u: string | null, p: string, b?: unknown) => call<T>(u, 'POST', p, b ?? {}),
    put: <T = unknown>(u: string | null, p: string, b?: unknown) => call<T>(u, 'PUT', p, b ?? {}),
    patch: <T = unknown>(u: string | null, p: string, b?: unknown) => call<T>(u, 'PATCH', p, b ?? {}),
    del: <T = unknown>(u: string | null, p: string) => call<T>(u, 'DELETE', p),
    /** Writes OpenFGA tuples (what ID and People write in production). */
    grant: (t: Tuple[]) => fga.write(t),
    /** Publishes an event the way another app's outbox relay would, and waits until Chat has handled it. */
    async publish<T extends EventType>(type: T, subject: string, data: never, actor = 'system') {
      const event = buildEvent({ org: 'acme', app: type.split('.')[2], type, subject, actor, data });
      const { js, jsm } = await nats.ready();
      const ack = await js.publish(subjectForType(type, cfg.natsSubjectPrefix), JSON.stringify(event), {
        msgID: event.id,
      });
      await waitFor(async () => {
        const info = await jsm.consumers.info(cfg.natsStream, CONSUMER_DURABLE);
        return info.delivered.stream_seq >= ack.seq && info.num_pending === 0 && info.num_ack_pending === 0;
      });
      return event;
    },
    /** A member of the organization, and optionally an admin. */
    async member(userId: string, o: { admin?: boolean } = {}) {
      const t: Tuple[] = [{ user: `user:${userId}`, relation: 'member', object: 'organization:acme' }];
      if (o.admin) t.push({ user: `user:${userId}`, relation: 'admin', object: 'organization:acme' });
      await fga.write(t);
    },
    async stop() {
      await app.close();
      await new Promise((r) => jwks.close(r));
      await pool.end();
      await new OpenFgaClient({ apiUrl: FGA_URL, storeId }).deleteStore();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await a.end();
    },
  };
}
