import { LiveKitRoom, RoomAudioRenderer, VideoConference } from '@livekit/components-react';
import '@livekit/components-styles';
import { useDirectory, useUser } from '@tunako/react';
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useChat, useChatMutation, useChatQuery, useNow } from './chat-api';
import type { Call, CallJoin } from './types';

/** The call room, for a member: Chat signs the LiveKit token, LiveKit carries the media (self-hosted, no third party). */
export function CallPage() {
  const { id = '' } = useParams();
  const chat = useChat();
  const nav = useNavigate();
  const me = useUser();
  const { nameOf } = useDirectory();
  const [join, setJoin] = useState<CallJoin | null>(null);
  const [error, setError] = useState('');
  const [link, setLink] = useState('');
  const call = useChatQuery<Call>(['call', id], `/api/calls/${id}`, { refetchInterval: 5000 });
  const guestLink = useChatMutation<void, { url: string }>((c) => c.post(`/api/calls/${id}/guest-link`, {}));
  const end = useChatMutation<void>((c) => c.post(`/api/calls/${id}/end`, {}));
  const now = useNow(1000);

  useEffect(() => {
    chat.post<CallJoin>(`/api/calls/${id}/join`, {}).then(setJoin, (e: { body?: { error?: string } }) => {
      const code = e.body?.error;
      setError(
        code === 'call-full'
          ? "L'appel est complet."
          : code === 'call-ended'
            ? "L'appel est terminé."
            : 'Vous ne pouvez pas rejoindre cet appel.',
      );
    });
  }, [chat, id]);

  const started = call.data ? new Date(call.data.startedAt).getTime() : now;
  const elapsed = Math.max(0, Math.floor((now - started) / 1000));
  const isHost = call.data?.startedBy === me.id;
  const present = (call.data?.participants ?? []).filter((p) => !p.leftAt);

  return (
    <div className="ch-call">
      <header className="ch-call__head">
        <h1>Appel · {call.data?.title ?? '…'}</h1>
        {call.data?.endedAt ? (
          <span className="ch-tag">Terminé</span>
        ) : (
          <span className="ch-pill">En cours</span>
        )}
        <span>
          Durée {String(Math.floor(elapsed / 60)).padStart(2, '0')}:{String(elapsed % 60).padStart(2, '0')}
        </span>
        {isHost ? (
          <>
            <button
              type="button"
              className="tk-btn tk-btn--small"
              onClick={() => guestLink.mutate(undefined, { onSuccess: (l) => setLink(l.url) })}
            >
              Inviter un externe
            </button>
            <button
              type="button"
              className="tk-btn tk-btn--small"
              onClick={() => end.mutate(undefined, { onSuccess: () => nav('/') })}
            >
              Terminer pour tous
            </button>
          </>
        ) : null}
        <span className="ch-call__note">Moteur d'appel auto-hébergé : aucun flux ne part chez un tiers</span>
      </header>
      {link ? (
        <div className="ch-banner" role="status">
          <span>
            Lien pour les personnes extérieures, valable jusqu'à la fin de l'appel et au plus 24 h :{' '}
            <code>{link}</code>
          </span>
          <button
            type="button"
            className="tk-btn tk-btn--small"
            onClick={() => void navigator.clipboard.writeText(link)}
          >
            Copier
          </button>
        </div>
      ) : null}
      <div className="ch-call__body">
        {error ? (
          <p role="alert" style={{ padding: 32 }}>
            {error}
          </p>
        ) : null}
        {join ? (
          <LiveKitRoom
            serverUrl={join.url}
            token={join.token}
            connect
            audio
            video
            data-lk-theme="default"
            onDisconnected={() => nav('/')}
          >
            <VideoConference />
            <RoomAudioRenderer />
          </LiveKitRoom>
        ) : error ? null : (
          <p style={{ padding: 32 }} aria-busy="true">
            Connexion à l'appel…
          </p>
        )}
        <aside className="ch-call__people" aria-label="Participants">
          <h2>Participants ({present.length})</h2>
          <ul>
            {present.map((p) => (
              <li key={`${p.name}-${p.joinedAt}`}>
                <span className="ch-avatar ch-avatar--small" aria-hidden="true">
                  {p.name.slice(0, 2).toUpperCase()}
                </span>
                <span>
                  {p.userId ? nameOf(p.userId) : p.name}
                  {p.userId === me.id ? ' (vous)' : ''}
                </span>
                {p.guest ? <span className="ch-tag">Invité</span> : null}
              </li>
            ))}
          </ul>
        </aside>
      </div>
    </div>
  );
}

/** What an external guest sees: no sign-in, a name, then the room. Nothing of the organization but the call. */
export function GuestCall({ token }: { token: string }) {
  const [info, setInfo] = useState<{ title: string; organizerName: string; present: string[] } | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'gone' | 'unknown' | 'error'>('loading');
  const [name, setName] = useState('');
  const [join, setJoin] = useState<CallJoin | null>(null);
  const [full, setFull] = useState(false);

  useEffect(() => {
    fetch(`/api/public/calls/${encodeURIComponent(token)}`).then(
      async (r) => {
        if (r.status === 200) {
          setInfo(await r.json());
          setState('ready');
        } else setState(r.status === 410 ? 'gone' : r.status === 404 ? 'unknown' : 'error');
      },
      () => setState('error'),
    );
  }, [token]);

  const enter = async () => {
    const r = await fetch(`/api/public/calls/${encodeURIComponent(token)}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (r.status === 200) setJoin(await r.json());
    else if (r.status === 409) setFull(true);
    else setState(r.status === 410 ? 'gone' : 'unknown');
  };

  if (join) {
    return (
      <div className="ch-call">
        <LiveKitRoom
          serverUrl={join.url}
          token={join.token}
          connect
          audio
          video
          data-lk-theme="default"
          onDisconnected={() => setJoin(null)}
          style={{ flex: 1 }}
        >
          <VideoConference />
          <RoomAudioRenderer />
        </LiveKitRoom>
      </div>
    );
  }
  return (
    <main className="ch-guest">
      <div className="ch-guest__box">
        <h1 style={{ fontSize: 24 }}>Rejoindre un appel</h1>
        {state === 'loading' ? <p aria-busy="true">Un instant…</p> : null}
        {state === 'gone' ? <p role="alert">Cet appel est terminé, ou son lien a expiré.</p> : null}
        {state === 'unknown' ? <p role="alert">Ce lien n'est pas valable ou a été retiré.</p> : null}
        {state === 'error' ? (
          <p role="alert">Le service est indisponible. Réessayez dans un instant.</p>
        ) : null}
        {state === 'ready' && info ? (
          <>
            <p>
              <strong>{info.title}</strong>, organisé par {info.organizerName}.
            </p>
            {info.present.length > 0 ? (
              <p className="tk-muted">Déjà dans l'appel : {info.present.join(', ')}.</p>
            ) : null}
            <div className="ch-field">
              <label htmlFor="ch-guest-name">Votre nom</label>
              <input
                id="ch-guest-name"
                className="tk-input"
                value={name}
                maxLength={80}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <p className="tk-muted">
              Votre navigateur vous demandera l'accès au micro et à la caméra. Vous n'avez accès qu'à cet
              appel : ni conversations, ni fichiers de l'organisation.
            </p>
            <button
              type="button"
              className="tk-btn tk-btn--primary"
              disabled={!name.trim()}
              onClick={() => void enter()}
            >
              Rejoindre
            </button>
            {full ? <p role="alert">L'appel est complet.</p> : null}
          </>
        ) : null}
      </div>
    </main>
  );
}
