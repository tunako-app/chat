import {
  type AuthenticationService,
  type ClientState,
  type Credential,
  clientStateDecoder,
  clientStateEncoder,
  createApplicationMessage,
  createCommit,
  createGroup,
  credentialEncoder,
  decode,
  defaultCredentialTypes,
  defaultLifetime,
  defaultProposalTypes,
  encode,
  generateKeyPackageWithKey,
  generateSignatureKeyPair,
  getCiphersuiteImpl,
  joinGroup,
  type KeyPackage,
  keyPackageDecoder,
  keyPackageEncoder,
  type MlsContext,
  type MlsFramedMessage,
  makeKeyPackageRef,
  mlsMessageDecoder,
  mlsMessageEncoder,
  nodeTypes,
  type PrivateKeyPackage,
  type Proposal,
  privateKeyPackageDecoder,
  privateKeyPackageEncoder,
  processKeyPackage,
  processMessage,
  protocolVersions,
  type RatchetTree,
  wireformats,
} from 'ts-mls';
import { b64, randomId, text, unb64, utf8 } from './bytes';
import { LocalIndex } from './local-index';
import { newRecoveryKey, open, seal } from './recovery';
import { type PublicDevice, safetyNumber } from './safety-number';
import type { KeyValueStore } from './store';

const SUITE = 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519';
const KEY_PACKAGES_AT_ENROLMENT = 24;
const LOW_WATER = 10;

// ---- what the client needs from the app and from the server ----

/** The HTTP calls the client makes, with the token already in them. They throw an error with `status` and `body`. */
export interface Transport {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
  put<T>(path: string, body?: unknown): Promise<T>;
  del(path: string): Promise<void>;
}

export interface ConversationInfo {
  id: string;
  kind: 'dm' | 'group';
  pending?: boolean;
  participantIds: string[];
  groupId: string;
  epoch: number;
  lastSeq: number;
  readSeq: number;
  unreadCount: number;
}

interface Item {
  seq: number;
  kind: 'application' | 'commit' | 'proposal';
  epoch: number;
  senderId: string;
  senderDeviceId: string;
  payload?: string;
  deleted?: boolean;
  createdAt: string;
}

interface Welcome {
  id: string;
  conversationId: string;
  payload: string;
}

/** A message as the person sees it: built on the device from what it decrypted, never known to the server. */
export interface ChatMessage {
  id: string;
  conversationId: string;
  senderId: string;
  senderDeviceId: string;
  seq: number;
  at: string;
  text: string;
  editedAt?: string;
  deleted?: boolean;
  /** emoji -> user ids */
  reactions: Record<string, string[]>;
}

/** What goes inside an MLS application message. The server sees none of it. */
type Payload =
  | { v: 1; k: 'text'; id: string; text: string }
  | { v: 1; k: 'edit'; target: string; text: string }
  | { v: 1; k: 'delete'; target: string }
  | { v: 1; k: 'react'; target: string; emoji: string; on: boolean };

interface DeviceRecord {
  id: string;
  name: string;
  signKey: string;
  publicKey: string;
  credential: string;
}

interface ConversationRecord {
  state: string;
  lastSeq: number;
  info: ConversationInfo;
}

const isEpochConflict = (err: unknown) =>
  (err as { status?: number }).status === 409 &&
  JSON.stringify((err as { body?: unknown }).body).includes('epoch-conflict');

/**
 * One device of one person: its keys, its key packages, its groups. Everything MLS happens here; Chat's server only
 * orders and relays what this class posts. A group is one conversation; the group is rebuilt from the items the server
 * relays, in order, exactly as every other device does.
 */
export class E2eeClient {
  private device: DeviceRecord | null = null;
  private readonly directory = new Map<string, { at: number; devices: PublicDevice[] }>();
  private readonly index = new LocalIndex();
  /** One operation per conversation at a time: MLS state is a chain, two writers would fork it. */
  private readonly queues = new Map<string, Promise<unknown>>();

  private constructor(
    readonly userId: string,
    private readonly api: Transport,
    private readonly store: KeyValueStore,
    private readonly cs: Awaited<ReturnType<typeof getCiphersuiteImpl>>,
  ) {}

  static async create(userId: string, api: Transport, store: KeyValueStore): Promise<E2eeClient> {
    const client = new E2eeClient(userId, api, store, await getCiphersuiteImpl(SUITE));
    const saved = await store.get('device');
    if (saved) client.device = JSON.parse(saved) as DeviceRecord;
    await client.rebuildIndex();
    return client;
  }

  get deviceId(): string {
    if (!this.device) throw new Error('this device is not enrolled');
    return this.device.id;
  }

  get enrolled(): boolean {
    return this.device !== null;
  }

  private context(): MlsContext {
    return { cipherSuite: this.cs, authService: this.auth };
  }

  // ---- identity: who is allowed in a group ----

  private async devicesOf(userId: string): Promise<PublicDevice[]> {
    const hit = this.directory.get(userId);
    if (hit && Date.now() - hit.at < 20_000) return hit.devices;
    const devices = await this.api.get<PublicDevice[]>(
      `/api/e2ee/users/${encodeURIComponent(userId)}/devices`,
    );
    this.directory.set(userId, { at: Date.now(), devices });
    return devices;
  }

  /**
   * A credential is accepted when it is a basic credential `<userId>/<deviceId>` that Chat lists as an active device
   * of that person with the very same signature key. A group member nobody registered cannot be slipped in.
   */
  private readonly auth: AuthenticationService = {
    batchSize: 100,
    validateCredentialBatch: async (batches) => {
      for (const batch of batches) {
        for (const item of batch) {
          const identity = identityOf(item.credential);
          if (identity === null) return { kind: 'error', error: 'not a basic credential' };
          const [userId, deviceId] = identity.split('/');
          let devices = await this.devicesOf(userId);
          let known = devices.find((d) => d.id === deviceId);
          if (!known) {
            this.directory.delete(userId); // a device enrolled a moment ago: ask again once
            devices = await this.devicesOf(userId);
            known = devices.find((d) => d.id === deviceId);
          }
          if (!known || known.signaturePublicKey !== b64(item.signaturePublicKey)) {
            return { kind: 'error', error: `unknown device ${userId}/${deviceId}` };
          }
        }
      }
      return { kind: 'ok' };
    },
  };

  // ---- enrolment and key packages ----

  /** Makes this device's keys and tells Chat. The device id is chosen here and written in the credential. */
  async enrol(name: string, platform: 'web' | 'desktop' | 'ios' | 'android'): Promise<string> {
    const id = randomId(12);
    const credential: Credential = {
      credentialType: defaultCredentialTypes.basic,
      identity: utf8(`${this.userId}/${id}`),
    };
    const keys = await generateSignatureKeyPair(this.cs);
    const record: DeviceRecord = {
      id,
      name,
      signKey: b64(keys.signKey),
      publicKey: b64(keys.publicKey),
      credential: b64(encode(credentialEncoder, credential)),
    };
    await this.api.post('/api/e2ee/devices', {
      name,
      platform,
      signaturePublicKey: record.publicKey,
      credential: record.credential,
      ciphersuite: 1,
    });
    await this.store.set('device', JSON.stringify(record));
    this.device = record;
    await this.uploadKeyPackages(KEY_PACKAGES_AT_ENROLMENT, true);
    return id;
  }

  private async makeKeyPackage(lifetimeDays = 30): Promise<{ pub: KeyPackage; priv: PrivateKeyPackage }> {
    const d = this.device;
    if (!d) throw new Error('this device is not enrolled');
    const life = defaultLifetime();
    const now = Math.floor(Date.now() / 1000);
    const { publicPackage, privatePackage } = await generateKeyPackageWithKey({
      credential: { credentialType: defaultCredentialTypes.basic, identity: utf8(`${this.userId}/${d.id}`) },
      signatureKeyPair: { signKey: unb64(d.signKey), publicKey: unb64(d.publicKey) },
      cipherSuite: this.cs,
      lifetime: { notBefore: life.notBefore, notAfter: BigInt(now + lifetimeDays * 86_400) },
    });
    const ref = b64(await makeKeyPackageRef(publicPackage, this.cs.hash));
    await this.store.set(
      `kp:${ref}`,
      JSON.stringify({
        pub: b64(encode(keyPackageEncoder, publicPackage)),
        priv: b64(encode(privateKeyPackageEncoder, privatePackage)),
      }),
    );
    return { pub: publicPackage, priv: privatePackage };
  }

  /** A key package as it goes on the wire: an MLSMessage of the `mls_key_package` wireformat (RFC 9420, section 10). */
  private wire(pub: KeyPackage): string {
    return b64(
      encode(mlsMessageEncoder, {
        version: protocolVersions.mls10,
        wireformat: wireformats.mls_key_package,
        keyPackage: pub,
      }),
    );
  }

  async uploadKeyPackages(count: number, withLastResort = false): Promise<void> {
    const keyPackages: Array<{ keyPackage: string; lastResort?: boolean }> = [];
    for (let i = 0; i < count; i++)
      keyPackages.push({ keyPackage: this.wire((await this.makeKeyPackage()).pub) });
    if (withLastResort)
      keyPackages.push({ keyPackage: this.wire((await this.makeKeyPackage(80)).pub), lastResort: true });
    await this.api.post(`/api/e2ee/devices/${this.deviceId}/key-packages`, { keyPackages });
  }

  /** Uploads more when the count drops below the low-water mark; called whenever the app starts or syncs. */
  async refillKeyPackages(): Promise<void> {
    const { available } = await this.api.get<{ available: number }>(
      `/api/e2ee/devices/${this.deviceId}/key-packages`,
    );
    if (available < LOW_WATER) await this.uploadKeyPackages(KEY_PACKAGES_AT_ENROLMENT);
  }

  // ---- storing group state ----

  private async record(conversationId: string): Promise<ConversationRecord | null> {
    const raw = await this.store.get(`conv:${conversationId}`);
    return raw ? (JSON.parse(raw) as ConversationRecord) : null;
  }

  private stateOf(rec: ConversationRecord): ClientState {
    const state = decode(clientStateDecoder, unb64(rec.state));
    if (!state) throw new Error('the stored group state cannot be read');
    return state;
  }

  private async save(
    conversationId: string,
    state: ClientState,
    lastSeq: number,
    info: ConversationInfo,
  ): Promise<void> {
    await this.store.set(
      `conv:${conversationId}`,
      JSON.stringify({ state: b64(encode(clientStateEncoder, state)), lastSeq, info }),
    );
  }

  /** Serialises the work on one conversation. */
  private serial<T>(conversationId: string, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(conversationId) ?? Promise.resolve()).then(work, work);
    this.queues.set(
      conversationId,
      run.catch(() => undefined),
    );
    return run;
  }

  // ---- making a conversation ----

  /** Starts a direct message (one person) or a group (up to seven). Returns the conversation id. */
  async createConversation(others: string[]): Promise<string> {
    const d = this.device;
    if (!d) throw new Error('this device is not enrolled');
    const mine = await this.makeKeyPackage();
    const groupId = utf8(randomId(16));
    const info = await this.api.post<ConversationInfo>('/api/conversations', {
      participantIds: others,
      groupId: b64(groupId),
      deviceId: d.id,
    });
    // An existing direct message: this device has it already, or gets its welcome through sync.
    if (!info.pending) return info.id;
    return this.serial(info.id, async () => {
      const claim = await this.api.post<{
        packages: Array<{ userId: string; deviceId: string; keyPackage: string }>;
        missing: string[];
      }>('/api/e2ee/key-packages/claim', { userIds: others });
      if (claim.missing.length > 0) throw new Error(`no encryption set up for: ${claim.missing.join(', ')}`);
      const state = await createGroup({
        context: this.context(),
        groupId: unb64(info.groupId),
        keyPackage: mine.pub,
        privateKeyPackage: mine.priv,
      });
      const { next, item } = await this.commitAdding(info, state, claim.packages, [], others);
      await this.save(info.id, next, item.seq, { ...info, pending: false, epoch: 1, lastSeq: item.seq });
      return info.id;
    });
  }

  private decodeKeyPackage(wireB64: string): KeyPackage {
    const m = decode(mlsMessageDecoder, unb64(wireB64));
    if (!m || m.wireformat !== wireformats.mls_key_package) throw new Error('not a key package');
    return m.keyPackage;
  }

  /** Adds the devices behind `packages`, removes the leaves in `remove`, posts the commit and the welcomes. */
  private async commitAdding(
    info: ConversationInfo,
    state: ClientState,
    packages: Array<{ userId: string; deviceId: string; keyPackage: string }>,
    remove: number[],
    addUserIds: string[],
  ): Promise<{ next: ClientState; item: Item }> {
    const proposals: Proposal[] = [];
    for (const p of packages) {
      proposals.push(
        await processKeyPackage({
          context: this.context(),
          state,
          keyPackage: this.decodeKeyPackage(p.keyPackage),
        }),
      );
    }
    for (const removed of remove)
      proposals.push({ proposalType: defaultProposalTypes.remove, remove: { removed } });
    const commit = await createCommit({
      context: this.context(),
      state,
      extraProposals: proposals,
      ratchetTreeExtension: true,
    });
    const welcome = commit.welcome ? b64(encode(mlsMessageEncoder, commit.welcome)) : null;
    const item = await this.api.post<Item>(`/api/conversations/${info.id}/items`, {
      kind: 'commit',
      epoch: Number(commit.newState.groupContext.epoch),
      deviceId: this.deviceId,
      payload: b64(encode(mlsMessageEncoder, commit.commit)),
      addUserIds,
      removeUserIds: [],
      welcomes: welcome ? packages.map((p) => ({ deviceId: p.deviceId, payload: welcome })) : [],
    });
    return { next: commit.newState, item };
  }

  // ---- receiving: welcomes and items ----

  /** Joins the conversations this device was added to, then reads what is new in every conversation. */
  async sync(): Promise<void> {
    await this.joinWelcomes();
    const conversations = await this.api.get<ConversationInfo[]>('/api/conversations');
    for (const c of conversations) {
      if (c.pending && !(await this.record(c.id))) continue;
      if (await this.record(c.id)) await this.serial(c.id, () => this.pull(c));
    }
  }

  private async joinWelcomes(): Promise<void> {
    const welcomes = await this.api.get<Welcome[]>(`/api/e2ee/welcomes?deviceId=${this.deviceId}`);
    for (const w of welcomes) {
      await this.serial(w.conversationId, async () => {
        if (!(await this.record(w.conversationId))) await this.join(w);
        await this.api.del(`/api/e2ee/welcomes/${w.id}`);
      });
    }
  }

  private async join(w: Welcome): Promise<void> {
    const msg = decode(mlsMessageDecoder, unb64(w.payload));
    if (!msg || msg.wireformat !== wireformats.mls_welcome) throw new Error('not a welcome');
    for (const secret of msg.welcome.secrets) {
      const saved = await this.store.get(`kp:${b64(secret.newMember)}`);
      if (!saved) continue;
      const kp = JSON.parse(saved) as { pub: string; priv: string };
      const state = await joinGroup({
        context: this.context(),
        welcome: msg.welcome,
        keyPackage: decode(keyPackageDecoder, unb64(kp.pub)) as KeyPackage,
        privateKeys: decode(privateKeyPackageDecoder, unb64(kp.priv)) as PrivateKeyPackage,
      });
      await this.store.delete(`kp:${b64(secret.newMember)}`); // a key package is used once: forward secrecy
      const info = await this.api.get<ConversationInfo>(`/api/conversations/${w.conversationId}`);
      // The commit that added this device is where reading starts: older items were made for epochs it never had.
      const epoch = Number(state.groupContext.epoch);
      const { items } = await this.api.get<{ items: Item[] }>(
        `/api/conversations/${w.conversationId}/items?afterSeq=0&limit=500`,
      );
      const joinedAt = items.find((i) => i.kind === 'commit' && i.epoch === epoch)?.seq ?? 0;
      await this.save(w.conversationId, state, joinedAt, info);
      return;
    }
    throw new Error('the welcome is for a key package this device does not hold');
  }

  /** Reads and applies the items after the last one this device handled, in order. */
  private async pull(info: ConversationInfo): Promise<void> {
    const rec = await this.record(info.id);
    if (!rec) return;
    let state = this.stateOf(rec);
    let last = rec.lastSeq;
    for (;;) {
      const page = await this.api.get<{ items: Item[]; lastSeq: number }>(
        `/api/conversations/${info.id}/items?afterSeq=${last}&limit=100`,
      );
      if (page.items.length === 0) break;
      for (const item of page.items) {
        state = await this.apply(info.id, state, item);
        last = item.seq;
      }
    }
    await this.save(info.id, state, last, { ...rec.info, ...info });
  }

  private async apply(conversationId: string, state: ClientState, item: Item): Promise<ClientState> {
    const mine = item.senderDeviceId === this.device?.id;
    if (item.deleted || !item.payload || mine) {
      // A tombstone has nothing to decrypt; this device's own items were applied when it sent them.
      if (item.deleted && item.kind === 'application') await this.markDeleted(conversationId, item.seq);
      return state;
    }
    const message = decode(mlsMessageDecoder, unb64(item.payload));
    if (
      !message ||
      (message.wireformat !== wireformats.mls_private_message &&
        message.wireformat !== wireformats.mls_public_message)
    ) {
      return state;
    }
    try {
      const result = await processMessage({
        context: this.context(),
        state,
        message: message as MlsFramedMessage,
      });
      if (result.kind === 'applicationMessage') {
        await this.deliver(conversationId, item, JSON.parse(text(result.message)) as Payload);
      }
      return result.newState;
    } catch {
      return state; // something this device cannot read (an older epoch, a replay): skipped, the chain goes on
    }
  }

  // ---- sending ----

  private async post(conversationId: string, payload: Payload): Promise<void> {
    return this.serial(conversationId, async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const info = (await this.record(conversationId))?.info as ConversationInfo;
        await this.pull(info);
        const rec = (await this.record(conversationId)) as ConversationRecord;
        const state = this.stateOf(rec);
        const sent = await createApplicationMessage({
          context: this.context(),
          state,
          message: utf8(JSON.stringify(payload)),
        });
        try {
          const item = await this.api.post<Item>(`/api/conversations/${conversationId}/items`, {
            kind: 'application',
            epoch: Number(state.groupContext.epoch),
            deviceId: this.deviceId,
            payload: b64(encode(mlsMessageEncoder, sent.message)),
            clientId: randomId(8),
          });
          await this.deliver(
            conversationId,
            { ...item, senderId: this.userId, senderDeviceId: this.deviceId },
            payload,
          );
          await this.save(
            conversationId,
            sent.newState,
            Math.max(rec.lastSeq, item.seq === rec.lastSeq + 1 ? item.seq : rec.lastSeq),
            rec.info,
          );
          // Items that slipped in before ours are read on the next pull (same epoch, so they still decrypt).
          return;
        } catch (err) {
          if (!isEpochConflict(err) || attempt === 2) throw err;
        }
      }
    });
  }

  async sendText(conversationId: string, text: string): Promise<string> {
    const id = randomId(12);
    await this.post(conversationId, { v: 1, k: 'text', id, text });
    return id;
  }

  async edit(conversationId: string, messageId: string, text: string): Promise<void> {
    await this.post(conversationId, { v: 1, k: 'edit', target: messageId, text });
  }

  /** Deletes one's own message: the marker for the other devices, and the ciphertext on the server. */
  async remove(conversationId: string, messageId: string): Promise<void> {
    const own = (await this.messages(conversationId)).find((m) => m.id === messageId);
    await this.post(conversationId, { v: 1, k: 'delete', target: messageId });
    if (own) await this.api.del(`/api/conversations/${conversationId}/items/${own.seq}`);
  }

  async react(conversationId: string, messageId: string, emoji: string, on = true): Promise<void> {
    await this.post(conversationId, { v: 1, k: 'react', target: messageId, emoji, on });
  }

  async markRead(conversationId: string): Promise<void> {
    const rec = await this.record(conversationId);
    if (rec) await this.api.put(`/api/conversations/${conversationId}/read`, { seq: rec.lastSeq });
  }

  // ---- history, on the device ----

  private async load(conversationId: string): Promise<ChatMessage[]> {
    const raw = await this.store.get(`hist:${conversationId}`);
    return raw ? (JSON.parse(raw) as ChatMessage[]) : [];
  }

  private async persist(conversationId: string, list: ChatMessage[]): Promise<void> {
    await this.store.set(`hist:${conversationId}`, JSON.stringify(list));
  }

  /** Applies one decrypted payload to the local history (and to the local search index). */
  private async deliver(conversationId: string, item: Item, p: Payload): Promise<void> {
    const list = await this.load(conversationId);
    const byId = (id: string) => list.find((m) => m.id === id);
    if (p.k === 'text') {
      if (byId(p.id)) return;
      list.push({
        id: p.id,
        conversationId,
        senderId: item.senderId,
        senderDeviceId: item.senderDeviceId,
        seq: item.seq,
        at: item.createdAt,
        text: p.text,
        reactions: {},
      });
      this.index.add(`${conversationId}:${p.id}`, p.text);
    } else {
      const target = byId(p.target);
      if (!target) return;
      // Only the author edits or deletes their message; anybody in the group may react.
      if (p.k === 'edit' && target.senderId === item.senderId) {
        this.index.remove(`${conversationId}:${target.id}`, target.text);
        target.text = p.text;
        target.editedAt = item.createdAt;
        this.index.add(`${conversationId}:${target.id}`, p.text);
      } else if (p.k === 'delete' && target.senderId === item.senderId) {
        this.index.remove(`${conversationId}:${target.id}`, target.text);
        target.text = '';
        target.deleted = true;
      } else if (p.k === 'react') {
        const users = new Set(target.reactions[p.emoji] ?? []);
        if (p.on) users.add(item.senderId);
        else users.delete(item.senderId);
        if (users.size > 0) target.reactions[p.emoji] = [...users];
        else delete target.reactions[p.emoji];
      }
    }
    await this.persist(conversationId, list);
  }

  private async markDeleted(conversationId: string, seq: number): Promise<void> {
    const list = await this.load(conversationId);
    const m = list.find((x) => x.seq === seq);
    if (!m || m.deleted) return;
    this.index.remove(`${conversationId}:${m.id}`, m.text);
    m.text = '';
    m.deleted = true;
    await this.persist(conversationId, list);
  }

  async messages(conversationId: string): Promise<ChatMessage[]> {
    return (await this.load(conversationId)).sort((a, b) => a.seq - b.seq);
  }

  async conversations(): Promise<ConversationInfo[]> {
    const ids = await this.store.list('conv:');
    const out: ConversationInfo[] = [];
    for (const key of ids) out.push(((await this.record(key.slice(5))) as ConversationRecord).info);
    return out;
  }

  // ---- local search (CHAT-078) ----

  private async rebuildIndex(): Promise<void> {
    for (const key of await this.store.list('hist:')) {
      const id = key.slice(5);
      for (const m of await this.load(id)) if (!m.deleted) this.index.add(`${id}:${m.id}`, m.text);
    }
  }

  /** Searches the history this device holds. The server is not asked and could not answer. */
  async search(query: string): Promise<ChatMessage[]> {
    const out: ChatMessage[] = [];
    for (const key of this.index.search(query)) {
      const at = key.indexOf(':');
      const found = (await this.load(key.slice(0, at))).find((m) => m.id === key.slice(at + 1));
      if (found) out.push(found);
    }
    return out.sort((a, b) => b.at.localeCompare(a.at));
  }

  // ---- devices of the people in a conversation ----

  /**
   * Brings the group in line with Chat's list of devices: a person's newer device is added, one they revoked is
   * removed. Any member's device can do it; the server cannot, because it cannot read the group.
   */
  async reconcile(conversationId: string): Promise<boolean> {
    return this.serial(conversationId, async () => {
      const rec = await this.record(conversationId);
      if (!rec) return false;
      await this.pull(rec.info);
      const fresh = (await this.record(conversationId)) as ConversationRecord;
      const state = this.stateOf(fresh);
      const present = leafIdentities(state.ratchetTree);
      const missing: string[] = [];
      const wanted = new Set<string>();
      for (const userId of fresh.info.participantIds) {
        this.directory.delete(userId);
        for (const d of await this.devicesOf(userId)) {
          wanted.add(`${userId}/${d.id}`);
          if (!present.has(`${userId}/${d.id}`)) missing.push(userId);
        }
      }
      const stale = [...present].filter(
        ([identity]) => !wanted.has(identity) && fresh.info.participantIds.includes(identity.split('/')[0]),
      );
      if (missing.length === 0 && stale.length === 0) return false;
      const claim = missing.length
        ? await this.api.post<{ packages: Array<{ userId: string; deviceId: string; keyPackage: string }> }>(
            '/api/e2ee/key-packages/claim',
            { userIds: [...new Set(missing)] },
          )
        : { packages: [] };
      const toAdd = claim.packages.filter((p) => !present.has(`${p.userId}/${p.deviceId}`));
      const { next, item } = await this.commitAdding(
        fresh.info,
        state,
        toAdd,
        stale.map(([, index]) => index),
        [],
      );
      await this.save(conversationId, next, item.seq, {
        ...fresh.info,
        epoch: Number(next.groupContext.epoch),
      });
      return true;
    });
  }

  /** Both people's devices as Chat lists them: what the safety number is computed from. */
  async safetyNumberWith(userId: string): Promise<string[]> {
    this.directory.delete(userId);
    this.directory.delete(this.userId);
    return safetyNumber(this.userId, await this.devicesOf(this.userId), userId, await this.devicesOf(userId));
  }

  // ---- recovery ----

  /** Shows a new recovery key (once) and stores the history encrypted with it, replacing the old bundle. */
  async newRecovery(): Promise<string> {
    const key = newRecoveryKey();
    await this.backup(key);
    await this.store.set('recovery-key-set', '1');
    return key;
  }

  async backup(recoveryKey: string): Promise<void> {
    const history: Record<string, ChatMessage[]> = {};
    for (const key of await this.store.list('hist:')) history[key.slice(5)] = await this.load(key.slice(5));
    await this.api.put('/api/e2ee/recovery', { blob: await seal(recoveryKey, { v: 1, history }) });
  }

  /** On a new device: types the key, gets the history back. The groups are rejoined through welcomes. */
  async restore(recoveryKey: string): Promise<number> {
    const r = await this.api.get<{ configured: boolean; blob: string | null }>('/api/e2ee/recovery');
    if (!r.configured || !r.blob) throw new Error('no recovery bundle was stored');
    const { history } = await open<{ v: 1; history: Record<string, ChatMessage[]> }>(recoveryKey, r.blob);
    let count = 0;
    for (const [conversationId, list] of Object.entries(history)) {
      const have = await this.load(conversationId);
      const merged = [...have, ...list.filter((m) => !have.some((h) => h.id === m.id))];
      await this.persist(conversationId, merged);
      for (const m of merged) if (!m.deleted) this.index.add(`${conversationId}:${m.id}`, m.text);
      count += list.length;
    }
    return count;
  }
}

/** `userId/deviceId` of a basic credential, null for any other kind. */
const identityOf = (c: Credential): string | null => ('identity' in c ? text(c.identity) : null);

/** `userId/deviceId` -> leaf index, for every leaf of the group. */
function leafIdentities(tree: RatchetTree): Map<string, number> {
  const out = new Map<string, number>();
  for (let node = 0; node < tree.length; node += 2) {
    const n = tree[node];
    const identity = n && n.nodeType === nodeTypes.leaf ? identityOf(n.leaf.credential) : null;
    if (identity !== null) out.set(identity, node / 2);
  }
  return out;
}
