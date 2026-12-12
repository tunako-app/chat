import { useDirectory } from '@tunako/react';
import { useState } from 'react';
import { Navigate, NavLink, Route, Routes } from 'react-router';
import { useChatMutation, useChatQuery } from './chat-api';
import { Sidebar } from './sidebar';
import type { AdminSettings, AuditEntry, Channel, Guest } from './types';

const TABS: Array<[string, string]> = [
  ['settings', 'Réglages'],
  ['defaults', 'Canaux par défaut'],
  ['channels', 'Canaux'],
  ['guests', 'Invités'],
  ['audit', 'Journal'],
  ['e2ee', 'Chiffrement'],
];

/** Administration: nothing here reads a private channel or a conversation. */
export function AdminPage() {
  return (
    <div className="ch-main">
      <Sidebar />
      <div className="ch-page">
        <h1>Administration de Chat</h1>
        <nav aria-label="Administration" className="ch-tabs" style={{ marginBottom: 16 }}>
          {TABS.map(([to, label]) => (
            <NavLink
              key={to}
              to={`/admin/${to}`}
              className="tk-btn tk-btn--ghost"
              style={({ isActive }) => ({ fontWeight: isActive ? 700 : 500 })}
            >
              {label}
            </NavLink>
          ))}
        </nav>
        <Routes>
          <Route path="settings" element={<Settings />} />
          <Route path="defaults" element={<Defaults />} />
          <Route path="channels" element={<Channels />} />
          <Route path="guests" element={<Guests />} />
          <Route path="audit" element={<Audit />} />
          <Route path="e2ee" element={<Enrolment />} />
          <Route path="*" element={<Navigate to="settings" replace />} />
        </Routes>
      </div>
    </div>
  );
}

function Settings() {
  const s = useChatQuery<AdminSettings & { e2ee: Record<string, boolean> }>(
    ['admin-settings'],
    '/api/admin/settings',
  );
  const channels = useChatQuery<{ items: Channel[] }>(
    ['admin-channels', ''],
    '/api/admin/channels?limit=200',
  );
  const [draft, setDraft] = useState<AdminSettings | null>(null);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const save = useChatMutation<AdminSettings>((c, v) => c.put('/api/admin/settings', v));
  const v = draft ?? s.data;
  if (!v) return <p aria-busy="true" />;
  const set = (patch: Partial<AdminSettings>) => {
    setDraft({ ...v, ...patch });
    setSaved(false);
  };
  return (
    <>
      <section className="ch-card">
        <h2>Qui peut créer un canal</h2>
        <select
          className="tk-input"
          aria-label="Création de canaux"
          style={{ width: 'auto' }}
          value={v.channelCreation}
          onChange={(e) => set({ channelCreation: e.target.value as AdminSettings['channelCreation'] })}
        >
          <option value="everyone">Tout le monde</option>
          <option value="leads">Les responsables d'équipe et les administrateurs</option>
          <option value="admins">Les administrateurs seulement</option>
        </select>
      </section>
      <section className="ch-card">
        <h2>Invités externes</h2>
        <p className="tk-muted">
          Aucun compteur et aucun quota d'invités, sauf si vous en fixez un : ils ne sont comptés dans aucune
          licence.
        </p>
        <div className="ch-field">
          <label htmlFor="ch-g-days">Durée maximale (jours)</label>
          <input
            id="ch-g-days"
            className="tk-input"
            type="number"
            min={1}
            max={365}
            style={{ width: 120 }}
            value={v.guests.maxDurationDays}
            onChange={(e) => set({ guests: { ...v.guests, maxDurationDays: Number(e.target.value) } })}
          />
        </div>
        <div className="ch-field">
          <label htmlFor="ch-g-max">Nombre maximal d'invités actifs (vide : sans limite)</label>
          <input
            id="ch-g-max"
            className="tk-input"
            type="number"
            min={0}
            style={{ width: 120 }}
            value={v.guests.maxActive ?? ''}
            onChange={(e) =>
              set({
                guests: { ...v.guests, maxActive: e.target.value === '' ? null : Number(e.target.value) },
              })
            }
          />
        </div>
        <fieldset className="ch-field">
          <legend>Canaux où l'on peut inviter</legend>
          {(channels.data?.items ?? []).map((c) => (
            <label key={c.id} className="ch-row">
              <input
                type="checkbox"
                checked={v.guests.channelIds.includes(c.id)}
                onChange={(e) =>
                  set({
                    guests: {
                      ...v.guests,
                      channelIds: e.target.checked
                        ? [...v.guests.channelIds, c.id]
                        : v.guests.channelIds.filter((x) => x !== c.id),
                    },
                  })
                }
              />{' '}
              #{c.name}
            </label>
          ))}
        </fieldset>
      </section>
      <section className="ch-card">
        <h2>Appels</h2>
        <p>
          Capacité estimée de ce serveur : <strong>{v.calls.capacityEstimate} participants</strong> pour un
          appel vidéo ({v.calls.capacityBasis}). Aucun plafond n'est fixé par Tunako ; vous pouvez en fixer un
          plus bas.
        </p>
        <div className="ch-field">
          <label htmlFor="ch-c-max">Plafond de participants (vide : toute la capacité)</label>
          <input
            id="ch-c-max"
            className="tk-input"
            type="number"
            min={2}
            max={v.calls.capacityEstimate}
            style={{ width: 120 }}
            value={v.calls.maxParticipants ?? ''}
            onChange={(e) =>
              set({
                calls: { ...v.calls, maxParticipants: e.target.value === '' ? null : Number(e.target.value) },
              })
            }
          />
        </div>
        <p className="tk-muted">
          Le moteur d'appel est auto-hébergé : aucun flux ne part chez un tiers. L'enregistrement des appels
          arrive en V2.
        </p>
      </section>
      <section className="ch-card">
        <h2>Messages directs chiffrés de bout en bout</h2>
        <p>Ces limites sont les mêmes pour tout le monde et ne changent pas :</p>
        <ul>
          <li>L'administrateur ne peut pas lire les messages directs ni les groupes.</li>
          <li>Il ne peut pas les exporter : l'export est fait par chaque personne, depuis son appareil.</li>
          <li>Il ne peut pas retrouver une clé de récupération perdue.</li>
          <li>Un gel légal fige le chiffré sans l'ouvrir.</li>
        </ul>
      </section>
      {error ? (
        <p className="tk-error" role="alert">
          {error}
        </p>
      ) : null}
      <button
        type="button"
        className="tk-btn tk-btn--primary"
        onClick={() =>
          save.mutate(v, {
            onSuccess: () => {
              setDraft(null);
              setSaved(true);
              setError('');
            },
            onError: () => setError('Réglage refusé : vérifiez les durées et le plafond.'),
          })
        }
      >
        Enregistrer
      </button>
      {saved ? <span role="status"> Enregistré.</span> : null}
    </>
  );
}

function Defaults() {
  const channels = useChatQuery<{ items: Channel[] }>(
    ['admin-channels', ''],
    '/api/admin/channels?limit=200',
  );
  const defaults = useChatQuery<Array<{ teamId: string; channelIds: string[] }>>(
    ['defaults'],
    '/api/admin/default-channels',
  );
  const [team, setTeam] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [apply, setApply] = useState(false);
  const save = useChatMutation<void>((c) =>
    c.put('/api/admin/default-channels', { teamId: team, channelIds: picked, applyToCurrentMembers: apply }),
  );
  const publics = (channels.data?.items ?? []).filter((c) => c.kind === 'public');
  return (
    <>
      <p className="tk-muted">
        Une personne est ajoutée à ces canaux quand elle arrive dans l'équipe, et en est retirée quand elle la
        quitte. Ses messages restent.
      </p>
      <table className="ch-table">
        <thead>
          <tr>
            <th scope="col">Équipe</th>
            <th scope="col">Canaux</th>
          </tr>
        </thead>
        <tbody>
          {(defaults.data ?? []).map((d) => (
            <tr key={d.teamId}>
              <th scope="row">
                <button
                  type="button"
                  className="tk-btn tk-btn--ghost tk-btn--small"
                  onClick={() => {
                    setTeam(d.teamId);
                    setPicked(d.channelIds);
                  }}
                >
                  {d.teamId}
                </button>
              </th>
              <td>
                {d.channelIds.map((id) => `#${publics.find((c) => c.id === id)?.name ?? id}`).join(', ')}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <section className="ch-card">
        <h2>Modifier une équipe</h2>
        <div className="ch-field">
          <label htmlFor="ch-d-team">Identifiant de l'équipe (groupe ID)</label>
          <input id="ch-d-team" className="tk-input" value={team} onChange={(e) => setTeam(e.target.value)} />
        </div>
        <fieldset className="ch-field">
          <legend>Canaux publics ajoutés à l'arrivée</legend>
          {publics.map((c) => (
            <label key={c.id} className="ch-row">
              <input
                type="checkbox"
                checked={picked.includes(c.id)}
                onChange={(e) =>
                  setPicked((l) => (e.target.checked ? [...l, c.id] : l.filter((x) => x !== c.id)))
                }
              />{' '}
              #{c.name}
            </label>
          ))}
        </fieldset>
        <label className="ch-row">
          <input type="checkbox" checked={apply} onChange={(e) => setApply(e.target.checked)} /> Ajouter aussi
          les membres actuels, une fois
        </label>
        <p>
          <button
            type="button"
            className="tk-btn tk-btn--primary"
            disabled={!team}
            onClick={() => save.mutate()}
          >
            Enregistrer
          </button>
        </p>
      </section>
    </>
  );
}

function Channels() {
  const [q, setQ] = useState('');
  const { nameOf } = useDirectory();
  const list = useChatQuery<{ items: Channel[] }>(
    ['admin-channels', q],
    `/api/admin/channels?limit=100${q ? `&q=${encodeURIComponent(q)}` : ''}`,
  );
  return (
    <>
      <p className="tk-muted">
        Les chiffres seulement : pour lire un canal privé, il faut y être ajouté par son propriétaire, et
        c'est écrit dans le journal.
      </p>
      <div className="ch-field">
        <label htmlFor="ch-a-q">Rechercher</label>
        <input
          id="ch-a-q"
          className="tk-input"
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>
      <table className="ch-table">
        <thead>
          <tr>
            <th scope="col">Canal</th>
            <th scope="col">Type</th>
            <th scope="col">Créé par</th>
            <th scope="col">Membres</th>
            <th scope="col">Dernier message</th>
            <th scope="col">État</th>
          </tr>
        </thead>
        <tbody>
          {(list.data?.items ?? []).map((c) => (
            <tr key={c.id}>
              <th scope="row">#{c.name}</th>
              <td>{c.kind === 'private' ? 'Privé' : 'Public'}</td>
              <td>{nameOf(c.createdBy)}</td>
              <td>{c.memberCount}</td>
              <td>{c.lastMessageAt ? new Date(c.lastMessageAt).toLocaleString('fr-FR') : '—'}</td>
              <td>{c.archived ? 'Archivé' : 'Actif'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function Guests() {
  const [status, setStatus] = useState('');
  const list = useChatQuery<{ items: Guest[] }>(
    ['admin-guests', status],
    `/api/admin/guests?limit=100${status ? `&status=${status}` : ''}`,
  );
  return (
    <>
      <div className="ch-field">
        <label htmlFor="ch-gs">État</label>
        <select
          id="ch-gs"
          className="tk-input"
          style={{ width: 'auto' }}
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          <option value="">Tous</option>
          <option value="pending">En attente</option>
          <option value="active">Actifs</option>
          <option value="expired">Expirés</option>
          <option value="revoked">Révoqués</option>
        </select>
      </div>
      <table className="ch-table">
        <thead>
          <tr>
            <th scope="col">Invité</th>
            <th scope="col">Adresse</th>
            <th scope="col">État</th>
            <th scope="col">Expire le</th>
          </tr>
        </thead>
        <tbody>
          {(list.data?.items ?? []).map((g) => (
            <tr key={g.id}>
              <th scope="row">{g.name}</th>
              <td>{g.email}</td>
              <td>{g.status}</td>
              <td>{new Date(g.expiresAt).toLocaleDateString('fr-FR')}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function Audit() {
  const { nameOf } = useDirectory();
  const [type, setType] = useState('');
  const list = useChatQuery<{ items: AuditEntry[] }>(
    ['audit', type],
    `/api/admin/audit?limit=100${type ? `&type=${encodeURIComponent(type)}` : ''}`,
  );
  return (
    <>
      <p className="tk-muted">
        Pour une conversation chiffrée, seul le fait est écrit (qui, quelle conversation, quand), jamais un
        contenu.
      </p>
      <div className="ch-field">
        <label htmlFor="ch-au">Type d'événement</label>
        <input
          id="ch-au"
          className="tk-input"
          style={{ width: 240 }}
          placeholder="message.deleted"
          value={type}
          onChange={(e) => setType(e.target.value)}
        />
      </div>
      <table className="ch-table">
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Événement</th>
            <th scope="col">Acteur</th>
            <th scope="col">Objet</th>
          </tr>
        </thead>
        <tbody>
          {(list.data?.items ?? []).map((a) => (
            <tr key={a.id}>
              <td>{new Date(a.at).toLocaleString('fr-FR')}</td>
              <th scope="row">{a.type}</th>
              <td>{nameOf(a.actorId)}</td>
              <td>{a.subject ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function Enrolment() {
  const { nameOf } = useDirectory();
  const e = useChatQuery<{ total: number; enrolled: number; notEnrolled: string[] }>(
    ['enrolment'],
    '/api/admin/e2ee/enrolment',
  );
  return (
    <section className="ch-card">
      <h2>Qui a activé les messages chiffrés</h2>
      <p>
        <strong>
          {e.data?.enrolled ?? 0} personnes sur {e.data?.total ?? 0}
        </strong>{' '}
        ont un appareil enrôlé.
      </p>
      {(e.data?.notEnrolled ?? []).length > 0 ? (
        <p>Pas encore : {(e.data?.notEnrolled ?? []).map(nameOf).join(', ')}</p>
      ) : null}
      <p className="tk-muted">
        Ces chiffres ne disent rien des conversations. Import depuis Microsoft Teams : voir le rapport de
        l'import (les conversations privées de personnes sans appareil ne sont pas importées).
      </p>
    </section>
  );
}
