import type { Tuple } from '@tunako/nest';

/**
 * The OpenFGA tuples Chat writes. They are written after the database commit (a crash in between leaves a
 * channel its roster row but no tuple, which the next join or add repairs; a transactional outbox of tuples is
 * the platform's to build). Every one is idempotent on the Fga side.
 */
export const user = (id: string) => `user:${id}`;

export const rosterTuple = (channelId: string, userId: string): Tuple => ({
  user: user(userId),
  relation: 'roster',
  object: `channel:${channelId}`,
});
export const ownerTuple = (channelId: string, userId: string): Tuple => ({
  user: user(userId),
  relation: 'owner',
  object: `channel:${channelId}`,
});
export const guestTuple = (channelId: string, userId: string): Tuple => ({
  user: user(userId),
  relation: 'guest',
  object: `channel:${channelId}`,
});
/** A public channel: every member of the organization may read it and find it in the directory. */
export const orgTuple = (channelId: string, org: string): Tuple => ({
  user: `organization:${org}`,
  relation: 'org',
  object: `channel:${channelId}`,
});
export const messageTuple = (messageId: string, channelId: string): Tuple => ({
  user: `channel:${channelId}`,
  relation: 'channel',
  object: `message:${messageId}`,
});
export const participantTuple = (conversationId: string, userId: string): Tuple => ({
  user: user(userId),
  relation: 'participant',
  object: `conversation:${conversationId}`,
});
/** Drive's folder rights for the files of a channel: the roster edits, every reader reads. */
export const folderTuples = (folderId: string, channelId: string): Tuple[] => [
  { user: `channel:${channelId}#roster`, relation: 'editor', object: `folder:${folderId}` },
  { user: `channel:${channelId}#reader`, relation: 'reader', object: `folder:${folderId}` },
];
