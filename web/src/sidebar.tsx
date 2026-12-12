import { useDirectory, useUser } from '@tunako/react';
import { useState } from 'react';
import { Link, NavLink } from 'react-router';
import { useChatQuery, usePresence } from './chat-api';
import { Avatar } from './parts';
import type { Channel } from './types';

interface Conversation {
  id: string;
  kind: 'dm' | 'group';
  participantIds: string[];
  unreadCount: number;
  pending?: boolean;
}

/** The left column: channels, direct messages, and the "Tunako" channel where the other apps write. */
export function Sidebar() {
  const me = useUser();
  const { nameOf } = useDirectory();
  const [filter, setFilter] = useState('');
  const channels = useChatQuery<Channel[]>(['channels'], '/api/channels');
  const conversations = useChatQuery<Conversation[]>(['conversations'], '/api/conversations');
  const others = (c: Conversation) => c.participantIds.filter((p) => p !== me.id);
  const presence = usePresence((conversations.data ?? []).flatMap(others));
  const match = (name: string) => name.toLowerCase().includes(filter.toLowerCase());

  const chans = (channels.data ?? []).filter((c) => c.kind !== 'system' && match(c.name));
  const system = (channels.data ?? []).find((c) => c.kind === 'system');
  const dms = (conversations.data ?? []).filter((c) => match(others(c).map(nameOf).join(', ')));

  return (
    <aside className="ch-side" aria-label="Conversations">
      <div>
        <label className="tk-sr-only" htmlFor="ch-filter">
          Aller à une conversation
        </label>
        <input
          id="ch-filter"
          className="tk-input"
          type="search"
          placeholder="Aller à une conversation"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>
      <section aria-labelledby="ch-h-channels">
        <h2 id="ch-h-channels">Canaux</h2>
        <ul>
          {chans.map((c) => (
            <li key={c.id}>
              <NavLink
                to={`/c/${c.id}`}
                className={`ch-side__item${c.unreadCount ? ' ch-side__item--unread' : ''}`}
              >
                <span className="ch-side__hash" aria-hidden="true">
                  {c.kind === 'private' ? '🔒' : '#'}
                </span>
                <span className="ch-side__name">{c.name}</span>
                {c.mentionCount ? (
                  <span className="ch-badge ch-badge--mention" title="Mentions">
                    @{c.mentionCount}
                  </span>
                ) : null}
                {c.unreadCount ? (
                  <span className="ch-badge">
                    <span className="tk-sr-only">{c.unreadCount} non lus </span>
                    <span aria-hidden="true">{c.unreadCount}</span>
                  </span>
                ) : null}
              </NavLink>
            </li>
          ))}
          <li>
            <Link className="ch-side__item" to="/directory">
              <span className="ch-side__hash" aria-hidden="true">
                ＋
              </span>{' '}
              Parcourir les canaux
            </Link>
          </li>
        </ul>
      </section>
      <section aria-labelledby="ch-h-dm">
        <h2 id="ch-h-dm">Messages directs</h2>
        <ul>
          {dms.map((c) => {
            const names = others(c).map(nameOf);
            const first = others(c)[0];
            return (
              <li key={c.id}>
                <NavLink
                  to={`/dm/${c.id}`}
                  className={`ch-side__item${c.unreadCount ? ' ch-side__item--unread' : ''}`}
                >
                  <Avatar
                    small
                    name={names[0] ?? '?'}
                    presence={c.kind === 'dm' ? presence(first)?.presence : undefined}
                  />
                  <span className="ch-side__name">{names.join(', ')}</span>
                  {c.unreadCount ? (
                    <span className="ch-badge">
                      <span className="tk-sr-only">{c.unreadCount} non lus </span>
                      <span aria-hidden="true">{c.unreadCount}</span>
                    </span>
                  ) : null}
                </NavLink>
              </li>
            );
          })}
          <li>
            <Link className="ch-side__item" to="/dm/new">
              <span className="ch-side__hash" aria-hidden="true">
                ＋
              </span>{' '}
              Nouveau message
            </Link>
          </li>
        </ul>
      </section>
      {system ? (
        <section aria-labelledby="ch-h-apps">
          <h2 id="ch-h-apps">Applis</h2>
          <ul>
            <li>
              <NavLink
                to={`/c/${system.id}`}
                className={`ch-side__item${system.unreadCount ? ' ch-side__item--unread' : ''}`}
              >
                <span className="ch-side__name">
                  Tunako<span className="ch-side__sub">Notifications des applis</span>
                </span>
                {system.unreadCount ? <span className="ch-badge">{system.unreadCount}</span> : null}
              </NavLink>
            </li>
          </ul>
        </section>
      ) : null}
    </aside>
  );
}
