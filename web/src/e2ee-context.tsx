import { useUser } from '@tunako/react';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useChat } from './chat-api';
import { E2eeClient, type Transport } from './e2ee/client';
import { IdbStore } from './e2ee/idb-store';

interface E2ee {
  /** null while the device store loads. */
  client: E2eeClient | null;
  /** True once this device has keys; false means "set up encryption" is the first screen of a conversation. */
  enrolled: boolean;
  /** Bumps whenever sync changed the local history, so views re-read it. */
  version: number;
  /** Makes this device's keys and a recovery key. The key is shown once, by the app shell, until it is dismissed. */
  enrol: (deviceName: string) => Promise<void>;
  recoveryKey: string | null;
  dismissRecoveryKey: () => void;
  sync: () => Promise<void>;
}

const Ctx = createContext<E2ee | null>(null);

export function useE2ee(): E2ee {
  const v = useContext(Ctx);
  if (!v) throw new Error('useE2ee outside E2eeProvider');
  return v;
}

/** The end to end encrypted side of Chat for the signed-in person: one device, its store in this browser. */
export function E2eeProvider({ children, notice }: { children: ReactNode; notice: { type: string } | null }) {
  const user = useUser();
  const chat = useChat();
  const [client, setClient] = useState<E2eeClient | null>(null);
  const [enrolled, setEnrolled] = useState(false);
  const [version, setVersion] = useState(0);
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);

  const transport = useMemo<Transport>(
    () => ({
      get: (p) => chat.get(p),
      post: (p, b) => chat.post(p, b),
      put: (p, b) => chat.put(p, b),
      del: async (p) => {
        await chat.del(p);
      },
    }),
    [chat],
  );

  useEffect(() => {
    let live = true;
    E2eeClient.create(user.id, transport, new IdbStore(`tunako-chat-e2ee-${user.id}`)).then((c) => {
      if (!live) return;
      setClient(c);
      setEnrolled(c.enrolled);
    });
    return () => {
      live = false;
    };
  }, [user.id, transport]);

  const sync = useCallback(async () => {
    if (!client?.enrolled) return;
    await client.sync().catch(() => undefined);
    setVersion((v) => v + 1);
  }, [client]);

  // At start, and whenever the stream says something arrived for a conversation or a welcome is waiting.
  useEffect(() => {
    void sync();
  }, [sync]);
  useEffect(() => {
    if (notice?.type === 'conversation.item' || notice?.type === 'welcome.available') void sync();
  }, [notice, sync]);

  const enrol = useCallback(
    async (deviceName: string) => {
      if (!client) return;
      await client.enrol(deviceName, 'web');
      setRecoveryKey(await client.newRecovery());
      setEnrolled(true);
      setVersion((v) => v + 1);
    },
    [client],
  );

  const value = useMemo(
    () => ({
      client,
      enrolled,
      version,
      enrol,
      recoveryKey,
      dismissRecoveryKey: () => setRecoveryKey(null),
      sync,
    }),
    [client, enrolled, version, enrol, recoveryKey, sync],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
