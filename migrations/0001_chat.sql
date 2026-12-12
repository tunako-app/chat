-- Tunako Chat. Channels are plaintext and relational; conversations (direct messages and groups) hold only
-- opaque MLS ciphertext. Rights live in OpenFGA; the tables here hold the rosters too, because lists
-- ("my channels", unread counters) need them and OpenFGA is not a listing engine.

-- Names of the people Chat has met (from their tokens and ID events): call participants and summaries need one.
CREATE TABLE people (
  user_id text PRIMARY KEY,
  name text NOT NULL,
  former boolean NOT NULL DEFAULT false,
  -- The People record of the person, learned from the arrival events: a departure is announced by employee.
  employee_urn text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX people_employee ON people (employee_urn);

-- An arrival whose account does not exist yet: the default channels are joined when ID announces it.
CREATE TABLE pending_arrivals (
  employee_urn text PRIMARY KEY,
  team_urns text[] NOT NULL DEFAULT '{}'
);

CREATE TABLE channels (
  id text PRIMARY KEY,
  name text NOT NULL,
  description text,
  -- `thread` is the hidden channel that carries the discussion about an object of another app (threads.yaml).
  kind text NOT NULL CHECK (kind IN ('public', 'private', 'system', 'thread')),
  archived boolean NOT NULL DEFAULT false,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  drive_folder_urn text,
  linked_project_urn text,
  -- system channel: the person it belongs to. thread channel: the URN the discussion is about.
  owner_user_id text,
  about_urn text,
  deleted_at timestamptz,
  purged_at timestamptz
);
CREATE UNIQUE INDEX channels_name ON channels (lower(name)) WHERE kind IN ('public', 'private') AND deleted_at IS NULL;
CREATE UNIQUE INDEX channels_system_owner ON channels (owner_user_id) WHERE kind = 'system';
CREATE UNIQUE INDEX channels_about ON channels (about_urn) WHERE kind = 'thread';

CREATE TABLE channel_members (
  channel_id text NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  user_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner', 'member', 'guest')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  -- Every message up to this sequence number is read. 0 = nothing read.
  read_seq bigint NOT NULL DEFAULT 0,
  notification_level text CHECK (notification_level IN ('all', 'mentions', 'none')),
  PRIMARY KEY (channel_id, user_id)
);
CREATE INDEX channel_members_user ON channel_members (user_id);

CREATE TABLE messages (
  id text PRIMARY KEY,
  -- A global sequence: pages, read markers and "after" all use it, which keeps ordering trivial.
  seq bigserial NOT NULL UNIQUE,
  channel_id text NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  author_id text NOT NULL,
  text text NOT NULL DEFAULT '',
  kind text NOT NULL DEFAULT 'user' CHECK (kind IN ('user', 'system', 'task', 'call-summary', 'notification')),
  thread_of text REFERENCES messages (id) ON DELETE CASCADE,
  reply_count integer NOT NULL DEFAULT 0,
  last_reply_at timestamptz,
  edited_at timestamptz,
  deleted boolean NOT NULL DEFAULT false,
  attachments text[] NOT NULL DEFAULT '{}',
  mentions text[] NOT NULL DEFAULT '{}',
  everyone boolean NOT NULL DEFAULT false,
  refs text[] NOT NULL DEFAULT '{}',
  task_urn text,
  cards text[] NOT NULL DEFAULT '{}',
  actions jsonb,
  call jsonb,
  client_id text,
  -- The URN a Tasks event is about, so a replayed event posts once.
  dedupe_key text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_channel ON messages (channel_id, seq) WHERE thread_of IS NULL;
CREATE INDEX messages_thread ON messages (thread_of, seq);
CREATE INDEX messages_author ON messages (author_id);
CREATE UNIQUE INDEX messages_client ON messages (channel_id, author_id, client_id) WHERE client_id IS NOT NULL;
CREATE UNIQUE INDEX messages_dedupe ON messages (channel_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX messages_search ON messages USING gin (to_tsvector('simple', text));

CREATE TABLE reactions (
  message_id text NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  user_id text NOT NULL,
  emoji text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, user_id, emoji)
);

CREATE TABLE pins (
  channel_id text NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  message_id text NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  pinned_by text NOT NULL,
  pinned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, message_id)
);

-- Who was mentioned where. `active` is false until the author confirmed the mention of somebody who was not
-- in the channel (T-008): an inactive mention notifies nobody and is not in any event.
CREATE TABLE mentions (
  message_id text NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  channel_id text NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  user_id text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  handled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, user_id)
);
CREATE INDEX mentions_user ON mentions (user_id) WHERE handled_at IS NULL AND active;

-- Where a person stopped reading a thread ("mes fils"): set when they open it or answer in it.
CREATE TABLE thread_reads (
  root_id text NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  user_id text NOT NULL,
  read_seq bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (root_id, user_id)
);

CREATE TABLE statuses (
  user_id text PRIMARY KEY,
  presence text NOT NULL DEFAULT 'online' CHECK (presence IN ('online', 'away', 'dnd')),
  text text,
  clear_at timestamptz,
  last_seen_at timestamptz
);

CREATE TABLE notification_settings (
  user_id text PRIMARY KEY,
  settings jsonb NOT NULL
);

CREATE TABLE guests (
  id text PRIMARY KEY,
  channel_id text NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  email text NOT NULL,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'expired', 'revoked')),
  invited_by text NOT NULL,
  user_id text,
  employee_urn text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX guests_open ON guests (channel_id, lower(email)) WHERE status IN ('pending', 'active');
CREATE INDEX guests_user ON guests (user_id);

CREATE TABLE settings (
  id integer PRIMARY KEY CHECK (id = 1),
  channel_creation text NOT NULL DEFAULT 'everyone' CHECK (channel_creation IN ('everyone', 'leads', 'admins')),
  guest_max_days integer NOT NULL DEFAULT 30,
  guest_channel_ids text[] NOT NULL DEFAULT '{}',
  guest_max_active integer,
  call_max_participants integer
);
INSERT INTO settings (id) VALUES (1);

CREATE TABLE default_channels (
  team_id text PRIMARY KEY,
  channel_ids text[] NOT NULL DEFAULT '{}'
);

CREATE TABLE audit (
  id text PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  type text NOT NULL,
  actor_id text NOT NULL,
  subject text,
  detail jsonb
);
CREATE INDEX audit_at ON audit (at DESC);

-- ---- calls ----

CREATE TABLE calls (
  id text PRIMARY KEY,
  title text NOT NULL,
  channel_id text REFERENCES channels (id) ON DELETE SET NULL,
  conversation_id text,
  event_urn text,
  started_by text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  -- Only a hash of the guest link token is kept: the link itself is shown once.
  guest_token_hash text,
  guest_link_expires_at timestamptz
);
CREATE UNIQUE INDEX calls_running_channel ON calls (channel_id) WHERE ended_at IS NULL AND channel_id IS NOT NULL;
CREATE UNIQUE INDEX calls_running_conversation ON calls (conversation_id) WHERE ended_at IS NULL AND conversation_id IS NOT NULL;
CREATE UNIQUE INDEX calls_event ON calls (event_urn) WHERE event_urn IS NOT NULL AND ended_at IS NULL;
CREATE UNIQUE INDEX calls_guest_token ON calls (guest_token_hash) WHERE guest_token_hash IS NOT NULL;

CREATE TABLE call_participants (
  id bigserial PRIMARY KEY,
  call_id text NOT NULL REFERENCES calls (id) ON DELETE CASCADE,
  -- The LiveKit identity: the user id, or `guest:<random>`.
  identity text NOT NULL,
  user_id text,
  name text NOT NULL,
  guest boolean NOT NULL DEFAULT false,
  joined_at timestamptz NOT NULL DEFAULT now(),
  left_at timestamptz
);
CREATE INDEX call_participants_call ON call_participants (call_id);

-- ---- end to end encryption: the MLS delivery service. Nothing here is ever plaintext. ----

CREATE TABLE devices (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  name text NOT NULL,
  platform text NOT NULL CHECK (platform IN ('web', 'desktop', 'ios', 'android')),
  signature_public_key text NOT NULL,
  credential text NOT NULL,
  fingerprint text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX devices_user ON devices (user_id) WHERE revoked_at IS NULL;

CREATE TABLE key_packages (
  id bigserial PRIMARY KEY,
  device_id text NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  user_id text NOT NULL,
  data text NOT NULL,
  last_resort boolean NOT NULL DEFAULT false,
  consumed_at timestamptz
);
CREATE INDEX key_packages_free ON key_packages (device_id) WHERE consumed_at IS NULL;

CREATE TABLE recovery (
  user_id text PRIMARY KEY,
  blob text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE conversations (
  id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('dm', 'group')),
  group_id text NOT NULL,
  created_by text NOT NULL,
  -- Until the first commit is accepted only the creator sees the conversation.
  pending boolean NOT NULL DEFAULT true,
  epoch integer NOT NULL DEFAULT 0,
  last_seq integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  -- For a direct message: the two user ids sorted, so a second one cannot be made.
  dm_key text
);
CREATE UNIQUE INDEX conversations_dm ON conversations (dm_key) WHERE dm_key IS NOT NULL AND NOT pending;

CREATE TABLE conversation_participants (
  conversation_id text NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  user_id text NOT NULL,
  read_seq integer NOT NULL DEFAULT 0,
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX conversation_participants_user ON conversation_participants (user_id);

CREATE TABLE conversation_items (
  conversation_id text NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  seq integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('application', 'commit', 'proposal')),
  epoch integer NOT NULL,
  sender_id text NOT NULL,
  sender_device_id text NOT NULL,
  payload text,
  deleted boolean NOT NULL DEFAULT false,
  client_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, seq)
);
CREATE UNIQUE INDEX conversation_items_client ON conversation_items (conversation_id, sender_device_id, client_id) WHERE client_id IS NOT NULL;

CREATE TABLE welcomes (
  id text PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  device_id text NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  payload text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX welcomes_device ON welcomes (device_id);

-- ---- imports (Microsoft Teams) ----

CREATE TABLE imports (
  id text PRIMARY KEY,
  source text NOT NULL CHECK (source IN ('teams')),
  status text NOT NULL CHECK (status IN ('analysing', 'analysed', 'running', 'done', 'failed', 'cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL,
  progress real NOT NULL DEFAULT 0,
  report jsonb,
  archive bytea
);

-- Notifications posted by other apps: a retry with the same key posts once, per calling app.
CREATE TABLE notification_keys (
  caller text NOT NULL,
  dedupe_key text NOT NULL,
  message_id text NOT NULL,
  PRIMARY KEY (caller, dedupe_key)
);
