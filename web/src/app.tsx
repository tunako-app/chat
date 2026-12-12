import { AppMark, type CreateAction, TunakoBar, useUser } from '@tunako/react';
import { useState } from 'react';
import {
  BrowserRouter,
  Link,
  Navigate,
  NavLink,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
} from 'react-router';
import { AdminPage } from './admin-page';
import { CallPage } from './call-page';
import { ChannelPage } from './channel-page';
import { useChatQuery, useChatStream, useIsChatAdmin } from './chat-api';
import { DirectPage, NewMessage, RecoveryKeyDialog } from './direct-page';
import { DirectoryPage } from './directory-page';
import { E2eeProvider } from './e2ee-context';
import { ActionBridge } from './parts';
import { SearchPage } from './search-page';
import { SettingsPage } from './settings-page';
import { Sidebar } from './sidebar';
import { ThreadsPage } from './threads-page';
import type { Channel } from './types';

function Tabs() {
  const admin = useIsChatAdmin();
  const { pathname } = useLocation();
  const link = (to: string, label: string) => <NavLink to={to}>{label}</NavLink>;
  const conversations = pathname === '/' || /^\/(c|dm|directory|r)(\/|$)/.test(pathname);
  return (
    <div className="ch-appbar">
      <Link to="/" className="ch-appbar__name">
        <AppMark app="chat" size={26} />
        Chat
      </Link>
      <nav aria-label="Sections de Chat">
        <Link to="/" aria-current={conversations ? 'page' : undefined}>
          Conversations
        </Link>
        {link('/threads', 'Mes fils')}
        {link('/search', 'Recherche')}
        {link('/settings', 'Réglages')}
        {admin ? link('/admin', 'Administration') : null}
      </nav>
      <span className="ch-appbar__grow" />
      <NewMessageButton />
    </div>
  );
}

function NewMessageButton() {
  return (
    <Link to="/dm/new" className="tk-btn tk-btn--primary">
      ＋ Nouveau message
    </Link>
  );
}

/** `/r/<urn>` is where the cards of this app point. */
function Reference() {
  const { '*': urn = '' } = useParams();
  const [, , , , type, id] = urn.split(':');
  const nav = useNavigate();
  if (type === 'channel') return <Navigate to={`/c/${id}`} replace />;
  if (type === 'conversation') return <Navigate to={`/dm/${id}`} replace />;
  if (type === 'call') return <Navigate to={`/calls/${id}`} replace />;
  if (type === 'message') return <MessageRef id={id} onGone={() => nav('/')} />;
  return <Navigate to="/" replace />;
}

function MessageRef({ id, onGone }: { id: string; onGone: () => void }) {
  const m = useChatQuery<{ id: string; channelId: string; threadOf?: string | null }>(
    ['message', id],
    `/api/messages/${id}`,
    { retry: false },
  );
  if (m.error) {
    onGone();
    return null;
  }
  if (!m.data) return <p aria-busy="true" />;
  return (
    <Navigate
      to={m.data.threadOf ? `/c/${m.data.channelId}/t/${m.data.threadOf}` : `/c/${m.data.channelId}`}
      replace
    />
  );
}

/** Opens the first channel (or the list on a phone). */
function Home() {
  const channels = useChatQuery<Channel[]>(['channels'], '/api/channels');
  const first = (channels.data ?? []).find((c) => c.kind !== 'system') ?? (channels.data ?? [])[0];
  // On a phone the entry is the list of conversations; elsewhere the first channel opens.
  if (window.matchMedia('(max-width: 760px)').matches) {
    return (
      <div className="ch-main" data-list="true">
        <Sidebar />
        <div className="ch-pane" />
      </div>
    );
  }
  if (first) return <Navigate to={`/c/${first.id}`} replace />;
  return (
    <p className="ch-empty" style={{ padding: 32 }} aria-busy={!channels.data}>
      {channels.data ? 'Vous n’êtes dans aucun canal : parcourez l’annuaire.' : ''}
    </p>
  );
}

/** One page per channel: opening another channel starts from a clean state. */
function ChannelRoute() {
  const { id } = useParams();
  return <ChannelPage key={id} />;
}

function Bar() {
  const nav = useNavigate();
  const create: CreateAction[] = [
    { app: 'chat', label: 'Message', onSelect: () => nav('/dm/new') },
    { app: 'chat', label: 'Canal', onSelect: () => nav('/directory') },
  ];
  return <TunakoBar create={create} />;
}

function Shell() {
  const [notice, setNotice] = useState<{ type: string; callId?: string } | null>(null);
  const [ring, setRing] = useState<string | null>(null);
  const me = useUser();
  useChatStream((e) => {
    setNotice({ ...e });
    if (e.type === 'call.ringing' && typeof e.callId === 'string') setRing(e.callId);
  });
  void me;
  return (
    <E2eeProvider notice={notice}>
      <ActionBridge />
      <RecoveryKeyDialog />
      <div className="tk-page ch-shell">
        <Bar />
        <Tabs />
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/c/:id" element={<ChannelRoute />} />
          <Route path="/c/:id/t/:mid" element={<ChannelRoute />} />
          <Route path="/dm/new" element={<NewMessage />} />
          <Route path="/dm/:id" element={<DirectPage />} />
          <Route path="/directory" element={<DirectoryPage />} />
          <Route path="/threads" element={<ThreadsPage />} />
          <Route path="/search" element={<SearchPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/admin/*" element={<AdminPage />} />
          <Route path="/r/*" element={<Reference />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
        {ring ? (
          <div className="ch-ring" role="alert">
            <strong>Appel entrant</strong>
            <Link className="tk-btn tk-btn--primary" to={`/calls/${ring}`} onClick={() => setRing(null)}>
              Rejoindre
            </Link>
            <button type="button" className="tk-btn" onClick={() => setRing(null)}>
              Ignorer
            </button>
          </div>
        ) : null}
      </div>
    </E2eeProvider>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/calls/:id" element={<CallPage />} />
        <Route path="*" element={<Shell />} />
      </Routes>
    </BrowserRouter>
  );
}
