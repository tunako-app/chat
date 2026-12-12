import { type UseQueryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi, useUser } from '@tunako/react';
import { useCallback, useEffect, useRef, useState } from 'react';

/** Chat's own API, with the token. Query keys start with `chat`, so every Chat event of the hub refreshes them. */
export function useChat() {
  return useApi('chat');
}

export function useChatQuery<T>(
  key: unknown[],
  path: string | null,
  options: Partial<UseQueryOptions<T>> = {},
) {
  const chat = useChat();
  return useQuery<T>({
    queryKey: ['chat', ...key],
    queryFn: () => chat.get<T>(path as string),
    enabled: path !== null,
    ...options,
  });
}

/** A mutation that refreshes every Chat query when it is done. */
export function useChatMutation<V, R = unknown>(run: (chat: ReturnType<typeof useChat>, v: V) => Promise<R>) {
  const chat = useChat();
  const qc = useQueryClient();
  return useMutation<R, Error, V>({
    mutationFn: (v) => run(chat, v),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['chat'] }),
  });
}

export function useIsChatAdmin(): boolean {
  const user = useUser();
  return user.role === 'admin';
}

/**
 * Chat's own live stream (`GET /api/stream`, Server-Sent Events over fetch): small notices that tell the page what to
 * re-fetch. Having it open is what makes the person `online`. Reconnects with `Last-Event-ID`.
 */
export function useChatStream(onNotice: (e: { type: string; [k: string]: unknown }) => void) {
  const chat = useChat();
  const qc = useQueryClient();
  const handler = useRef(onNotice);
  handler.current = onNotice;
  useEffect(() => {
    const stop = new AbortController();
    let lastId = '';
    void (async () => {
      let wait = 1000;
      while (!stop.signal.aborted) {
        try {
          const res = await chat.request('/api/stream', {
            headers: { Accept: 'text/event-stream', ...(lastId ? { 'Last-Event-ID': lastId } : {}) },
            signal: stop.signal,
          });
          if (!res.ok || !res.body) throw new Error(String(res.status));
          wait = 1000;
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const parts = buffer.split('\n\n');
            buffer = parts.pop() ?? '';
            for (const part of parts) {
              const id = part.split('\n').find((l) => l.startsWith('id:'));
              const data = part.split('\n').find((l) => l.startsWith('data:'));
              if (id) lastId = id.slice(3).trim();
              if (!data) continue;
              const event = JSON.parse(data.slice(5));
              if (event.type === 'stream.reset') void qc.invalidateQueries();
              else void qc.invalidateQueries({ queryKey: ['chat'] });
              handler.current(event);
            }
          }
        } catch {
          if (stop.signal.aborted) return;
        }
        await new Promise((r) => setTimeout(r, wait));
        wait = Math.min(wait * 2, 30_000);
      }
    })();
    return () => stop.abort();
  }, [chat, qc]);
}

/** Presence of a few people, refreshed with the stream. */
export function usePresence(userIds: string[]) {
  const key = [...new Set(userIds)].sort().slice(0, 100);
  const { data } = useChatQuery<Array<{ userId: string; presence: string; text?: string | null }>>(
    ['presence', ...key],
    key.length ? `/api/presence?userIds=${key.map(encodeURIComponent).join(',')}` : null,
  );
  return useCallback((id: string) => data?.find((p) => p.userId === id), [data]);
}

export function useNow(everyMs = 30_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}
