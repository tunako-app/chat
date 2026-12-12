import { cpus, totalmem } from 'node:os';

export const CHAT_CONFIG = 'CHAT_CONFIG';

/** Everything Chat reads from the environment besides what the Tunako kit already reads. */
export interface ChatConfig {
  livekit: {
    /** What the browser connects to (`wss://` in production). */
    publicUrl: string;
    /** What this server calls (the room API); the same host as `publicUrl` unless a private network exists. */
    apiUrl: string;
    apiKey: string;
    apiSecret: string;
  };
  /** How often the sweeps run (guest expiry, call links, channel purge). 0 = never (tests call them). */
  maintenanceMs: number;
  /** Start the sweeps and the stream heartbeat (API role). Off in tests. */
  background: boolean;
  /** Message retention is V2; a deleted channel's files stay this long in Drive (T-046). */
  channelPurgeDays: number;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set (locally: run "npm run dev:env", it creates .env.dev)`);
  return value;
}

export function chatConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ChatConfig {
  const publicUrl = env.LIVEKIT_URL ?? 'ws://127.0.0.1:5134';
  return {
    livekit: {
      publicUrl,
      apiUrl: env.LIVEKIT_API_URL ?? publicUrl.replace(/^ws/, 'http'),
      // No default: locally `npm run dev:env` creates them in .env.dev, production sets its own.
      apiKey: required(env, 'LIVEKIT_API_KEY'),
      apiSecret: required(env, 'LIVEKIT_API_SECRET'),
    },
    maintenanceMs: Number(env.MAINTENANCE_SECONDS ?? 60) * 1000,
    background: env.CHAT_BACKGROUND !== 'off',
    channelPurgeDays: 90,
  };
}

/**
 * How many people one video call can hold on this machine, as a rough estimate. LiveKit (an SFU) forwards
 * streams without decoding them, so the cost is bandwidth and cores; 8 participants per core is the figure
 * LiveKit's own benchmarks put a typical 1080p room around. An estimate to show the admin, not a promise.
 */
export function capacityEstimate(): { estimate: number; basis: string } {
  const cores = cpus().length;
  const gb = Math.round(totalmem() / 1024 ** 3);
  return { estimate: Math.max(2, cores * 8), basis: `${cores} cores, ${gb} GB` };
}
