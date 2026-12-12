import { RefCard, useCreateTask, useDirectory, useUser } from '@tunako/react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { useChatMutation } from './chat-api';
import { Markdown } from './markdown';
import type { Message, MessageAction } from './types';

export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase())
    .join('');

export function Avatar({ name, small, presence }: { name: string; small?: boolean; presence?: string }) {
  return (
    <span className={`ch-avatar${small ? ' ch-avatar--small' : ''}`} aria-hidden="true">
      {initials(name)}
      {presence ? <span className="ch-presence" data-p={presence} /> : null}
    </span>
  );
}

const fmtTime = new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit' });
const fmtDay = new Intl.DateTimeFormat('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
export const timeOf = (iso: string) => fmtTime.format(new Date(iso)).replace(':', ' h ');
export const dayOf = (iso: string) => {
  const s = fmtDay.format(new Date(iso));
  return s[0].toUpperCase() + s.slice(1);
};
export const minutes = (seconds: number) => `${Math.max(1, Math.round(seconds / 60))} min`;

export function Dialog({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('input, textarea, select, button')?.focus();
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a click on the backdrop closes the dialog; the keyboard has Escape
    <div
      className="ch-dialog"
      role="presentation"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="ch-dialog__box" role="dialog" aria-modal="true" aria-label={title} ref={ref}>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}

const EMOJI = ['👍', '🎉', '❤️', '😂', '👀'];

/** The buttons a notification card carries: the browser calls the named app with the person's own token. */
function ActionButtons({ actions }: { actions: MessageAction[] }) {
  const [done, setDone] = useState<string[]>([]);
  const run = async (a: MessageAction) => {
    await callApp(a);
    setDone((d) => [...d, a.id]);
  };
  return (
    <div className="ch-actions">
      {actions.map((a) => (
        <button
          key={a.id}
          type="button"
          className={`tk-btn${a.style === 'primary' ? ' tk-btn--primary' : ''}`}
          disabled={done.includes(a.id)}
          onClick={() => void run(a)}
        >
          {done.includes(a.id) ? `${a.label} ✓` : a.label}
        </button>
      ))}
    </div>
  );
}

import type { AppName } from '@tunako/contracts/urn';
import { useApi } from '@tunako/react';

let appCaller: ((a: MessageAction) => Promise<unknown>) | null = null;
const callApp = (a: MessageAction) => (appCaller ? appCaller(a) : Promise.resolve());

/** Wires `ActionButtons` to the right app: one hook per app would break the rules of hooks, so it is set once here. */
export function ActionBridge() {
  const apps: Record<string, ReturnType<typeof useApi>> = {
    tasks: useApi('tasks'),
    expenses: useApi('expenses'),
    crm: useApi('crm'),
    mail: useApi('mail'),
    docs: useApi('docs'),
    drive: useApi('drive'),
    devices: useApi('devices'),
    sign: useApi('sign'),
  };
  appCaller = async (a) => {
    const api = apps[a.app as AppName];
    if (!api) return;
    const method = a.method.toLowerCase() as 'post' | 'put' | 'patch';
    if (a.method === 'DELETE') return api.del(a.path);
    return api[method](a.path, a.body);
  };
  return null;
}

interface ItemProps {
  m: Message;
  mine: boolean;
  canModerate: boolean;
  canPost: boolean;
  onThread?: (m: Message) => void;
  onReact: (m: Message, emoji: string, on: boolean) => void;
  onEdit: (m: Message, text: string) => void;
  onDelete: (m: Message) => void;
  onPin?: (m: Message) => void;
  onUnread?: (m: Message) => void;
  inThread?: boolean;
}

export function MessageItem({
  m,
  mine,
  canModerate,
  canPost,
  onThread,
  onReact,
  onEdit,
  onDelete,
  onPin,
  onUnread,
  inThread,
}: ItemProps) {
  const { nameOf } = useDirectory();
  const createTask = useCreateTask();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(m.text);
  const author =
    m.authorId === 'system'
      ? 'Tunako'
      : m.former
        ? `${nameOf(m.authorId)} (ancien salarié)`
        : nameOf(m.authorId);
  const cards = useMemo(
    () => [
      ...(m.cards ?? []),
      ...(m.attachments ?? []).map((a) => a.fileUrn),
      ...(m.taskUrn ? [m.taskUrn] : []),
      ...m.refs.filter((r) => !r.includes(':chat:message:')),
    ],
    [m],
  );
  const unique = [...new Set(cards)];

  if (m.kind === 'call-summary' && m.call) {
    return (
      <div className="ch-summary" role="note">
        <strong>Appel terminé · {minutes(m.call.durationSeconds)}</strong>
        <span>{m.text.split(' · ').slice(2).join(' · ')}</span>
        <time dateTime={m.createdAt}>{timeOf(m.createdAt)}</time>
      </div>
    );
  }

  const save = () => {
    if (draft.trim() && draft !== m.text) onEdit(m, draft.trim());
    setEditing(false);
  };

  return (
    <article className="ch-msg" aria-label={`Message de ${author}`} id={`m-${m.id}`}>
      <Avatar name={author} />
      <div className="ch-msg__body">
        <div>
          <span className="ch-msg__who">{author}</span>
          <time className="ch-msg__time" dateTime={m.createdAt}>
            {timeOf(m.createdAt)}
          </time>
          {m.editedAt ? <span className="ch-msg__edited">(modifié)</span> : null}
          {m.pinned ? (
            <span className="ch-msg__edited" title="Épinglé">
              📌
            </span>
          ) : null}
        </div>
        {m.deleted ? (
          <p className="ch-msg__gone">Message supprimé</p>
        ) : editing ? (
          <div>
            <textarea
              className="tk-input"
              aria-label="Modifier le message"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={3}
              style={{ width: '100%' }}
            />
            <div className="ch-row" style={{ marginTop: 8 }}>
              <button type="button" className="tk-btn tk-btn--primary tk-btn--small" onClick={save}>
                Enregistrer
              </button>
              <button type="button" className="tk-btn tk-btn--small" onClick={() => setEditing(false)}>
                Annuler
              </button>
            </div>
          </div>
        ) : (
          <Markdown text={m.text} nameOf={nameOf} />
        )}
        {!m.deleted && unique.length > 0 ? (
          <div className="ch-cards">
            {unique.map((u) => (
              <RefCard key={u} urn={u} />
            ))}
          </div>
        ) : null}
        {m.actions && m.actions.length > 0 ? <ActionButtons actions={m.actions} /> : null}
        {m.reactions && m.reactions.length > 0 ? (
          <div className="ch-reactions">
            {m.reactions.map((r) => (
              <button
                key={r.emoji}
                type="button"
                className="ch-reaction"
                aria-pressed={r.mine}
                aria-label={`${r.emoji} ${r.count}`}
                disabled={!canPost}
                onClick={() => onReact(m, r.emoji, !r.mine)}
              >
                {r.emoji} {r.count}
              </button>
            ))}
          </div>
        ) : null}
        {!inThread && (m.replyCount ?? 0) > 0 && onThread ? (
          <button type="button" className="ch-replies" onClick={() => onThread(m)}>
            {m.replyCount} {m.replyCount === 1 ? 'réponse' : 'réponses'}
          </button>
        ) : null}
        {m.suggestAdd && m.suggestAdd.length > 0 ? <AddSuggestion m={m} /> : null}
      </div>
      {!m.deleted && m.kind === 'user' ? (
        <div className="ch-msg__bar" role="toolbar" aria-label="Actions du message">
          {canPost
            ? EMOJI.slice(0, 2).map((e) => (
                <button
                  key={e}
                  type="button"
                  aria-label={`Réagir avec ${e}`}
                  onClick={() => onReact(m, e, true)}
                >
                  {e}
                </button>
              ))
            : null}
          {!inThread && canPost && onThread ? (
            <button type="button" aria-label="Répondre dans un fil" onClick={() => onThread(m)}>
              ↩
            </button>
          ) : null}
          {createTask ? (
            <button
              type="button"
              aria-label="Transformer en tâche"
              title="Transformer en tâche"
              onClick={() => createTask.mutate({ title: m.text.slice(0, 120), sourceUrn: m.urn })}
            >
              ☑
            </button>
          ) : null}
          {onPin && canPost ? (
            <button type="button" aria-label={m.pinned ? 'Désépingler' : 'Épingler'} onClick={() => onPin(m)}>
              📌
            </button>
          ) : null}
          {onUnread ? (
            <button type="button" aria-label="Marquer comme non lu" onClick={() => onUnread(m)}>
              ●
            </button>
          ) : null}
          {mine ? (
            <button
              type="button"
              aria-label="Modifier"
              onClick={() => {
                setDraft(m.text);
                setEditing(true);
              }}
            >
              ✎
            </button>
          ) : null}
          {mine || canModerate ? (
            <button type="button" aria-label="Supprimer" onClick={() => onDelete(m)}>
              🗑
            </button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

/** "Camille n'est pas dans ce canal. L'ajouter ?": nothing is sent to her until the author says yes (T-008). */
function AddSuggestion({ m }: { m: Message }) {
  const { nameOf } = useDirectory();
  const [left, setLeft] = useState(m.suggestAdd ?? []);
  const add = useChatMutation<string>((chat, id) =>
    chat.post(`/api/channels/${m.channelId}/members`, { userIds: [id] }),
  );
  if (left.length === 0) return null;
  return (
    <div className="ch-banner ch-banner--warn" role="status" style={{ margin: '8px 0 0' }}>
      <div>
        {left.map((id) => (
          <div key={id} className="ch-row">
            <span>{nameOf(id)} n'est pas dans ce canal et n'a pas été prévu·e.</span>
            <button
              type="button"
              className="tk-btn tk-btn--small"
              onClick={() => add.mutate(id, { onSuccess: () => setLeft((l) => l.filter((x) => x !== id)) })}
            >
              L'ajouter
            </button>
            <button
              type="button"
              className="tk-btn tk-btn--small tk-btn--ghost"
              onClick={() => setLeft((l) => l.filter((x) => x !== id))}
            >
              Ne rien faire
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

/** The writing box: Enter sends, Shift+Enter breaks the line, `@` suggests people who may read the channel. */
export function Composer({
  placeholder,
  disabled,
  hint,
  onSend,
  suggestions,
  onUpload,
  sendLabel = 'Envoyer',
}: {
  placeholder: string;
  disabled?: boolean;
  hint?: string;
  onSend: (text: string, files: string[]) => Promise<void> | void;
  suggestions?: Array<{ id: string; name: string }>;
  onUpload?: (file: File) => Promise<string>;
  sendLabel?: string;
}) {
  const [text, setText] = useState('');
  const [files, setFiles] = useState<Array<{ name: string; urn: string }>>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const pick = useRef<HTMLInputElement>(null);
  const query = /(?:^|\s)@([\p{L}\p{N}._-]*)$/u.exec(text)?.[1];
  const matches =
    query === undefined
      ? []
      : (suggestions ?? []).filter((p) => p.name.toLowerCase().includes(query.toLowerCase())).slice(0, 6);

  const send = async () => {
    if (busy || (!text.trim() && files.length === 0)) return;
    setBusy(true);
    setError('');
    try {
      await onSend(
        text.trim(),
        files.map((f) => f.urn),
      );
      setText('');
      setFiles([]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "L'envoi a échoué.");
    } finally {
      setBusy(false);
      input.current?.focus();
    }
  };
  const mention = (p: { id: string; name: string }) => {
    setText((t) => t.replace(/@([\p{L}\p{N}._-]*)$/u, `<@${p.id}> `));
    input.current?.focus();
  };
  const upload = async (file: File | undefined) => {
    if (!file || !onUpload) return;
    try {
      setFiles((f) => [...f, { name: file.name, urn: '' }]);
      const urn = await onUpload(file);
      setFiles((f) => f.map((x) => (x.name === file.name && !x.urn ? { ...x, urn } : x)));
    } catch {
      setFiles((f) => f.filter((x) => x.name !== file.name));
      setError("Le fichier n'a pas pu être envoyé dans Drive.");
    }
  };

  return (
    <>
      {matches.length > 0 ? (
        <ul className="ch-suggest" aria-label="Mentionner">
          {matches.map((p) => (
            <li key={p.id}>
              <button type="button" onClick={() => mention(p)}>
                <Avatar name={p.name} small /> {p.name}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="ch-composer">
        <textarea
          ref={input}
          aria-label={placeholder}
          placeholder={placeholder}
          value={text}
          disabled={disabled}
          rows={2}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        {files.length > 0 ? (
          <div className="ch-row" style={{ padding: '0 14px 4px' }}>
            {files.map((f) => (
              <span key={f.name} className="ch-pill">
                {f.name}
                {f.urn ? '' : ' …'}
              </span>
            ))}
          </div>
        ) : null}
        <div className="ch-composer__row">
          {onUpload ? (
            <>
              <button
                type="button"
                className="ch-iconbtn"
                aria-label="Joindre un fichier (dans Drive)"
                onClick={() => pick.current?.click()}
              >
                +
              </button>
              <input
                ref={pick}
                type="file"
                hidden
                onChange={(e) => {
                  void upload(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
            </>
          ) : null}
          <button
            type="button"
            className="tk-btn tk-btn--primary"
            disabled={disabled || busy || files.some((f) => !f.urn)}
            onClick={() => void send()}
          >
            {sendLabel}
          </button>
        </div>
      </div>
      {error ? (
        <p className="tk-error" role="alert" style={{ margin: '0 24px 8px' }}>
          {error}
        </p>
      ) : null}
      {hint ? <p className="ch-composer__hint">{hint}</p> : null}
    </>
  );
}

export function useMe() {
  return useUser();
}
