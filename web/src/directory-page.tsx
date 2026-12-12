import { useDirectory } from '@tunako/react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useChatMutation, useChatQuery } from './chat-api';
import { Dialog } from './parts';
import { Sidebar } from './sidebar';
import type { Channel, ChatConfig } from './types';

/** The directory of channels: find one to join, or create one. */
export function DirectoryPage() {
  const nav = useNavigate();
  const [q, setQ] = useState('');
  const [visibility, setVisibility] = useState('');
  const [creating, setCreating] = useState(false);
  const config = useChatQuery<ChatConfig>(['config'], '/api/config');
  const list = useChatQuery<{ items: Channel[] }>(
    ['directory', q, visibility],
    `/api/channel-directory?limit=100${q ? `&q=${encodeURIComponent(q)}` : ''}${visibility ? `&visibility=${visibility}` : ''}`,
  );
  const join = useChatMutation<string>((c, id) => c.post(`/api/channels/${id}/join`, {}));
  return (
    <div className="ch-main">
      <Sidebar />
      <div className="ch-page">
        <div className="ch-row" style={{ justifyContent: 'space-between' }}>
          <h1>Annuaire des canaux</h1>
          {config.data?.canCreateChannel ? (
            <button type="button" className="tk-btn tk-btn--primary" onClick={() => setCreating(true)}>
              Créer un canal
            </button>
          ) : null}
        </div>
        <p className="ch-lead">
          Les canaux publics sont lisibles par toute l'organisation, même sans les rejoindre. Les canaux
          privés ne s'affichent que pour leurs membres.
        </p>
        <div className="ch-row">
          <div className="ch-field" style={{ flex: 1 }}>
            <label htmlFor="ch-dir-q">Rechercher un canal</label>
            <input
              id="ch-dir-q"
              className="tk-input"
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
          <div className="ch-field">
            <label htmlFor="ch-dir-v">Type</label>
            <select
              id="ch-dir-v"
              className="tk-input"
              value={visibility}
              onChange={(e) => setVisibility(e.target.value)}
            >
              <option value="">Tous</option>
              <option value="public">Publics</option>
              <option value="private">Privés</option>
            </select>
          </div>
        </div>
        {(list.data?.items ?? []).length === 0 ? (
          <p className="ch-empty">Aucun canal ne correspond.</p>
        ) : null}
        <ul style={{ listStyle: 'none', padding: 0 }}>
          {(list.data?.items ?? []).map((c) => (
            <li
              key={c.id}
              className="ch-card ch-row"
              style={{ justifyContent: 'space-between', padding: '12px 20px' }}
            >
              <div>
                <strong>
                  {c.kind === 'private' ? '🔒 ' : '# '}
                  {c.name}
                </strong>
                <div className="tk-muted">
                  {c.description ?? 'Pas de description'} · {c.memberCount} membres
                </div>
              </div>
              {c.joined ? (
                <button type="button" className="tk-btn" onClick={() => nav(`/c/${c.id}`)}>
                  Ouvrir
                </button>
              ) : (
                <div className="ch-row">
                  <button type="button" className="tk-btn" onClick={() => nav(`/c/${c.id}`)}>
                    Lire
                  </button>
                  <button
                    type="button"
                    className="tk-btn tk-btn--primary"
                    onClick={() => join.mutate(c.id, { onSuccess: () => nav(`/c/${c.id}`) })}
                  >
                    Rejoindre
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      </div>
      {creating ? <CreateChannel onClose={() => setCreating(false)} /> : null}
    </div>
  );
}

function CreateChannel({ onClose }: { onClose: () => void }) {
  const nav = useNavigate();
  const { people } = useDirectory();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<'public' | 'private'>('public');
  const [members, setMembers] = useState<string[]>([]);
  const [project, setProject] = useState('');
  const [error, setError] = useState('');
  const create = useChatMutation<void, Channel>((c) =>
    c.post('/api/channels', {
      name,
      description: description || undefined,
      visibility,
      memberIds: members,
      linkedProjectUrn: project || undefined,
    }),
  );
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    create.mutate(undefined, {
      onSuccess: (c) => nav(`/c/${c.id}`),
      onError: (err) =>
        setError(
          (err as { status?: number }).status === 409
            ? 'Un canal porte déjà ce nom.'
            : 'Le nom doit faire 1 à 80 caractères, sans espace, en minuscules.',
        ),
    });
  };
  return (
    <Dialog title="Créer un canal" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="ch-field">
          <label htmlFor="ch-c-name">Nom</label>
          <input
            id="ch-c-name"
            className="tk-input"
            value={name}
            onChange={(e) => setName(e.target.value.toLowerCase().replace(/\s+/g, '-'))}
            required
            maxLength={80}
          />
          <small>Minuscules, sans espace : devis-2026.</small>
        </div>
        <div className="ch-field">
          <label htmlFor="ch-c-desc">Description</label>
          <input
            id="ch-c-desc"
            className="tk-input"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={250}
          />
        </div>
        <fieldset className="ch-field">
          <legend>Visibilité</legend>
          <label>
            <input type="radio" checked={visibility === 'public'} onChange={() => setVisibility('public')} />{' '}
            Public : toute l'organisation peut le lire
          </label>
          <label>
            <input
              type="radio"
              checked={visibility === 'private'}
              onChange={() => setVisibility('private')}
            />{' '}
            Privé : ses membres seulement
          </label>
        </fieldset>
        <div className="ch-field">
          <label htmlFor="ch-c-members">Membres</label>
          <select
            id="ch-c-members"
            className="tk-input"
            multiple
            size={5}
            value={members}
            onChange={(e) => setMembers([...e.target.selectedOptions].map((o) => o.value))}
          >
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
        <div className="ch-field">
          <label htmlFor="ch-c-project">Projet Tasks lié (adresse URN, facultatif)</label>
          <input
            id="ch-c-project"
            className="tk-input"
            value={project}
            onChange={(e) => setProject(e.target.value)}
            placeholder="urn:tunako:…:tasks:project:…"
          />
          <small>
            Les nouvelles tâches et les changements d'échéance du projet sont annoncés dans le canal.
          </small>
        </div>
        {error ? (
          <p className="tk-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="ch-row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="tk-btn" onClick={onClose}>
            Annuler
          </button>
          <button type="submit" className="tk-btn tk-btn--primary" disabled={!name}>
            Créer
          </button>
        </div>
      </form>
    </Dialog>
  );
}
