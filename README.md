<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
    <img alt="Tunako Chat" src=".github/assets/logo.svg" height="48">
  </picture>
</p>

**Team chat and video calls.** Tunako Chat is one of the sixteen apps of [Tunako](https://tunako-app.github.io/landing/), a suite of business apps with one account, one look, and links between the apps instead of copies, made by the team behind [Invoicerr](https://invoicerr.app).

> [!NOTE]
> Tunako Chat is in development: the first version below runs, but nothing here is a promise of a date.

## What works now

Everything below is built and covered by integration tests against the real PostgreSQL, NATS, OpenFGA and LiveKit.

- **Channels**, public (readable by the whole organization without joining, found in the directory) and private (members only), with owners, a roster, a directory with search, archive and delete (the Drive folder is kept 90 days), a "Tunako" channel per person where the other apps post cards with buttons. Rights are OpenFGA's (`channel`, `message`, `conversation`, `call`).
- **Messages** in Markdown, threads, reactions, edits ("modifié"), deletes (journal without the text), pins, unread counters and the read marker ("nouveaux messages", mark as unread), mentions with the "not in the channel, add?" proposal (nobody is notified before the author confirms), `@canal`, "mes fils", "mes mentions", the 24 h "à traiter" list for Home, search in the channels (prefix, author, channel, date, has a file) limited to what the caller may read, presence, a status message, notification levels and quiet hours.
- **Files and cards.** A file is deposited in the Drive folder of the channel and the message keeps its URN; URNs and known app URLs in a message become live cards through each app's `/api/refs/describe` (a card the reader may not open shows "accès refusé", a deleted or quarantined one says so). Chat serves its own cards for channels, messages, conversations and calls, and the discussion thread of any object of any app (`GET/POST /api/threads`).
- **Calls on LiveKit** (self-hosted, Apache-2.0, no third party): start from a channel, a conversation, a Mail event or on its own; Chat signs the LiveKit token, enforces the participant cap (the admin's, never above an estimate of what the server holds), tracks who is there from LiveKit's webhooks, ends the call, posts the summary (duration and names) in the channel and publishes `chat.call.ended`. **External guests** join through an opaque room link that needs no account, ends with the call and lasts 24 hours at most; making a new link revokes the old one.
- **Direct messages and groups, end to end encrypted with MLS** (RFC 9420, `ts-mls`, ciphersuite `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519`). Chat is only the delivery service: one credential per device, key packages (claimed one per device, last-resort package never consumed), opaque ciphertext with a server sequence number per conversation, welcomes, an epoch rule for commits, content-free notices for the unread counters and push. The server never holds a word of a message (a test dumps every row of every table and checks). The client side is in `web/src/e2ee`: enrolment, key packages, create/join/send/receive, edits, reactions and deletes inside the ciphertext, a local search index, safety numbers, adding and removing devices, a recovery bundle encrypted with a key the server never has. Two and three devices are tested against the real server.
- **People and ID**: default channels per team (added on arrival, removed on a change of team), departures (private channels left, name shown as "ancien salarié", sessions closed), guests of a channel through People and ID (invitation, activation by `id.user.created`, expiry by `id.user.disabled` or a sweep, the admins told in their To do list).
- **Tasks**: the card of a task made from a message, announcements in a channel linked to a project, "Marquer comme fait" notifications, reminders and handovers in the "Tunako" channel.
- **Admin**: who may create channels, guest rules, call participant cap and a capacity estimate, default channels, all channels (numbers, no content), guests, the journal, who has enrolled a device, the Teams import. The limits of end to end encryption are shown and cannot change.
- **UI** (French, following the validated mockups): sidebar, channel with tabs and thread panel, direct message with the verification panel, directory and channel creation, search (channels on the server, conversations on the device), my threads and mentions, call room, guest page, settings, admin, a phone layout.

Not built yet:

- **Private chats in the Microsoft Teams import** (CHAT-062). The import endpoints exist and work for channels, threads and messages from a JSON file shaped like Graph's chat export (`{ "channels": [{ id, displayName, description, messages: [{ id, createdDateTime, from.user.{displayName,userPrincipalName}, body.content, attachments, replies }] }], "chats": [...] }`): analysis report, original authors (the part of the address before `@` must be an ID user id, otherwise the message is attributed to Tunako with the name in the text) and dates, running twice never duplicates. Private chats are counted in the report and never written: importing them means the server encrypting for the participants' devices, which needs the server to act as an MLS client. Files are not moved to Drive yet.
- V2 items of the spec: recording and transcription of calls, scheduled messages, saved messages, voice messages, retention rules, legal hold, JSON export, webhooks, AI.
- Push notifications (the stream and the hub's inbox carry the notices; the push channel itself is Home's).
- A native mobile app: the web app has a phone layout.

## Run it locally

Needs Node 22.22+ (or 24), Docker, and a checkout of [tunako-app/platform](https://github.com/tunako-app/platform) next to this one (`../platform`, built: `npm ci && npm run build`).

```sh
# 1. the shared services (PostgreSQL :5132, NATS :5122, OpenFGA :5180, Meilisearch :5177)
(cd ../platform && npm run stack:services && npm run seed)

# 2. the call engine: LiveKit in dev mode, signalling on :5134 (run `npm run dev:env` once first, see below)
docker compose -f compose.dev.yaml up -d

# 3. Chat
npm install
npm run build
npm start                     # http://localhost:5101 (API under /api, SPA at /)
npm test                      # integration tests against the services above
```

While developing the SPA: `npm run dev:web` (Vite on :5173, proxying `/api` to :5101). Sign-in goes through Tunako ID (`http://localhost:5100`); the tests sign their own tokens with a local JWKS and publish synthetic events, so they need neither ID nor the other apps.

LiveKit's API key and secret are random: `npm run dev:env` creates `.env.dev` once (gitignored) and writes `dev/livekit.generated.yaml` (gitignored) from them; compose, `npm start` and the tests read the same values. Nothing secret is committed. LiveKit calls Chat back at `http://host.docker.internal:5101/api/livekit/webhook` (who joined, who left).

> LiveKit lives in this repository's `compose.dev.yaml` for now. It should move to the platform stack (`platform/stack/compose.yaml`) once the platform owns it.

## Environment variables

The kit's own variables apply (`DATABASE_URL`, `NATS_URL`, `OPENFGA_URL`, `OIDC_ISSUER`, `OIDC_JWKS_URL`, `TUNAKO_ORG`, `TUNAKO_APPS`, `HOST`, `PORT`, `OUTBOX_RELAY`...). Chat adds:

| Variable | Default | What it does |
| --- | --- | --- |
| `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | none (required) | The key pair shared with the LiveKit server. Locally `npm run dev:env` creates them in `.env.dev` |
| `LIVEKIT_URL` | `ws://127.0.0.1:5134` | What browsers connect to (`wss://` in production) |
| `LIVEKIT_API_URL` | `LIVEKIT_URL` with `http` | What this server calls for the room API |
| `MAINTENANCE_SECONDS` | `60` | Sweeps: guest expiry, call links past 24 h, calls nobody is in, purge of deleted channels. `0` = never |
| `CHAT_BACKGROUND` | on | `off` stops the sweeps in this process |

## Calls and the end to end encryption, in one paragraph each

**Calls.** One room per call, named after the call id. The server decides who may join, signs a LiveKit token (the user id as identity, rights to publish audio, video and screen, nothing else) and learns who is in from LiveKit's signed webhooks. A call from a conversation is encrypted in transit, **not** end to end, and says so. The summary of such a call cannot be written into the conversation (the server cannot add a plaintext item to ciphertext), so each person who was in it gets it in their "Tunako" channel.

**Encryption.** A device makes its own keys; its basic credential is `<userId>/<deviceId>` and the server checks it names the caller. Other devices accept a group member only when Chat lists that device with the same signature key. History does not survive a lost device by design (forward secrecy): the recovery bundle is the local history encrypted with a key shown once. The limits, the same for everybody: the admin cannot read, export or recover; a legal hold freezes the ciphertext without opening it.

## Image

Pushing a tag `v*` (for example `git tag v2026.12.1 && git push origin v2026.12.1`) runs `.github/workflows/release.yml`,
which publishes `ghcr.io/tunako-app/chat:<version>` and `:latest` for `linux/amd64` and `linux/arm64`, with a provenance
attestation. The image listens on port 5101.

## The mark

<img src=".github/assets/mark.svg" width="64" height="64" alt="">

Two messages: the other person's slides to its side. Every Tunako app cuts the same rounded plane along the same two faults, and the piece that says what the app does takes its family colour, here the Talk family. The logos come from the [brand repository](https://github.com/tunako-app/brand).

## The sixteen apps

| | App | What it is |
| --- | --- | --- |
| <img src="https://raw.githubusercontent.com/tunako-app/chat/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Chat](https://github.com/tunako-app/chat) | Team chat and video calls. |
| <img src="https://raw.githubusercontent.com/tunako-app/mail/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Mail](https://github.com/tunako-app/mail) | Mail, calendars, contacts and booking pages. |
| <img src="https://raw.githubusercontent.com/tunako-app/crm/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako CRM](https://github.com/tunako-app/crm) | Client accounts, contacts and the sales pipeline. |
| <img src="https://raw.githubusercontent.com/tunako-app/ai/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako AI](https://github.com/tunako-app/ai) | One AI chat for the whole company. |
| <img src="https://raw.githubusercontent.com/tunako-app/docs/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Docs](https://github.com/tunako-app/docs) | Documents, spreadsheets and presentations. |
| <img src="https://raw.githubusercontent.com/tunako-app/notes/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Notes](https://github.com/tunako-app/notes) | Collaborative pages, wiki and notes. |
| <img src="https://raw.githubusercontent.com/tunako-app/drive/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Drive](https://github.com/tunako-app/drive) | File storage, sharing and archiving. |
| <img src="https://raw.githubusercontent.com/tunako-app/tasks/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Tasks](https://github.com/tunako-app/tasks) | Tasks and projects. |
| <img src="https://raw.githubusercontent.com/tunako-app/forms/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Forms](https://github.com/tunako-app/forms) | Internal and public forms and surveys. |
| <img src="https://raw.githubusercontent.com/tunako-app/home/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Home](https://github.com/tunako-app/home) | The start page that links every app. |
| <img src="https://raw.githubusercontent.com/tunako-app/expenses/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Expenses](https://github.com/tunako-app/expenses) | Expense reports. |
| <img src="https://raw.githubusercontent.com/tunako-app/people/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako People](https://github.com/tunako-app/people) | Simple HR. |
| <img src="https://raw.githubusercontent.com/tunako-app/vault/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Vault](https://github.com/tunako-app/vault) | A password manager for teams. |
| <img src="https://raw.githubusercontent.com/tunako-app/id/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako ID](https://github.com/tunako-app/id) | One account for every app. |
| <img src="https://raw.githubusercontent.com/tunako-app/devices/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Devices](https://github.com/tunako-app/devices) | Company computers, set up and signed in with Tunako ID. |
| <img src="https://raw.githubusercontent.com/tunako-app/sign/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Sign](https://github.com/tunako-app/sign) | Electronic signature of documents. |

## Licence

[AGPL-3.0-only](LICENSE). The Tunako name and logos are not licensed for reuse.
