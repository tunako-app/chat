// What the pages read from Chat's API (packages/contracts/openapi/chat.yaml).

export interface Channel {
  id: string;
  urn: string;
  name: string;
  description?: string | null;
  kind: 'public' | 'private' | 'system';
  archived: boolean;
  createdBy?: string | null;
  createdAt: string;
  memberCount?: number;
  joined?: boolean;
  role?: 'owner' | 'member' | 'guest' | null;
  unreadCount?: number;
  mentionCount?: number;
  lastMessageAt?: string | null;
  notificationLevel?: Level;
  driveFolderUrn?: string | null;
  linkedProjectUrn?: string | null;
  activeCallUrn?: string | null;
  pinCount?: number;
}

export type Level = 'all' | 'mentions' | 'none';

export interface Reaction {
  emoji: string;
  count: number;
  mine: boolean;
  userIds?: string[];
}

export interface MessageAction {
  id: string;
  label: string;
  app: string;
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  body?: Record<string, unknown>;
  style?: 'primary' | 'neutral' | 'danger';
}

export interface Message {
  id: string;
  urn: string;
  channelId: string;
  authorId: string;
  former?: boolean;
  text: string;
  kind: 'user' | 'system' | 'task' | 'call-summary' | 'notification';
  threadOf?: string | null;
  replyCount?: number;
  lastReplyAt?: string | null;
  editedAt?: string | null;
  deleted?: boolean;
  reactions?: Reaction[];
  pinned?: boolean;
  attachments?: Array<{ fileUrn: string }>;
  mentions?: string[];
  everyone?: boolean;
  taskUrn?: string | null;
  cards?: string[];
  actions?: MessageAction[];
  call?: {
    callUrn: string;
    durationSeconds: number;
    participantIds: string[];
    recordingFileUrn?: string | null;
  };
  refs: string[];
  createdAt: string;
  suggestAdd?: string[];
}

export interface MessagePage {
  items: Message[];
  hasOlder: boolean;
  hasNewer: boolean;
  lastReadMessageId?: string | null;
}

export interface ChannelMember {
  userId: string;
  role: 'owner' | 'member' | 'guest';
  joinedAt?: string;
  former?: boolean;
  guestExpiresAt?: string | null;
}

export interface Call {
  id: string;
  urn: string;
  title: string;
  channelId?: string | null;
  conversationId?: string | null;
  startedBy: string;
  startedAt: string;
  endedAt?: string | null;
  durationSeconds?: number | null;
  participants: Array<{
    userId?: string | null;
    name: string;
    guest: boolean;
    joinedAt: string;
    leftAt?: string | null;
  }>;
  guestLink?: boolean;
}

export interface CallJoin {
  url: string;
  token: string;
  room: string;
  identity: string;
  expiresAt: string;
  call?: Call;
}

export interface Presence {
  userId: string;
  presence: 'online' | 'away' | 'dnd' | 'offline';
  text?: string | null;
}

export interface Status {
  presence: 'online' | 'away' | 'dnd' | 'offline';
  text?: string | null;
  clearAt?: string | null;
}

export interface NotificationSettings {
  defaultLevel: Level;
  channels: Record<string, Level>;
  quietHours: { enabled: boolean; from?: string; to?: string; days?: string[]; timezone?: string };
}

export interface ChatConfig {
  callsEnabled: boolean;
  callMaxParticipants?: number | null;
  channelCreation: 'everyone' | 'leads' | 'admins';
  canCreateChannel: boolean;
  guestsEnabled: boolean;
  guestMaxDays?: number;
  messageMaxLength: number;
}

export interface Device {
  id: string;
  userId: string;
  name: string;
  platform: string;
  fingerprint: string;
  current?: boolean;
  createdAt: string;
  lastSeenAt?: string | null;
  revokedAt?: string | null;
}

export interface AdminSettings {
  channelCreation: 'everyone' | 'leads' | 'admins';
  guests: { maxDurationDays: number; channelIds: string[]; maxActive?: number | null };
  calls: { maxParticipants?: number | null; capacityEstimate?: number; capacityBasis?: string };
}

export interface Guest {
  id: string;
  channelId: string;
  email: string;
  name: string;
  status: 'pending' | 'active' | 'expired' | 'revoked';
  expiresAt: string;
}

export interface AuditEntry {
  id: string;
  at: string;
  type: string;
  actorId: string;
  subject?: string | null;
  detail?: Record<string, unknown>;
}

export interface TodoItem {
  urn: string;
  title: string;
}
