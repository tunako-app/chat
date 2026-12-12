import { credentialDecoder, decode, mlsMessageDecoder, wireformats } from 'ts-mls';

/** MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519, the only suite Chat accepts. */
export const CIPHERSUITE = 1;

export const fromBase64 = (b64: string) => new Uint8Array(Buffer.from(b64, 'base64'));
const text = (b: Uint8Array) => Buffer.from(b).toString('utf8');

/** `<userId>/<deviceId>` from a basic credential, or null when it is not one. */
export function credentialIdentity(credentialB64: string): string | null {
  try {
    const c = decode(credentialDecoder, fromBase64(credentialB64));
    return c && 'identity' in c ? text(c.identity) : null;
  } catch {
    return null;
  }
}

export interface KeyPackageInfo {
  cipherSuite: number;
  notAfter: number;
  identity: string | null;
  signaturePublicKey: string;
}

/**
 * What the server reads of a key package: its ciphersuite, how long it lives and whom it names. Nothing else: the
 * server is the delivery service and has no business inside an MLS object. The bytes are an MLSMessage of the
 * `mls_key_package` wireformat (RFC 9420 section 10), base64.
 */
export function readKeyPackage(keyPackageB64: string): KeyPackageInfo | null {
  try {
    const m = decode(mlsMessageDecoder, fromBase64(keyPackageB64));
    if (!m || m.wireformat !== wireformats.mls_key_package) return null;
    const leaf = m.keyPackage.leafNode;
    return {
      cipherSuite: m.keyPackage.cipherSuite,
      notAfter: leaf.leafNodeSource === 1 ? Number(leaf.lifetime.notAfter) : 0,
      identity: 'identity' in leaf.credential ? text(leaf.credential.identity) : null,
      signaturePublicKey: Buffer.from(leaf.signaturePublicKey).toString('base64'),
    };
  } catch {
    return null;
  }
}
