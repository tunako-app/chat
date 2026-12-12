import { RefCard, useApi, useApps, useDirectory, useUser } from '@tunako/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useChat, useChatMutation, useChatQuery } from './chat-api';
import { Avatar, Composer, Dialog, dayOf, MessageItem } from './parts';
import { Sidebar } from './sidebar';
import type { Call, Channel, ChannelMember, Guest, Level, Message, MessagePage } from './types';

/** A multipart body with a hand-made boundary: the kit's `request` always labels a body as JSON. TODO(platform): `Api.upload`. */
function multipart(fields: Record<string, string>, file: File) {
  const boundary = `----tunako${Math.random().toString(36).slice(2)}`;
  const parts: BlobPart[] = [];
  for (const [k, v] of Object.entries(fields))
    parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`);
  parts.push(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name.replace(/"/g, '')}"\r\nContent-Type: ${file.type || 'application/octet-stream'}\r\n\r\n`,
    file,
    `\r\n--${boundary}--\r\n`,
  );
  return { body: new Blob(parts), type: `multipart/form-data; boundary=${boundary}` };
}

export function useUploadToDrive(folderUrn: string | null | undefined) {
  const drive = useApi('drive');
  const { isEnabled } = useApps();
  if (!folderUrn || !isEnabled('drive')) return undefined;
  const folderId = folderUrn.split(':').pop() as string;
  return async (file: File): Promise<string> => {
    const { body, type } = multipart({ folderId }, file);
    const res = await drive.request('/api/files/upload', {
      method: 'POST',
      body,
      headers: { 'Content-Type': type },
    });
    if (!res.ok) throw new Error(`Drive a répondu ${res.status}`);
    const made = (await res.json()) as { id: string; urn?: string };
    return made.urn ?? `urn:tunako:${folderUrn.split(':')[2]}:drive:file:${made.id}`;
  };
}

type Tab = 'messages' | 'files' | 'pins';

/** The channel: header, tabs, the stream of messages, the writing box; a thread opens in a panel on the right. */
export function ChannelPage() {
  const { id = '', mid } = useParams();
  const me = useUser();
  const nav = useNavigate();
  const { people } = useDirectory();
  const [tab, setTab] = useState<Tab>('messages');
  const [members, setMembers] = useState(false);
  const channel = useChatQuery<Channel>(['channel', id], `/api/channels/${id}`);
  const page = useChatQuery<MessagePage>(['messages', id], `/api/channels/${id}/messages?limit=100`);
  const roster = useChatQuery<ChannelMember[]>(['members', id], `/api/channels/${id}/members`);
  const pins = useChatQuery<Message[]>(['pins', id], tab === 'pins' ? `/api/channels/${id}/pins` : null);
  const files = useChatQuery<{
    items: Array<{ fileUrn: string; messageId: string; postedBy: string; postedAt: string }>;
  }>(['files', id], tab === 'files' ? `/api/channels/${id}/files` : null);
  const ch = channel.data;
  const upload = useUploadToDrive(ch?.driveFolderUrn);
  const isMember = ch?.joined === true;
  const isOwner = ch?.role === 'owner';
  const readOnly = !ch || ch.kind === 'system' || ch.archived || !isMember;

  const post = useChatMutation<{ text: string; files: string[]; threadOf?: string }, Message>((c, v) =>
    c.post(`/api/channels/${id}/messages`, {
      text: v.text,
      attachments: v.files.map((fileUrn) => ({ fileUrn })),
      threadOf: v.threadOf,
      clientId: crypto.randomUUID(),
    }),
  );
  const react = useChatMutation<{ m: Message; emoji: string; on: boolean }>((c, v) =>
    v.on
      ? c.put(`/api/messages/${v.m.id}/reactions/${encodeURIComponent(v.emoji)}`, {})
      : c.del(`/api/messages/${v.m.id}/reactions/${encodeURIComponent(v.emoji)}`),
  );
  const edit = useChatMutation<{ m: Message; text: string }>((c, v) =>
    c.patch(`/api/messages/${v.m.id}`, { text: v.text }),
  );
  const remove = useChatMutation<Message>((c, m) => c.del(`/api/messages/${m.id}`));
  const pin = useChatMutation<Message>((c, m) =>
    m.pinned ? c.del(`/api/channels/${id}/pins/${m.id}`) : c.put(`/api/channels/${id}/pins/${m.id}`, {}),
  );
  const markUnread = useChatMutation<Message>((c, m) => {
    const items = page.data?.items ?? [];
    const before = items[items.findIndex((x) => x.id === m.id) - 1];
    return c.put(`/api/channels/${id}/read-marker`, { messageId: before?.id ?? null });
  });
  const join = useChatMutation<void>((c) => c.post(`/api/channels/${id}/join`, {}));
  const level = useChatMutation<Level>((c, l) =>
    c.put(`/api/channels/${id}/notification-level`, { level: l }),
  );
  const call = useChatMutation<void, Call>((c) => c.post('/api/calls', { channelId: id }));

  // "Nouveaux messages": where the person stopped reading when they arrived; kept while they read on.
  const [stopAt, setStopAt] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (stopAt === undefined && page.data) setStopAt(page.data.lastReadMessageId ?? null);
  }, [page.data, stopAt]);
  const end = useRef<HTMLDivElement>(null);
  const items = page.data?.items ?? [];
  const lastId = items[items.length - 1]?.id;
  const chat = useChat();
  const unread = (ch?.unreadCount ?? 0) + (ch?.mentionCount ?? 0);
  useEffect(() => {
    if (lastId) end.current?.scrollIntoView({ block: 'end' });
  }, [lastId]);
  // Reading the end of the channel moves the read marker.
  useEffect(() => {
    if (lastId && isMember && unread > 0 && document.visibilityState === 'visible') {
      void chat.put(`/api/channels/${id}/read-marker`, { messageId: lastId });
    }
  }, [lastId, isMember, unread, id, chat]);

  const suggestions = useMemo(
    () => people.filter((p) => p.id !== me.id).map((p) => ({ id: p.id, name: p.name })),
    [people, me.id],
  );
  const root = mid ? items.find((m) => m.id === mid) : undefined;
  const { nameOf } = useDirectory();

  if (channel.error)
    return (
      <div className="ch-main" data-list="false">
        <Sidebar />
        <div className="ch-page">
          <p className="ch-empty" role="alert">
            Ce canal n'existe pas, ou vous n'y avez pas accès.
          </p>
        </div>
      </div>
    );
  if (!ch)
    return (
      <div className="ch-main">
        <Sidebar />
        <div className="ch-page" aria-busy="true" />
      </div>
    );

  let lastDay = '';
  const title = ch.kind === 'system' ? ch.name : `${ch.kind === 'private' ? '🔒 ' : '#'}${ch.name}`;

  return (
    <div className={`ch-main${mid ? ' ch-main--thread' : ''}`} data-list="false">
      <Sidebar />
      <section className="ch-pane" aria-label={title}>
        <header className="ch-pane__head">
          <div className="ch-pane__title">
            <div>
              <h1>{title}</h1>
              {ch.description ? <p>{ch.description}</p> : null}
            </div>
            {ch.kind !== 'system' ? (
              <div className="ch-pane__tools">
                <button type="button" className="tk-btn" onClick={() => setMembers(true)}>
                  {ch.memberCount ?? 0} membres
                </button>
                <button type="button" className="tk-btn ch-hide-phone" onClick={() => setTab('pins')}>
                  {ch.pinCount ?? 0} épinglés
                </button>
                {isMember ? (
                  <select
                    className="tk-input ch-hide-phone"
                    aria-label="Notifications de ce canal"
                    value={ch.notificationLevel ?? 'all'}
                    onChange={(e) => level.mutate(e.target.value as Level)}
                    style={{ width: 'auto' }}
                  >
                    <option value="all">Tout</option>
                    <option value="mentions">Mentions</option>
                    <option value="none">Rien</option>
                  </select>
                ) : null}
                {ch.activeCallUrn ? (
                  <Link className="tk-btn tk-btn--primary" to={`/calls/${ch.activeCallUrn.split(':').pop()}`}>
                    Rejoindre l'appel
                  </Link>
                ) : (
                  <button
                    type="button"
                    className="tk-btn"
                    disabled={ch.archived}
                    onClick={() => call.mutate(undefined, { onSuccess: (c) => nav(`/calls/${c.id}`) })}
                  >
                    Lancer un appel
                  </button>
                )}
              </div>
            ) : null}
          </div>
          {ch.kind !== 'system' ? (
            <div className="ch-tabs" role="tablist" aria-label="Sections du canal">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'messages'}
                onClick={() => setTab('messages')}
              >
                Messages
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'files'}
                onClick={() => setTab('files')}
              >
                Fichiers
              </button>
              <button type="button" role="tab" aria-selected={tab === 'pins'} onClick={() => setTab('pins')}>
                Épingles<small>{ch.pinCount ?? 0}</small>
              </button>
            </div>
          ) : null}
        </header>

        {tab === 'messages' ? (
          <>
            <div className="ch-scroll">
              {page.data?.hasOlder ? (
                <p className="ch-empty">
                  Les messages plus anciens se chargent par la recherche ou en remontant le fil.
                </p>
              ) : null}
              {items.length === 0 ? <p className="ch-empty">Aucun message pour l'instant.</p> : null}
              {items.map((m) => {
                const day = dayOf(m.createdAt);
                const showDay = day !== lastDay;
                lastDay = day;
                const showNew =
                  stopAt !== undefined &&
                  stopAt !== null &&
                  items[items.findIndex((x) => x.id === stopAt) + 1]?.id === m.id &&
                  m.authorId !== me.id;
                return (
                  <div key={m.id}>
                    {showDay ? <div className="ch-day">{day}</div> : null}
                    {showNew ? (
                      <div className="ch-new">
                        <span>Nouveaux messages</span>
                      </div>
                    ) : null}
                    <MessageItem
                      m={m}
                      mine={m.authorId === me.id}
                      canModerate={isOwner}
                      canPost={!readOnly}
                      onThread={(x) => nav(`/c/${id}/t/${x.id}`)}
                      onReact={(x, emoji, on) => react.mutate({ m: x, emoji, on })}
                      onEdit={(x, text) => edit.mutate({ m: x, text })}
                      onDelete={(x) => remove.mutate(x)}
                      onPin={(x) => pin.mutate(x)}
                      onUnread={(x) => markUnread.mutate(x)}
                    />
                  </div>
                );
              })}
              <div ref={end} />
            </div>
            {ch.kind === 'system' ? null : isMember ? (
              <Composer
                placeholder={`Écrire dans #${ch.name}`}
                disabled={readOnly}
                onSend={async (text, f) => {
                  const posted = await post.mutateAsync({ text, files: f });
                  if (posted.suggestAdd?.length) await page.refetch();
                }}
                suggestions={suggestions}
                onUpload={upload}
                hint={ch.archived ? 'Ce canal est archivé : il est en lecture seule.' : undefined}
              />
            ) : (
              <div className="ch-banner ch-banner--warn" role="status" style={{ margin: '0 24px 16px' }}>
                <span>Vous lisez ce canal sans en faire partie.</span>
                {ch.kind === 'public' ? (
                  <button type="button" className="tk-btn tk-btn--primary" onClick={() => join.mutate()}>
                    Rejoindre le canal
                  </button>
                ) : null}
              </div>
            )}
          </>
        ) : null}

        {tab === 'files' ? (
          <div className="ch-scroll">
            {(files.data?.items ?? []).length === 0 ? (
              <p className="ch-empty">Aucun fichier partagé dans ce canal.</p>
            ) : null}
            <div className="ch-cards" style={{ maxWidth: 640 }}>
              {(files.data?.items ?? []).map((f) => (
                <div key={`${f.messageId}-${f.fileUrn}`}>
                  <RefCard urn={f.fileUrn} />
                  <small className="tk-muted">Envoyé par {nameOf(f.postedBy)}</small>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {tab === 'pins' ? (
          <div className="ch-scroll">
            {(pins.data ?? []).length === 0 ? <p className="ch-empty">Aucun message épinglé.</p> : null}
            {(pins.data ?? []).map((m) => (
              <MessageItem
                key={m.id}
                m={m}
                mine={false}
                canModerate={false}
                canPost={false}
                onReact={() => undefined}
                onEdit={() => undefined}
                onDelete={() => undefined}
                onPin={isMember ? (x) => pin.mutate(x) : undefined}
              />
            ))}
          </div>
        ) : null}
      </section>

      {mid && root ? (
        <ThreadPanel
          channelId={id}
          root={root}
          readOnly={readOnly}
          canModerate={isOwner}
          suggestions={suggestions}
        />
      ) : null}
      {members ? (
        <MembersDialog
          channel={ch}
          members={roster.data ?? []}
          canManage={isOwner || (ch.kind === 'public' && isMember)}
          isOwner={isOwner}
          onClose={() => setMembers(false)}
        />
      ) : null}
    </div>
  );
}

function ThreadPanel({
  channelId,
  root,
  readOnly,
  canModerate,
  suggestions,
}: {
  channelId: string;
  root: Message;
  readOnly: boolean;
  canModerate: boolean;
  suggestions: Array<{ id: string; name: string }>;
}) {
  const nav = useNavigate();
  const me = useUser();
  const thread = useChatQuery<{ root: Message; replies: Message[] }>(
    ['thread', root.id],
    `/api/messages/${root.id}/replies`,
  );
  const post = useChatMutation<string, Message>((c, text) =>
    c.post(`/api/channels/${channelId}/messages`, { text, threadOf: root.id, clientId: crypto.randomUUID() }),
  );
  const react = useChatMutation<{ m: Message; emoji: string; on: boolean }>((c, v) =>
    v.on
      ? c.put(`/api/messages/${v.m.id}/reactions/${encodeURIComponent(v.emoji)}`, {})
      : c.del(`/api/messages/${v.m.id}/reactions/${encodeURIComponent(v.emoji)}`),
  );
  const edit = useChatMutation<{ m: Message; text: string }>((c, v) =>
    c.patch(`/api/messages/${v.m.id}`, { text: v.text }),
  );
  const remove = useChatMutation<Message>((c, m) => c.del(`/api/messages/${m.id}`));
  const all = thread.data ? [thread.data.root, ...thread.data.replies] : [root];
  const props = (m: Message) => ({
    m,
    mine: m.authorId === me.id,
    canModerate,
    canPost: !readOnly,
    inThread: true,
    onReact: (x: Message, emoji: string, on: boolean) => react.mutate({ m: x, emoji, on }),
    onEdit: (x: Message, text: string) => edit.mutate({ m: x, text }),
    onDelete: (x: Message) => remove.mutate(x),
  });
  return (
    <aside className="ch-thread" aria-label="Fil de discussion">
      <div className="ch-thread__head">
        <h2>Fil de discussion</h2>
        <button
          type="button"
          className="ch-iconbtn"
          aria-label="Fermer le fil"
          onClick={() => nav(`/c/${channelId}`)}
        >
          ✕
        </button>
      </div>
      <div className="ch-scroll">
        {all.map((m, i) => (
          <div key={m.id}>
            <MessageItem {...props(m)} />
            {i === 0 ? (
              <div className="ch-day">
                {all.length - 1} {all.length - 1 === 1 ? 'réponse' : 'réponses'}
              </div>
            ) : null}
          </div>
        ))}
      </div>
      {readOnly ? null : (
        <Composer
          placeholder="Répondre dans le fil"
          onSend={async (text) => {
            await post.mutateAsync(text);
          }}
          suggestions={suggestions}
          sendLabel="Répondre"
        />
      )}
    </aside>
  );
}

function MembersDialog({
  channel,
  members,
  canManage,
  isOwner,
  onClose,
}: {
  channel: Channel;
  members: ChannelMember[];
  canManage: boolean;
  isOwner: boolean;
  onClose: () => void;
}) {
  const { nameOf, people } = useDirectory();
  const me = useUser();
  const [add, setAdd] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [error, setError] = useState('');
  const guests = useChatQuery<Guest[]>(
    ['guests', channel.id],
    isOwner ? `/api/channels/${channel.id}/guests` : null,
    { retry: false },
  );
  const addMember = useChatMutation<string>((c, userId) =>
    c.post(`/api/channels/${channel.id}/members`, { userIds: [userId] }),
  );
  const remove = useChatMutation<string>((c, userId) =>
    c.del(`/api/channels/${channel.id}/members/${userId}`),
  );
  const role = useChatMutation<{ userId: string; role: 'owner' | 'member' }>((c, v) =>
    c.patch(`/api/channels/${channel.id}/members/${v.userId}`, { role: v.role }),
  );
  const leave = useChatMutation<void>((c) => c.post(`/api/channels/${channel.id}/leave`, {}));
  const invite = useChatMutation<void>((c) =>
    c.post(`/api/channels/${channel.id}/guests`, { email: inviteEmail, name: inviteName, days: 7 }),
  );
  const present = new Set(members.map((m) => m.userId));
  const rename = useChatMutation<{ archived?: boolean }>((c, v) => c.patch(`/api/channels/${channel.id}`, v));
  const del = useChatMutation<void>((c) => c.del(`/api/channels/${channel.id}`));
  const nav = useNavigate();
  const fail = (e: Error) => setError(e.message);

  return (
    <Dialog title={`Membres de #${channel.name}`} onClose={onClose}>
      <ul className="ch-side" style={{ padding: 0, background: 'none', border: 0, gap: 0 }}>
        {members.map((m) => (
          <li key={m.userId} className="ch-row" style={{ padding: '6px 0' }}>
            <Avatar small name={nameOf(m.userId)} />
            <span style={{ flex: 1 }}>
              {nameOf(m.userId)}
              {m.former ? ' (ancien salarié)' : ''}{' '}
              <small className="tk-muted">
                {m.role === 'owner' ? 'propriétaire' : m.role === 'guest' ? 'invité' : ''}
              </small>
            </span>
            {isOwner && m.role !== 'guest' ? (
              <button
                type="button"
                className="tk-btn tk-btn--small"
                onClick={() =>
                  role.mutate(
                    { userId: m.userId, role: m.role === 'owner' ? 'member' : 'owner' },
                    { onError: fail },
                  )
                }
              >
                {m.role === 'owner' ? 'Retirer propriétaire' : 'Propriétaire'}
              </button>
            ) : null}
            {isOwner && m.userId !== me.id ? (
              <button type="button" className="tk-btn tk-btn--small" onClick={() => remove.mutate(m.userId)}>
                Retirer
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {canManage ? (
        <div className="ch-field">
          <label htmlFor="ch-add">Ajouter quelqu'un</label>
          <div className="ch-row">
            <select
              id="ch-add"
              className="tk-input"
              style={{ flex: 1 }}
              value={add}
              onChange={(e) => setAdd(e.target.value)}
            >
              <option value="">Choisir…</option>
              {people
                .filter((p) => !present.has(p.id))
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
            </select>
            <button
              type="button"
              className="tk-btn tk-btn--primary"
              disabled={!add}
              onClick={() => addMember.mutate(add, { onSuccess: () => setAdd(''), onError: fail })}
            >
              Ajouter
            </button>
          </div>
        </div>
      ) : null}
      {isOwner ? (
        <>
          <h3>Invités externes</h3>
          {(guests.data ?? []).map((g) => (
            <p key={g.id}>
              {g.name} ({g.email}) · {g.status} · jusqu'au {new Date(g.expiresAt).toLocaleDateString('fr-FR')}
            </p>
          ))}
          <div className="ch-row">
            <input
              className="tk-input"
              aria-label="Nom de l'invité"
              placeholder="Nom"
              value={inviteName}
              onChange={(e) => setInviteName(e.target.value)}
            />
            <input
              className="tk-input"
              aria-label="Adresse de l'invité"
              type="email"
              placeholder="Adresse e-mail"
              value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)}
            />
            <button
              type="button"
              className="tk-btn"
              disabled={!inviteEmail || !inviteName}
              onClick={() =>
                invite.mutate(undefined, {
                  onError: () =>
                    setError(
                      "L'invitation est refusée : les invités ne sont pas autorisés dans ce canal, ou People n'a pas pu créer la fiche.",
                    ),
                })
              }
            >
              Inviter (7 jours)
            </button>
          </div>
          <div className="ch-row" style={{ marginTop: 16 }}>
            <button
              type="button"
              className="tk-btn"
              onClick={() => rename.mutate({ archived: !channel.archived })}
            >
              {channel.archived ? 'Désarchiver' : 'Archiver le canal'}
            </button>
            <button
              type="button"
              className="tk-btn"
              onClick={() =>
                window.confirm(`Supprimer #${channel.name} ? Le dossier Drive est conservé 90 jours.`) &&
                del.mutate(undefined, { onSuccess: () => nav('/') })
              }
            >
              Supprimer le canal
            </button>
          </div>
        </>
      ) : null}
      {error ? (
        <p className="tk-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="ch-row" style={{ marginTop: 16, justifyContent: 'space-between' }}>
        {channel.joined ? (
          <button
            type="button"
            className="tk-btn"
            onClick={() =>
              leave.mutate(undefined, {
                onSuccess: onClose,
                onError: () =>
                  setError('Vous êtes la seule personne propriétaire : passez la main avant de partir.'),
              })
            }
          >
            Quitter le canal
          </button>
        ) : (
          <span />
        )}
        <button type="button" className="tk-btn tk-btn--primary" onClick={onClose}>
          Fermer
        </button>
      </div>
    </Dialog>
  );
}
