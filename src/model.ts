import { randomUUID } from 'node:crypto';

/** A new object id: opaque, URL safe, fits the URN id pattern. */
export const newId = () => randomUUID();

export const MESSAGE_MAX = 10_000;

export type ChannelKind = 'public' | 'private' | 'system' | 'thread';

export interface ChannelRow {
  id: string;
  name: string;
  description: string | null;
  kind: ChannelKind;
  archived: boolean;
  created_by: string | null;
  created_at: Date;
  drive_folder_urn: string | null;
  linked_project_urn: string | null;
  owner_user_id: string | null;
  about_urn: string | null;
  deleted_at: Date | null;
}

/** What a list of channels carries on top of the row: the caller's own state in each. */
export interface ChannelListRow extends ChannelRow {
  role: 'owner' | 'member' | 'guest' | null;
  notification_level: 'all' | 'mentions' | 'none' | null;
  member_count: string;
  unread: string;
  mention_count: string;
  last_message_at: Date | null;
  pin_count: string;
  active_call: string | null;
}

export interface MessageRow {
  id: string;
  seq: string;
  channel_id: string;
  author_id: string;
  text: string;
  kind: 'user' | 'system' | 'task' | 'call-summary' | 'notification';
  thread_of: string | null;
  reply_count: number;
  last_reply_at: Date | null;
  edited_at: Date | null;
  deleted: boolean;
  attachments: string[];
  mentions: string[];
  everyone: boolean;
  refs: string[];
  task_urn: string | null;
  cards: string[];
  actions: unknown[] | null;
  call: Record<string, unknown> | null;
  created_at: Date;
}

export const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
