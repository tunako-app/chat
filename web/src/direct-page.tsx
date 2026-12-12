import { extractUrns, RefCard, useConfig, useDirectory, useUser } from '@tunako/react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useChatMutation, useChatQuery, usePresence } from './chat-api';
import type { ChatMessage } from './e2ee/client';
import { useE2ee } from './e2ee-context';
import { Avatar, Composer, Dialog, dayOf, MessageItem } from './parts';
import { Sidebar } from './sidebar';
import type { Call, Message } from './types';

interface Conversation {
  id: string;
  kind: 'dm' | 'group';
  participantIds: string[];
  unreadCount: number;
  lastSeq: number;
  readSeq: number;
}

/** The first thing a person sees before their first encrypted conversation: this device has no keys yet. */
function SetUp() {
  const { enrol, client } = useE2ee();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const start = async () => {
    setBusy(true);
    try {
      await enrol(
        `${navigator.platform || 'Navigateur'}, ${navigator.userAgent.includes('Firefox') ? 'Firefox' : 'navigateur'}`,
      );
    } catch {
      setError("L'activation a échoué. Réessayez dans un instant.");
      setBusy(false);
    }
  };
  return (
    <div className="ch-page">
      <h1>Activer les messages chiffrés</h1>
      <p className="ch-lead">
        Les messages directs et les groupes sont chiffrés de bout en bout : seuls les appareils des
        participants peuvent les lire. Le serveur et les administrateurs ne le peuvent pas, et ne peuvent pas
        non plus retrouver une clé perdue.
      </p>
      <ul>
        <li>Chaque appareil a sa propre clé, que vous pouvez révoquer dans les réglages.</li>
        <li>
          Une clé de récupération vous sera montrée une seule fois : elle seule permet de retrouver
          l'historique sur un nouvel appareil.
        </li>
        <li>
          Les fichiers restent dans Drive, sous les droits de Drive : ils ne sont pas chiffrés de bout en
          bout.
        </li>
        <li>La recherche dans ces messages se fait sur cet appareil, dans l'historique qu'il contient.</li>
      </ul>
      <button
        type="button"
        className="tk-btn tk-btn--primary"
        disabled={busy || !client}
        onClick={() => void start()}
      >
        Activer sur cet appareil
      </button>
      {error ? (
        <p className="tk-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** The recovery key, shown once right after enrolment, on top of whatever page the person is on. */
export function RecoveryKeyDialog() {
  const { recoveryKey, dismissRecoveryKey } = useE2ee();
  if (!recoveryKey) return null;
  return (
    <Dialog title="Votre clé de récupération" onClose={dismissRecoveryKey}>
      <p>
        Notez-la maintenant : elle ne sera plus affichée. Elle seule permet de retrouver l'historique chiffré
        sur un nouvel appareil. Personne ne peut la retrouver pour vous, ni Chat, ni l'administrateur.
      </p>
      <p className="ch-safety" style={{ gridTemplateColumns: '1fr' }} data-testid="recovery-key">
        {recoveryKey}
      </p>
      <p>
        <button type="button" className="tk-btn tk-btn--primary" onClick={dismissRecoveryKey}>
          J'ai noté ma clé
        </button>
      </p>
    </Dialog>
  );
}

/** A direct message or a group: everything on this screen was decrypted on this device. */
export function DirectPage() {
  const { id = '' } = useParams();
  const { client, enrolled, version, sync } = useE2ee();
  const me = useUser();
  const nav = useNavigate();
  const config = useConfig();
  const { nameOf } = useDirectory();
  const conv = useChatQuery<Conversation>(['conversation', id], enrolled ? `/api/conversations/${id}` : null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const others = (conv.data?.participantIds ?? []).filter((p) => p !== me.id);
  const presence = usePresence(others);
  const [verify, setVerify] = useState<string[] | null>(null);
  const call = useChatMutation<void, Call>((c) => c.post('/api/calls', { conversationId: id }));

  const load = useCallback(async () => {
    if (client?.enrolled) setMessages(await client.messages(id));
  }, [client, id]);
  useEffect(() => {
    void version; // the local history changed
    void load();
  }, [load, version]);
  useEffect(() => {
    if (!client?.enrolled || !conv.data) return;
    void client.reconcile(id).catch(() => undefined);
    if (conv.data.unreadCount > 0) void client.markRead(id);
  }, [client, id, conv.data]);
  const only = others.length === 1 ? others[0] : null;
  useEffect(() => {
    if (client?.enrolled && only) {
      void client
        .safetyNumberWith(only)
        .then(setVerify)
        .catch(() => undefined);
    }
  }, [client, only]);

  const verifiedKey = `chat-verified:${me.id}:${others[0] ?? ''}:${verify?.join('') ?? ''}`;
  const [verified, setVerified] = useState(false);
  useEffect(() => setVerified(localStorage.getItem(verifiedKey) === '1'), [verifiedKey]);

  const urnCtx = useMemo(() => ({ org: config.org, apps: config.apps }), [config]);
  if (!enrolled)
    return (
      <div className="ch-main">
        <Sidebar />
        <SetUp />
      </div>
    );
  const title = others.map(nameOf).join(', ') || '…';
  const first = others[0];
  let lastDay = '';

  const asMessage = (m: ChatMessage): Message => ({
    id: m.id,
    urn: '',
    channelId: id,
    authorId: m.senderId,
    text: m.text,
    kind: 'user',
    createdAt: m.at,
    editedAt: m.editedAt ?? null,
    deleted: m.deleted,
    reactions: Object.entries(m.reactions).map(([emoji, users]) => ({
      emoji,
      count: users.length,
      mine: users.includes(me.id),
      userIds: users,
    })),
    refs: [], // cards of a conversation are built below, on this device
  });

  return (
    <div
      className="ch-main ch-main--thread"
      data-list="false"
      style={{ gridTemplateColumns: '280px minmax(0,1fr) 320px' }}
    >
      <Sidebar />
      <section className="ch-pane" aria-label={title}>
        <header className="ch-pane__head" style={{ paddingBottom: 12 }}>
          <div className="ch-pane__title">
            <Avatar
              name={others.map(nameOf)[0] ?? '?'}
              presence={conv.data?.kind === 'dm' ? presence(first)?.presence : undefined}
            />
            <div>
              <h1>{title}</h1>
              <p>
                {conv.data?.kind === 'dm'
                  ? presence(first)?.presence === 'online'
                    ? 'En ligne'
                    : 'Hors ligne'
                  : `${conv.data?.participantIds.length ?? 0} personnes`}
                {presence(first)?.text ? ` · « ${presence(first)?.text} »` : ''}
              </p>
            </div>
            <div className="ch-pane__tools">
              <span className="ch-pill">🔒 Chiffré de bout en bout</span>
              <button
                type="button"
                className="tk-btn"
                onClick={() => call.mutate(undefined, { onSuccess: (c) => nav(`/calls/${c.id}`) })}
              >
                Appeler
              </button>
            </div>
          </div>
        </header>
        <div className="ch-banner" role="note">
          <span aria-hidden="true">🔒</span>
          <span>
            Les messages de cette conversation sont chiffrés sur vos appareils. Le serveur et les
            administrateurs ne peuvent pas les lire, et la recherche du serveur ne les voit pas.{' '}
            <strong>Les fichiers restent dans Drive, sous les droits Drive.</strong>
          </span>
        </div>
        <div className="ch-scroll">
          {messages.length === 0 ? (
            <p className="ch-empty">Aucun message sur cet appareil pour l'instant.</p>
          ) : null}
          {messages.map((m) => {
            const day = dayOf(m.at);
            const showDay = day !== lastDay;
            lastDay = day;
            const urns = m.deleted ? [] : extractUrns(m.text, urnCtx);
            return (
              <div key={m.id}>
                {showDay ? <div className="ch-day">{day}</div> : null}
                <MessageItem
                  m={asMessage(m)}
                  mine={m.senderId === me.id}
                  canModerate={false}
                  canPost
                  inThread
                  onReact={(x, emoji, on) => void client?.react(id, x.id, emoji, on).then(sync)}
                  onEdit={(x, text) => void client?.edit(id, x.id, text).then(sync)}
                  onDelete={(x) => void client?.remove(id, x.id).then(sync)}
                />
                {urns.length > 0 ? (
                  <div className="ch-cards" style={{ marginLeft: 52 }}>
                    {urns.map((u) => (
                      <RefCard key={u} urn={u} />
                    ))}
                    <small className="tk-muted">
                      Carte construite sur votre appareil : le serveur n'a pas lu le message.
                    </small>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
        <Composer
          placeholder={`Écrire à ${title} (chiffré de bout en bout)`}
          onSend={async (text) => {
            await client?.sendText(id, text);
            await sync();
          }}
          hint="Chiffré de bout en bout : les destinataires seuls peuvent lire. Recherche locale, sur l'historique de cet appareil."
        />
      </section>
      <aside className="ch-thread" aria-label="Profil et vérification">
        <div className="ch-profile">
          <div className="ch-row">
            <Avatar name={title} />
            <div>
              <strong>{title}</strong>
            </div>
          </div>
          <dl>
            <dt>Présence</dt>
            <dd>{presence(first)?.presence === 'online' ? 'En ligne' : 'Hors ligne'}</dd>
            {presence(first)?.text ? (
              <>
                <dt>Statut</dt>
                <dd>{presence(first)?.text}</dd>
              </>
            ) : null}
          </dl>
          {first && config.enabled.includes('people') ? (
            <a href={`${config.apps.people}/r/urn:tunako:${config.org}:people:employee:${first}`}>
              Voir la fiche dans People
            </a>
          ) : null}
        </div>
        {others.length === 1 && verify ? (
          <div className="ch-profile">
            <div className="ch-row" style={{ justifyContent: 'space-between' }}>
              <h2 style={{ margin: 0, fontSize: 13, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Vérifier l'identité
              </h2>
              <span className={verified ? 'ch-pill' : 'ch-tag'}>{verified ? 'Vérifié' : 'Non vérifié'}</span>
            </div>
            <div className="ch-safety" style={{ marginTop: 8 }}>
              {verify
                .map((g, i) => ({ g, id: `${i}-${g}` }))
                .map((x) => (
                  <span key={x.id}>{x.g}</span>
                ))}
            </div>
            <p className="tk-muted">
              Comparez ce code avec celui affiché sur l'appareil de {nameOf(first)}, en personne ou par
              téléphone. S'il est identique, personne ne s'est glissé dans la conversation. Il change si l'un
              de vous enrôle un nouvel appareil.
            </p>
            <button
              type="button"
              className="tk-btn tk-btn--primary"
              onClick={() => {
                localStorage.setItem(verifiedKey, '1');
                setVerified(true);
              }}
            >
              Marquer comme vérifié
            </button>
          </div>
        ) : null}
        <p className="tk-muted" style={{ padding: '0 20px' }}>
          Les droits Drive s'appliquent à chaque fichier.{' '}
          <Link to="/settings">Mes appareils et ma clé de récupération</Link>
        </p>
      </aside>
    </div>
  );
}

/** Start a direct message (one person) or a group (up to seven others). */
export function NewMessage() {
  const { people } = useDirectory();
  const me = useUser();
  const { client, enrolled } = useE2ee();
  const nav = useNavigate();
  const [picked, setPicked] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState('');
  const shown = people.filter((p) => p.id !== me.id && p.name.toLowerCase().includes(q.toLowerCase()));
  if (!enrolled)
    return (
      <div className="ch-main">
        <Sidebar />
        <SetUp />
      </div>
    );
  const go = async () => {
    setBusy(true);
    setError('');
    try {
      nav(`/dm/${await (client as NonNullable<typeof client>).createConversation(picked)}`);
    } catch (e) {
      const body = (e as { body?: { missing?: string[] } }).body;
      setError(
        body?.missing
          ? `Pas encore de chiffrement pour : ${body.missing.join(', ')}. Ces personnes doivent d'abord ouvrir Chat.`
          : "La conversation n'a pas pu être créée.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="ch-main">
      <Sidebar />
      <div className="ch-page">
        <h1>Nouveau message</h1>
        <p className="ch-lead">
          Une personne pour un message direct, jusqu'à sept pour un groupe. Les messages sont chiffrés de bout
          en bout.
        </p>
        <div className="ch-field">
          <label htmlFor="ch-new-q">Chercher une personne</label>
          <input id="ch-new-q" className="tk-input" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <ul style={{ listStyle: 'none', padding: 0 }}>
          {shown.map((p) => (
            <li key={p.id}>
              <label className="ch-row" style={{ padding: '6px 0' }}>
                <input
                  type="checkbox"
                  checked={picked.includes(p.id)}
                  disabled={!picked.includes(p.id) && picked.length >= 7}
                  onChange={(e) =>
                    setPicked((l) => (e.target.checked ? [...l, p.id] : l.filter((x) => x !== p.id)))
                  }
                />
                <Avatar small name={p.name} /> {p.name}
              </label>
            </li>
          ))}
        </ul>
        <button
          type="button"
          className="tk-btn tk-btn--primary"
          disabled={busy || picked.length === 0}
          onClick={() => void go()}
        >
          Commencer
        </button>
        {error ? (
          <p className="tk-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}
