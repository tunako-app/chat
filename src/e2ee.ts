import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { type AuthUser, Db, Fga, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { Audit } from './audit';
import { bad, conflict, notFound } from './http';
import { CIPHERSUITE, credentialIdentity, fromBase64, readKeyPackage } from './mls';
import { newId } from './model';

const MAX_ACTIVE_DEVICES = 10;
const LOW_WATER = 10;
const DEVICE_ID = /^[A-Za-z0-9_-]{8,64}$/;
const RECOVERY_MAX = 1_048_576;

interface DeviceRow {
  id: string;
  user_id: string;
  name: string;
  platform: 'web' | 'desktop' | 'ios' | 'android';
  signature_public_key: string;
  credential: string;
  fingerprint: string;
  created_at: Date;
  last_seen_at: Date | null;
  revoked_at: Date | null;
}

/** `A4F2 91C0 7BD8`: the first six bytes of the SHA-256 of the signature key, the short form of the devices list. */
export const fingerprintOf = (signaturePublicKeyB64: string) =>
  createHash('sha256')
    .update(fromBase64(signaturePublicKeyB64))
    .digest('hex')
    .slice(0, 12)
    .toUpperCase()
    .match(/.{4}/g)
    ?.join(' ') ?? '';

/**
 * The delivery service's directory: one credential per device, the key packages devices upload and the welcomes
 * waiting for them, and the recovery bundle. Everything here is opaque bytes the clients made; the server checks
 * who sent them and how they are labelled (ciphersuite, lifetime, the name in the credential), never their content.
 */
@Injectable()
export class E2ee {
  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    private readonly audit: Audit,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  // ---- devices ----

  private dto(r: DeviceRow, currentId?: string) {
    return {
      id: r.id,
      userId: r.user_id,
      signaturePublicKey: r.signature_public_key,
      credential: r.credential,
      fingerprint: r.fingerprint,
      createdAt: r.created_at.toISOString(),
      name: r.name,
      platform: r.platform,
      current: r.id === currentId,
      lastSeenAt: r.last_seen_at?.toISOString() ?? null,
      revokedAt: r.revoked_at?.toISOString() ?? null,
    };
  }

  async listMine(user: AuthUser, currentDeviceId?: string) {
    const { rows } = await this.db.query<DeviceRow>(
      'SELECT * FROM devices WHERE user_id = $1 ORDER BY (revoked_at IS NOT NULL), created_at DESC',
      [user.id],
    );
    return rows.map((r) => this.dto(r, currentDeviceId));
  }

  /**
   * The device id is chosen by the client and written in its credential (`<userId>/<deviceId>`, the identity other
   * clients check), so it is read back from there. The credential must name the caller: that is the binding of a
   * device to an account that other devices trust.
   */
  async enrol(
    user: AuthUser,
    b: {
      name: string;
      platform: DeviceRow['platform'];
      signaturePublicKey: string;
      credential: string;
      ciphersuite: number;
    },
  ) {
    if (b.ciphersuite !== CIPHERSUITE) throw bad('wrong-ciphersuite');
    if (fromBase64(b.signaturePublicKey).length !== 32) throw bad('malformed-key');
    const identity = credentialIdentity(b.credential);
    const [owner, deviceId, ...extra] = (identity ?? '').split('/');
    if (!identity || extra.length > 0 || owner !== user.id || !DEVICE_ID.test(deviceId ?? ''))
      throw bad('credential-must-name-the-caller');
    const active = await this.db.query<{ n: string }>(
      'SELECT count(*) AS n FROM devices WHERE user_id = $1 AND revoked_at IS NULL',
      [user.id],
    );
    if (Number(active.rows[0].n) >= MAX_ACTIVE_DEVICES) throw conflict('too-many-devices');
    try {
      const { rows } = await this.db.tx(async (c) => {
        const r = await c.query<DeviceRow>(
          `INSERT INTO devices (id, user_id, name, platform, signature_public_key, credential, fingerprint)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
          [
            deviceId,
            user.id,
            b.name,
            b.platform,
            b.signaturePublicKey,
            b.credential,
            fingerprintOf(b.signaturePublicKey),
          ],
        );
        await this.audit.add('device.enrolled', user.id, null, { deviceId, platform: b.platform }, c);
        return r;
      });
      return this.dto(rows[0], deviceId);
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw bad('device-id-taken');
      throw err;
    }
  }

  /** The caller's active device, or null. */
  async mine(user: AuthUser, deviceId: string): Promise<DeviceRow | null> {
    const { rows } = await this.db.query<DeviceRow>(
      'SELECT * FROM devices WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL',
      [deviceId, user.id],
    );
    return rows[0] ?? null;
  }

  async revoke(user: AuthUser, id: string): Promise<void> {
    await this.db.tx(async (c) => {
      const res = await c.query(
        'UPDATE devices SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL',
        [id, user.id],
      );
      if (res.rowCount === 0) throw notFound('not-your-device');
      await c.query('DELETE FROM key_packages WHERE device_id = $1', [id]);
      await c.query('DELETE FROM welcomes WHERE device_id = $1', [id]);
      await this.audit.add('device.revoked', user.id, null, { deviceId: id }, c);
    });
  }

  async touch(deviceId: string): Promise<void> {
    await this.db.query('UPDATE devices SET last_seen_at = now() WHERE id = $1', [deviceId]);
  }

  async status(user: AuthUser) {
    const d = await this.db.query<{ n: string }>(
      'SELECT count(*) AS n FROM devices WHERE user_id = $1 AND revoked_at IS NULL',
      [user.id],
    );
    const r = await this.db.query('SELECT 1 FROM recovery WHERE user_id = $1', [user.id]);
    const activeDevices = Number(d.rows[0].n);
    return { enrolled: activeDevices > 0 && r.rowCount === 1, hasRecovery: r.rowCount === 1, activeDevices };
  }

  /** What a client needs to compute a safety number and to check a credential it meets in a group. */
  async publicDevices(userId: string) {
    const { rows } = await this.db.query<DeviceRow>(
      'SELECT * FROM devices WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at',
      [userId],
    );
    return rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      signaturePublicKey: r.signature_public_key,
      credential: r.credential,
      fingerprint: r.fingerprint,
      createdAt: r.created_at.toISOString(),
    }));
  }

  // ---- key packages ----

  async countPackages(user: AuthUser, deviceId: string) {
    if (!(await this.mine(user, deviceId))) throw notFound('not-your-device');
    const { rows } = await this.db.query<{ available: string; last_resort: boolean }>(
      `SELECT count(*) FILTER (WHERE NOT last_resort) AS available, bool_or(last_resort) AS last_resort
         FROM key_packages WHERE device_id = $1 AND (last_resort OR consumed_at IS NULL)`,
      [deviceId],
    );
    return { deviceId, available: Number(rows[0].available), hasLastResort: rows[0].last_resort === true };
  }

  async uploadPackages(
    user: AuthUser,
    deviceId: string,
    packages: Array<{ keyPackage: string; lastResort?: boolean }>,
  ) {
    const device = await this.mine(user, deviceId);
    if (!device) throw notFound('not-your-device');
    if (packages.length === 0 || packages.length > 100) throw bad('between-1-and-100');
    const now = Date.now() / 1000;
    for (const p of packages) {
      const info = readKeyPackage(p.keyPackage);
      if (!info || info.cipherSuite !== CIPHERSUITE) throw bad('wrong-ciphersuite');
      if (info.notAfter <= now) throw bad('key-package-expired');
      // The package must name this very device, or a device could hand out a package that claims to be somebody else.
      if (
        info.identity !== credentialIdentity(device.credential) ||
        info.signaturePublicKey !== device.signature_public_key
      ) {
        throw bad('key-package-does-not-match-the-device');
      }
    }
    await this.db.tx(async (c) => {
      for (const p of packages) {
        if (p.lastResort)
          await c.query('DELETE FROM key_packages WHERE device_id = $1 AND last_resort', [deviceId]);
        await c.query(
          'INSERT INTO key_packages (device_id, user_id, data, last_resort) VALUES ($1,$2,$3,$4)',
          [deviceId, user.id, p.keyPackage, p.lastResort === true],
        );
      }
    });
    return this.countPackages(user, deviceId);
  }

  /**
   * One package per active device of each person, consumed at once (`FOR UPDATE SKIP LOCKED`, so two creators never
   * get the same one); the last-resort package when no other is left, and it is never consumed.
   */
  async claim(userIds: string[]) {
    const packages: Array<{ userId: string; deviceId: string; keyPackage: string }> = [];
    const missing: string[] = [];
    await this.db.tx(async (c) => {
      for (const userId of [...new Set(userIds)]) {
        const member = await this.fga.check(`user:${userId}`, 'member', `organization:${this.cfg.org}`);
        const devices = member
          ? (
              await c.query<{ id: string }>(
                'SELECT id FROM devices WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at',
                [userId],
              )
            ).rows
          : [];
        let got = 0;
        for (const d of devices) {
          const free = await c.query<{ id: string; data: string }>(
            `UPDATE key_packages SET consumed_at = now() WHERE id = (
               SELECT id FROM key_packages WHERE device_id = $1 AND consumed_at IS NULL AND NOT last_resort
               ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id, data`,
            [d.id],
          );
          const pick =
            free.rows[0] ??
            (
              await c.query<{ id: string; data: string }>(
                'SELECT id, data FROM key_packages WHERE device_id = $1 AND last_resort LIMIT 1',
                [d.id],
              )
            ).rows[0];
          if (pick) {
            packages.push({ userId, deviceId: d.id, keyPackage: pick.data });
            got++;
          }
        }
        if (got === 0) missing.push(userId);
      }
    });
    return { packages, missing };
  }

  /** The people among `userIds` with no usable device: the same list as `missing`, without consuming anything. */
  async withoutDevice(userIds: string[]): Promise<string[]> {
    const { rows } = await this.db.query<{ user_id: string }>(
      'SELECT DISTINCT user_id FROM devices WHERE user_id = ANY($1) AND revoked_at IS NULL',
      [userIds],
    );
    const have = new Set(rows.map((r) => r.user_id));
    return userIds.filter((u) => !have.has(u));
  }

  // ---- recovery ----

  async recovery(user: AuthUser) {
    const { rows } = await this.db.query<{ blob: string; updated_at: Date }>(
      'SELECT blob, updated_at FROM recovery WHERE user_id = $1',
      [user.id],
    );
    return rows[0]
      ? { configured: true, updatedAt: rows[0].updated_at.toISOString(), blob: rows[0].blob }
      : { configured: false, updatedAt: null, blob: null };
  }

  async setRecovery(user: AuthUser, blob: string) {
    if (blob.length > RECOVERY_MAX) throw new PayloadTooLarge();
    await this.db.query(
      `INSERT INTO recovery (user_id, blob) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET blob = EXCLUDED.blob, updated_at = now()`,
      [user.id, blob],
    );
    return this.recovery(user);
  }

  // ---- welcomes ----

  async welcomes(user: AuthUser, deviceId: string) {
    if (!(await this.mine(user, deviceId))) throw notFound('not-your-device');
    const { rows } = await this.db.query<{
      id: string;
      conversation_id: string;
      device_id: string;
      payload: string;
      created_at: Date;
    }>('SELECT * FROM welcomes WHERE device_id = $1 ORDER BY created_at, id', [deviceId]);
    return rows.map((r) => ({
      id: r.id,
      conversationId: r.conversation_id,
      deviceId: r.device_id,
      payload: r.payload,
      createdAt: r.created_at.toISOString(),
    }));
  }

  async deleteWelcome(user: AuthUser, id: string): Promise<void> {
    const res = await this.db.query(
      'DELETE FROM welcomes w USING devices d WHERE w.id = $1 AND d.id = w.device_id AND d.user_id = $2',
      [id, user.id],
    );
    if (res.rowCount === 0) throw notFound('not-your-welcome');
  }

  // ---- admin ----

  /** Counts and the names of people with no device (the Teams import report). It says nothing about conversations. */
  async enrolment(members: string[]) {
    const { rows } = await this.db.query<{ user_id: string }>(
      'SELECT DISTINCT user_id FROM devices WHERE revoked_at IS NULL',
    );
    const have = new Set(rows.map((r) => r.user_id));
    return {
      total: members.length,
      enrolled: members.filter((m) => have.has(m)).length,
      notEnrolled: members.filter((m) => !have.has(m)),
    };
  }

  newWelcomeId = newId;
  lowWater = LOW_WATER;
}

import { HttpException } from '@nestjs/common';

class PayloadTooLarge extends HttpException {
  constructor() {
    super({ error: 'recovery-too-large' }, 413);
  }
}
