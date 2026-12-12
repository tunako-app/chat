import { useDirectory } from '@tunako/react';
import { useState } from 'react';
import { Link } from 'react-router';
import { useChatMutation, useChatQuery } from './chat-api';
import { dayOf, timeOf } from './parts';
import { Sidebar } from './sidebar';
import type { Message } from './types';

interface ThreadItem {
  root: Message;
  channelId: string;
  replyCount: number;
  unreadReplies: number;
  lastReply?: Message | null;
}
interface MentionItem {
  message: Message;
  channelId: string;
  handled: boolean;
  waitingSince: string;
}

/** "Mes fils et mentions": what waits for the person. */
export function ThreadsPage() {
  const { nameOf } = useDirectory();
  const [unread, setUnread] = useState(false);
  const threads = useChatQuery<{ items: ThreadItem[] }>(
    ['my-threads', unread],
    `/api/my/threads?limit=50${unread ? '&unread=true' : ''}`,
  );
  const mentions = useChatQuery<{ items: MentionItem[] }>(['my-mentions'], '/api/my/mentions?limit=50');
  const handled = useChatMutation<string>((c, id) => c.put(`/api/my/mentions/${id}/handled`, {}));
  return (
    <div className="ch-main">
      <Sidebar />
      <div className="ch-page">
        <h1>Mes fils et mentions</h1>
        <h2>Mentions à traiter ({mentions.data?.items.length ?? 0})</h2>
        {(mentions.data?.items ?? []).length === 0 ? (
          <p className="ch-empty">Aucune mention en attente.</p>
        ) : null}
        {(mentions.data?.items ?? []).map((m) => (
          <div key={m.message.id} className="ch-card">
            <strong>{nameOf(m.message.authorId)}</strong>{' '}
            <span className="tk-muted">
              dans <Link to={`/c/${m.channelId}`}>ce canal</Link> · {dayOf(m.message.createdAt)},{' '}
              {timeOf(m.message.createdAt)}
            </span>
            <p>{m.message.text}</p>
            <div className="ch-row">
              <Link
                className="tk-btn tk-btn--primary"
                to={`/c/${m.channelId}${m.message.threadOf ? `/t/${m.message.threadOf}` : `/t/${m.message.id}`}`}
              >
                Répondre
              </Link>
              <button type="button" className="tk-btn" onClick={() => handled.mutate(m.message.id)}>
                Marquer comme traité
              </button>
            </div>
          </div>
        ))}
        <div className="ch-row" style={{ justifyContent: 'space-between' }}>
          <h2>Mes fils</h2>
          <label className="ch-row">
            <input type="checkbox" checked={unread} onChange={(e) => setUnread(e.target.checked)} /> Seulement
            les nouveautés
          </label>
        </div>
        {(threads.data?.items ?? []).length === 0 ? (
          <p className="ch-empty">Aucun fil pour l'instant.</p>
        ) : null}
        {(threads.data?.items ?? []).map((t) => (
          <Link
            key={t.root.id}
            to={`/c/${t.channelId}/t/${t.root.id}`}
            className="ch-card"
            style={{ display: 'block', color: 'inherit', textDecoration: 'none' }}
          >
            <strong>{nameOf(t.root.authorId)}</strong>{' '}
            <span className="tk-muted">
              {t.replyCount} réponses{t.unreadReplies ? ` · ${t.unreadReplies} non lues` : ''}
            </span>
            <p style={{ margin: '4px 0 0' }}>{t.root.text}</p>
            {t.lastReply ? (
              <p className="tk-muted" style={{ margin: '4px 0 0' }}>
                Dernière réponse de {nameOf(t.lastReply.authorId)} : {t.lastReply.text}
              </p>
            ) : null}
          </Link>
        ))}
      </div>
    </div>
  );
}
