import { useState } from 'react';
import { useChatMutation, useChatQuery } from './chat-api';
import { useE2ee } from './e2ee-context';
import { Sidebar } from './sidebar';
import type { Channel, Device, Level, NotificationSettings, Status } from './types';

const LEVELS: Array<[Level, string]> = [
  ['all', 'Tout'],
  ['mentions', 'Mentions'],
  ['none', 'Rien'],
];

/** Personal settings: status, notifications per channel, quiet hours, devices and the recovery key. */
export function SettingsPage() {
  const settings = useChatQuery<NotificationSettings>(['settings'], '/api/me/notification-settings');
  const channels = useChatQuery<Channel[]>(['channels'], '/api/channels');
  const status = useChatQuery<Status>(['status'], '/api/me/status');
  const devices = useChatQuery<Device[]>(['devices'], '/api/e2ee/devices');
  const { client, enrolled } = useE2ee();
  const [draft, setDraft] = useState<NotificationSettings | null>(null);
  const [statusText, setStatusText] = useState<string | null>(null);
  const [key, setKey] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const save = useChatMutation<NotificationSettings>((c, s) => c.put('/api/me/notification-settings', s));
  const setStatus = useChatMutation<Partial<Status>>((c, s) => c.put('/api/me/status', s));
  const revoke = useChatMutation<string>((c, id) => c.del(`/api/e2ee/devices/${id}`));
  const s = draft ?? settings.data;
  if (!s)
    return (
      <div className="ch-main">
        <Sidebar />
        <div className="ch-page" aria-busy="true" />
      </div>
    );
  const change = (patch: Partial<NotificationSettings>) => {
    setDraft({ ...s, ...patch });
    setSaved(false);
  };
  const mine = (channels.data ?? []).filter((c) => c.kind !== 'system');

  return (
    <div className="ch-main">
      <Sidebar />
      <div className="ch-page">
        <h1>Réglages</h1>
        <section className="ch-card">
          <h2>Statut</h2>
          <div className="ch-row">
            <label htmlFor="ch-presence">Présence</label>
            <select
              id="ch-presence"
              className="tk-input"
              style={{ width: 'auto' }}
              value={status.data?.presence === 'offline' ? 'online' : (status.data?.presence ?? 'online')}
              onChange={(e) => setStatus.mutate({ presence: e.target.value as Status['presence'] })}
            >
              <option value="online">En ligne</option>
              <option value="away">Absent</option>
              <option value="dnd">Ne pas déranger</option>
            </select>
            <label htmlFor="ch-status-text">Message de statut</label>
            <input
              id="ch-status-text"
              className="tk-input"
              style={{ flex: 1 }}
              maxLength={100}
              value={statusText ?? status.data?.text ?? ''}
              onChange={(e) => setStatusText(e.target.value)}
            />
            <button
              type="button"
              className="tk-btn"
              onClick={() => setStatus.mutate({ text: statusText ?? '' })}
            >
              Enregistrer
            </button>
          </div>
        </section>

        <section className="ch-card">
          <h2>Notifications</h2>
          <p className="tk-muted">
            Les messages directs et les groupes sont toujours notifiés, sans jamais en montrer le contenu : «
            Nouveau message chiffré ».
          </p>
          <div className="ch-field">
            <label htmlFor="ch-default-level">Par défaut, pour un canal</label>
            <select
              id="ch-default-level"
              className="tk-input"
              style={{ width: 'auto' }}
              value={s.defaultLevel}
              onChange={(e) => change({ defaultLevel: e.target.value as Level })}
            >
              {LEVELS.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </div>
          <table className="ch-table">
            <thead>
              <tr>
                <th scope="col">Canal</th>
                <th scope="col">Notifications</th>
              </tr>
            </thead>
            <tbody>
              {mine.map((c) => (
                <tr key={c.id}>
                  <th scope="row">#{c.name}</th>
                  <td>
                    <select
                      className="tk-input"
                      aria-label={`Notifications de #${c.name}`}
                      style={{ width: 'auto' }}
                      value={s.channels[c.id] ?? ''}
                      onChange={(e) => {
                        const next = { ...s.channels };
                        if (e.target.value) next[c.id] = e.target.value as Level;
                        else delete next[c.id];
                        change({ channels: next });
                      }}
                    >
                      <option value="">Par défaut</option>
                      {LEVELS.map(([v, l]) => (
                        <option key={v} value={v}>
                          {l}
                        </option>
                      ))}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <h3>Horaires de silence</h3>
          <label className="ch-row">
            <input
              type="checkbox"
              checked={s.quietHours.enabled}
              onChange={(e) =>
                change({
                  quietHours: {
                    ...s.quietHours,
                    enabled: e.target.checked,
                    from: s.quietHours.from ?? '20:00',
                    to: s.quietHours.to ?? '08:00',
                  },
                })
              }
            />{' '}
            Couper les notifications et les sons
          </label>
          {s.quietHours.enabled ? (
            <div className="ch-row">
              <label htmlFor="ch-q-from">De</label>
              <input
                id="ch-q-from"
                className="tk-input"
                type="time"
                style={{ width: 'auto' }}
                value={s.quietHours.from ?? '20:00'}
                onChange={(e) => change({ quietHours: { ...s.quietHours, from: e.target.value } })}
              />
              <label htmlFor="ch-q-to">à</label>
              <input
                id="ch-q-to"
                className="tk-input"
                type="time"
                style={{ width: 'auto' }}
                value={s.quietHours.to ?? '08:00'}
                onChange={(e) => change({ quietHours: { ...s.quietHours, to: e.target.value } })}
              />
            </div>
          ) : null}
          <p>
            <button
              type="button"
              className="tk-btn tk-btn--primary"
              onClick={() =>
                save.mutate(s, {
                  onSuccess: () => {
                    setDraft(null);
                    setSaved(true);
                  },
                })
              }
            >
              Enregistrer les notifications
            </button>
            {saved ? <span role="status"> Enregistré.</span> : null}
          </p>
        </section>

        <section className="ch-card">
          <h2>Appareils et clé de récupération</h2>
          {!enrolled ? (
            <p>
              Cet appareil n'a pas encore de clés de chiffrement : elles se créent à l'ouverture de votre
              premier message direct.
            </p>
          ) : null}
          <table className="ch-table">
            <thead>
              <tr>
                <th scope="col">Appareil</th>
                <th scope="col">Empreinte</th>
                <th scope="col">Dernière activité</th>
                <th scope="col">
                  <span className="tk-sr-only">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {(devices.data ?? []).map((d) => (
                <tr key={d.id}>
                  <th scope="row">
                    {d.name}
                    {d.id === client?.deviceId ? ' (cet appareil)' : ''}
                    {d.revokedAt ? ' · révoqué' : ''}
                  </th>
                  <td>
                    <code>{d.fingerprint}</code>
                  </td>
                  <td>{d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString('fr-FR') : '—'}</td>
                  <td>
                    {d.revokedAt ? null : (
                      <button
                        type="button"
                        className="tk-btn tk-btn--small"
                        onClick={() => revoke.mutate(d.id)}
                      >
                        Révoquer
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {enrolled ? (
            <p>
              <button
                type="button"
                className="tk-btn"
                onClick={() => void client?.newRecovery().then(setKey)}
              >
                Afficher une nouvelle clé de récupération
              </button>
            </p>
          ) : null}
          {key ? (
            <p className="ch-safety" style={{ gridTemplateColumns: '1fr' }} role="status">
              {key}
            </p>
          ) : null}
          <p className="tk-muted">
            La clé ne s'affiche qu'une fois ; l'ancienne cesse de fonctionner. Si vous perdez la clé et tous
            vos appareils, l'historique chiffré est perdu : ni Chat ni l'administrateur ne peuvent le
            récupérer.
          </p>
        </section>
      </div>
    </div>
  );
}
