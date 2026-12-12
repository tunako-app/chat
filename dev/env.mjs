// `npm run dev:env`: creates .env.dev once with a random LiveKit API key and secret (nothing secret is committed)
// and writes the LiveKit server config from them to dev/livekit.generated.yaml (gitignored). Idempotent.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = join(root, '.env.dev');
const livekitFile = join(root, 'dev', 'livekit.generated.yaml');

export function ensureDevEnv() {
  if (!existsSync(envFile)) {
    writeFileSync(
      envFile,
      [
        `LIVEKIT_API_KEY=API${randomBytes(6).toString('hex')}`,
        `LIVEKIT_API_SECRET=${randomBytes(24).toString('hex')}`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
  }
  const env = Object.fromEntries(
    readFileSync(envFile, 'utf8')
      .split('\n')
      .filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
  const template = readFileSync(join(root, 'dev', 'livekit.example.yaml'), 'utf8');
  writeFileSync(
    livekitFile,
    template.replaceAll('__API_KEY__', env.LIVEKIT_API_KEY).replaceAll('__API_SECRET__', env.LIVEKIT_API_SECRET),
    { mode: 0o600 },
  );
  return env;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  ensureDevEnv();
  console.log('dev env ready: .env.dev and dev/livekit.generated.yaml');
}
