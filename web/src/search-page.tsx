import { useDirectory, useUser } from '@tunako/react';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useChatQuery } from './chat-api';
import type { ChatMessage } from './e2ee/client';
import { useE2ee } from './e2ee-context';
import { dayOf, timeOf } from './parts';
import { Sidebar } from './sidebar';
import type { Channel, Message } from './types';

interface Hit {
  message: Message;
  channelId: string;
  channelName: string;
  highlight?: string;
}

/** Search in the channels (the server answers, within the caller's rights) and in the encrypted conversations (this device answers). */
export function SearchPage() {
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  const [draft, setDraft] = useState(q);
  const { nameOf, people } = useDirectory();
  const me = useUser();
  const { client, version } = useE2ee();
  const channels = useChatQuery<Channel[]>(['channels'], '/api/channels');
  const [authorId, setAuthorId] = useState('');
  const [channelId, setChannelId] = useState('');
  const [hasFile, setHasFile] = useState(false);
  const [from, setFrom] = useState('');
  const hits = useChatQuery<{ items: Hit[] }>(
    ['search', q, authorId, channelId, hasFile, from],
    q
      ? `/api/search/messages?q=${encodeURIComponent(q)}&limit=50${authorId ? `&authorId=${authorId}` : ''}${channelId ? `&channelId=${channelId}` : ''}${hasFile ? '&hasFile=true' : ''}${from ? `&from=${new Date(from).toISOString()}` : ''}`
      : null,
  );
  const [local, setLocal] = useState<ChatMessage[]>([]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` says the local history changed
  useEffect(() => {
    if (client?.enrolled && q) void client.search(q).then(setLocal);
    else setLocal([]);
  }, [client, q, version]);

  return (
    <div className="ch-main">
      <Sidebar />
      <div className="ch-page" style={{ maxWidth: 1200 }}>
        <h1>Recherche</h1>
        <form
          aria-label="Recherche"
          onSubmit={(e) => {
            e.preventDefault();
            setParams(draft ? { q: draft } : {});
          }}
          className="ch-row"
        >
          <label className="tk-sr-only" htmlFor="ch-q">
            Rechercher dans les messages
          </label>
          <input
            id="ch-q"
            className="tk-input"
            type="search"
            style={{ flex: 1 }}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Mots, auteur, canal…"
          />
          <button type="submit" className="tk-btn tk-btn--primary">
            Rechercher
          </button>
        </form>
        <div className="ch-search" style={{ marginTop: 24 }}>
          <aside aria-label="Filtres">
            <div className="ch-field">
              <label htmlFor="ch-f-author">Auteur</label>
              <select
                id="ch-f-author"
                className="tk-input"
                value={authorId}
                onChange={(e) => setAuthorId(e.target.value)}
              >
                <option value="">Tous</option>
                {people.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="ch-field">
              <label htmlFor="ch-f-channel">Canal</label>
              <select
                id="ch-f-channel"
                className="tk-input"
                value={channelId}
                onChange={(e) => setChannelId(e.target.value)}
              >
                <option value="">Tous</option>
                {(channels.data ?? [])
                  .filter((c) => c.kind !== 'system')
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      #{c.name}
                    </option>
                  ))}
              </select>
            </div>
            <div className="ch-field">
              <label htmlFor="ch-f-from">Depuis le</label>
              <input
                id="ch-f-from"
                className="tk-input"
                type="date"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
              />
            </div>
            <label className="ch-row">
              <input type="checkbox" checked={hasFile} onChange={(e) => setHasFile(e.target.checked)} /> A un
              fichier
            </label>
          </aside>
          <div>
            {!q ? <p className="ch-empty">Saisissez des mots à chercher.</p> : null}
            {q ? <h2 style={{ marginTop: 0 }}>Canaux ({hits.data?.items.length ?? 0})</h2> : null}
            {(hits.data?.items ?? []).map((h) => (
              <div key={h.message.id} className="ch-hit">
                <Link to={`/c/${h.channelId}`}>#{h.channelName}</Link> ·{' '}
                <strong>{nameOf(h.message.authorId)}</strong> ·{' '}
                <time dateTime={h.message.createdAt}>
                  {dayOf(h.message.createdAt)}, {timeOf(h.message.createdAt)}
                </time>
                <Highlight html={h.highlight ?? ''} nameOf={nameOf} />
              </div>
            ))}
            {q && (hits.data?.items.length ?? 0) === 0 ? (
              <p className="ch-empty">Aucun résultat dans les canaux.</p>
            ) : null}
            {q ? <h2>Messages directs, sur cet appareil ({local.length})</h2> : null}
            {q ? (
              <p className="tk-muted">
                Les messages chiffrés ne sont pas dans la recherche du serveur, ni dans celle de Home :
                seulement dans l'historique de cet appareil.
              </p>
            ) : null}
            {local.map((m) => (
              <div key={`${m.conversationId}-${m.id}`} className="ch-hit">
                <Link to={`/dm/${m.conversationId}`}>Message direct</Link> ·{' '}
                <strong>{m.senderId === me.id ? 'Vous' : nameOf(m.senderId)}</strong> ·{' '}
                <time dateTime={m.at}>{dayOf(m.at)}</time>
                <div>{m.text}</div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' };
const decode = (s: string, nameOf: (id: string) => string) =>
  s
    .replace(/&(amp|lt|gt|quot);/g, (m) => ENTITIES[m])
    .replace(/<@([A-Za-z0-9_.-]+)>/g, (_m, id: string) => `@${nameOf(id)}`);

/** The server's highlight is escaped text with `<mark>` around the matches: rebuilt as elements, never injected as HTML. */
function Highlight({ html, nameOf }: { html: string; nameOf: (id: string) => string }) {
  const parts = html.split(/(<mark>.*?<\/mark>)/);
  return (
    <div>
      {parts.map((p, i) =>
        p.startsWith('<mark>') ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one text, rendered once
          <mark key={`m${i}`}>{decode(p.slice(6, -7), nameOf)}</mark>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one text, rendered once
          <span key={`t${i}`}>{decode(p, nameOf)}</span>
        ),
      )}
    </div>
  );
}
