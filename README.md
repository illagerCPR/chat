# Aris Chat

English | [简体中文](README.zh-CN.md)

A chat client for the DeepSeek API. By default it is a static site with no application backend: the browser calls the configured API service directly. When self-hosting you can also run the bundled storage service, which keeps conversations in a Docker volume so they survive container rebuilds and image upgrades, or deploy the same app to Cloudflare Workers with D1 and R2 and skip server maintenance entirely.

[Try it online](https://www.illageraris.dpdns.org/chat/), or serve the contents of `pnpm build` from any static host, or open `dist/index.html` locally. Enter your API key in Settings before your first chat.

## Getting started

### Option 1: static site

Serve the build output from any static host; no backend is involved. Conversations live in the browser's IndexedDB, isolated by browser profile and site origin, so clearing site data or switching browsers loses them. Use the export in Settings to keep a backup.

### Option 2: self-host with Docker (conversations in a data volume)

```sh
docker run -d --name chat -p 8080:3000 -v chat-data:/data ghcr.io/illagercpr/chat:latest
```

Open http://localhost:8080. Conversations and attachments are stored in `/data/chat.db` (SQLite) inside the container, backed by the `chat-data` volume, so they survive container rebuilds and image upgrades. Everyone who can reach the instance shares the same conversations.

The [compose.yaml](compose.yaml) in this repository does the same thing:

```sh
docker compose up -d
```

To keep the data files visible on the host instead, point `volumes` at a host directory and give it to the container's `node` user (uid 1000) first:

```sh
mkdir -p ./data && sudo chown 1000:1000 ./data
```

| Variable              | Default | Description                      |
| --------------------- | ------- | -------------------------------- |
| `PORT`                | `3000`  | Listen port                      |
| `CHAT_DATA_DIR`       | `/data` | Directory holding the database   |
| `CHAT_PASSWORD`       | empty   | Enables HTTP Basic Auth when set |
| `CHAT_USERNAME`       | `chat`  | Username for Basic Auth          |
| `CHAT_MAX_FILE_MB`    | `64`    | Maximum stored attachment size   |
| `CHAT_MAX_SESSION_MB` | `32`    | Maximum session JSON size        |

Basic Auth is only safe behind an HTTPS reverse proxy; over plain HTTP the credentials travel in clear text.

Backups: Settings can always export every conversation as a ZIP that any deployment can import. To back up the volume itself:

```sh
docker run --rm -v chat-data:/data -v "$PWD":/backup alpine tar -czf /backup/chat-data.tgz -C /data .
```

### Option 3: Cloudflare (Workers + D1 + R2)

For an always-online instance without running a server yourself: static assets are served by Cloudflare Workers Assets, conversations live in D1 (SQLite), and original attachments live in R2. The code is in [worker/index.ts](worker/index.ts) and reuses the same storage interface as the self-hosted build.

Prerequisites: a Cloudflare account, and **R2 enabled** in the dashboard (it asks for a payment method; 10 GB of storage and 1 million Class A operations per month are free).

```sh
wrangler login
wrangler r2 bucket create aris-chat-files
pnpm db:migrate:remote     # create tables: wrangler d1 migrations apply aris-chat --remote
pnpm deploy:cf             # build and publish the Worker (assets included)
```

The D1 database `aris-chat` already exists and its `database_id` is committed in [wrangler.jsonc](wrangler.jsonc). Deploying to another account starts with `wrangler d1 create aris-chat` and swapping that id.

After deploying, attach a custom domain to the Worker. **If you plan to put Cloudflare Access in front of it**, note that Access only covers custom domains: the `*.workers.dev` hostname bypasses it. Close that hole with a password too:

```sh
wrangler secret put CHAT_PASSWORD
```

The password only guards `/api/*`: static assets are served straight from the CDN, so they neither reach the Worker nor count against its request quota, and they are not protected. All conversation data sits behind `/api`.

Local development needs no real Cloudflare resources — `wrangler dev` runs a local D1 and R2:

```sh
pnpm build
pnpm db:migrate:local
pnpm dev:cf                # port 3000, which is where pnpm dev proxies /api
```

Continuous deployment: [.github/workflows/cloudflare.yml](.github/workflows/cloudflare.yml) runs type check → lint → build → D1 migrations → deploy on every push to `main`. Set `CLOUDFLARE_API_TOKEN` (use the "Edit Cloudflare Workers" template, then add R2 Edit) and `CLOUDFLARE_ACCOUNT_ID` in the repository secrets; without a token the deploy steps are skipped instead of failing.

Differences from the self-hosted build (platform limits, not settings):

- A single session body is capped at 2 MB (the D1 row limit; the app caps it at 1.9 MB) and saving past it returns an explicit error;
- A single attachment is capped at 25 MB (Workers have 128 MB of memory per isolate);
- Free plan limits: 500 MB per D1 database, 10 GB of R2 storage, and 100,000 Worker requests per day; a request that exceeds 10 ms of CPU fails with error 1102 on the free plan.

To move existing conversations, use Settings → Import: a fresh deployment starts with an empty database.

### Option 4: run from source

Local development, working with all three storage backends, and Android builds are covered in [docs/development.md](docs/development.md).

## Android app

Signed builds (`ArisChat-X.Y.Z.apk`, minSdk 26) are attached to GitHub Releases. The web app is bundled inside the APK and conversations plus memory stay on the device; no hosted site or Chrome is involved. Connecting to a self-hosted server for sync is not supported yet. Packaging, signing, and known limitations are documented in [docs/android.md](docs/android.md).

## Features

- Multiple conversations with automatic titles, renaming, and deletion; edit prompts, regenerate replies, and switch between message branches.
- Search conversations by title and message content (⌘/Ctrl+K or the sidebar magnifier) and jump straight to a hit; the profile menu links to the mobile app download page.
- Streaming replies, deep thinking, smart search, link reading, and source citations; stop generation or continue eligible replies.
- Upload, paste, or drag and drop attachments; use voice input and read replies aloud. A live audio spectrum appears in the first row of the input area while recording on mobile.
- Markdown, syntax highlighting, KaTeX math, and Mermaid diagrams.
- Simplified Chinese and English, light and dark themes, mobile layouts, location settings, and chat history import and export.
- Optional server-side storage: conversations and attachments persist in a SQLite data volume, with optional password protection.
- Long-term memory (off by default): build a user profile from existing chats, then let later conversations consult and update it automatically. Memory lives next to conversations and stays editable and exportable in Settings.
- Custom providers: point the app at DeepSeek-compatible, Anthropic Messages, OpenAI Chat Completions, or OpenAI Responses endpoints, with per-provider keys, models, system prompts, and capability switches; web search, voice, and balance always use the official DeepSeek service, so they work on third-party endpoints too.

## Providers

Settings → Providers holds a list of API configurations. The built-in DeepSeek entry is always present, with its URL, model ID, and protocol pinned to the official configuration (`/anthropic/v1/messages`, `/anthropic/v1/files`, `/models`); only its API key, system prompt, and capability switches can change. Additional entries can use one of four protocols (new providers default to OpenAI Chat Completions compatible):

- **DeepSeek compatible** — DeepSeek's Anthropic extensions. A site root or a path containing `/anthropic` (e.g. `https://api.deepseek.com`, `…/anthropic/v1`) is completed to `/anthropic/v1`: attachments work, and web search plus link reading run through DeepSeek server tools on the endpoint itself.
- **Anthropic compatible** — the standard Anthropic Messages API (`POST /v1/messages`), with versioned paths and pasted `/messages` endpoints normalized automatically. Attachments are unavailable and web search falls back to the official retrieval described below.
- **OpenAI Chat Completions compatible** — `POST /v1/chat/completions` with streaming replies. Enter either the root URL or a `/v1` URL; `/v1/chat/completions` is filled in automatically. Chat and inline images are supported: images are sent as data URLs, and reasoning returned by the endpoint (`reasoning_content` or `reasoning`) is displayed. Document attachments (PDF, Word) cannot be sent over this protocol.
- **OpenAI Responses compatible** — `POST /v1/responses` with streaming replies and `instructions` + `input` request bodies. Reasoning summaries returned by the endpoint are displayed as thinking blocks. Images are sent as data URLs; document attachments are unavailable.

**Fetch models** on any custom provider fills the model ID from `GET /v1/models`. Each provider has its own base URL, API key, model ID, system prompt, and capability switches for attachments, deep thinking, web search, voice, and balance. Only enabled capabilities appear in the interface, and disabled ones are left out of request bodies, so an endpoint that implements a subset of the API keeps working. When deep thinking is on, the app sends the protocol's reasoning parameter: `reasoning_effort: "medium"` for Chat Completions, `reasoning: { "effort": "medium" }` for Responses, and `thinking` for the Anthropic-style protocols.

**Session ID compatibility (CommandCode)** — for providers that require a per-conversation session ID (such as CommandCode), turn on the switch in the provider editor. Requests carry the conversation's stable ID in the request body (`prompt_cache_key` for the OpenAI protocols, `metadata.user_id` for the Anthropic-style protocols, plus generic `session_id` fields), and the Anthropic protocol sends only the browser-CORS-friendly `Authorization: Bearer` header so the app can still call these endpoints directly from the browser.

The provider settings also include a **Command Code** preset: it fills in `https://api.commandcode.ai/provider/v1`, the OpenAI Chat Completions protocol, the `deepseek/deepseek-v4.1-flash` model, and turns Session ID compatibility on. Enter your API key to start using it; you can switch its protocol to Anthropic or OpenAI Responses while keeping the same base URL.

### System prompt

The system prompt is stored per provider, edited under **API Key**, and saved when the field loses focus. The default depends on the provider: the built-in DeepSeek uses "该助手为DeepSeek，由深度求索公司创造。", while every other endpoint defaults to empty, meaning no `system` is sent. The built-in entry can be edited too; **Restore default** brings its default back.

- Saving an empty prompt means no system prompt is sent at all, which differs from using the default: only the latter follows later changes to the default text.
- The prompt is sent with every request; with web search enabled on a third-party endpoint the retrieval summary is appended to the same `system` block (prompt first, separated by a blank line). OpenAI Chat Completions-compatible endpoints still carry a single `system` message and Responses-compatible endpoints put it in `instructions`, so gateways that accept only one keep working.

### Official capabilities

Web search, voice (input and read-aloud), and balance are served by DeepSeek itself, regardless of the provider in use — even while chatting with a third-party model, those requests still go to `api.deepseek.com` with the **official API key** at the bottom of the provider settings. Leave it empty to reuse the built-in DeepSeek key; when neither exists, the three capabilities are greyed out and their controls disappear from the input area.

On third-party endpoints (Anthropic, OpenAI Chat Completions, and OpenAI Responses compatible), web search runs as a pre-pass: one official retrieval request, then the results are folded into the main request as context — the `system` field for Anthropic-style protocols, `instructions` for Responses, the first `system` message for Chat Completions — with source cards shown as usual. A failed retrieval does not interrupt the answer; the app only notes that this round had no search results. Only DeepSeek-compatible endpoints (official, or a proxy that forwards to it) execute search themselves.

Switching a provider to a third-party endpoint turns the web search, voice, and balance switches on automatically; each of them can still be turned off in the settings.

Conversation titles are generated after the first reply: the built-in DeepSeek provider reads the `title` extension field, while other endpoints send one extra lightweight request to the current model. A failed attempt is silent — the conversation stays untitled until you rename it, and a renamed conversation is never overwritten.

Two constraints come from calling the endpoint straight from the browser:

- The endpoint must allow cross-origin requests.
- An HTTPS page cannot call an `http://` endpoint. Serve local models behind an HTTPS reverse proxy, or open the app over HTTP.

## Data and storage

Your provider settings and interface settings are always stored in the browser's localStorage. Keys are kept per provider and never sent anywhere except that provider. Where conversations live depends on how the app is deployed:

- Static site: conversations and original attachments are stored in the browser's IndexedDB, isolated by browser profile and site origin.
- Self-hosted Docker: conversations and attachments are stored in `/data/chat.db` on the server and persisted by the data volume; the browser only keeps page state, so any browser or device that reaches the instance sees the same conversations.
- Cloudflare: conversation bodies and attachment metadata live in D1 while original attachments live in R2; the browser again keeps only page state, so every visitor shares the same conversations.

In all three cases, sending messages, uploading attachments, and using speech features send the relevant content to the configured API service.

Memory is stored the same way as conversations (IndexedDB, SQLite, or D1, in the same database when self-hosting or on Cloudflare) and is imported and exported separately from the chat-history ZIP. When memory is on, every request appends the user profile and relevant entries to the system prompt sent to the current provider, and organizing memory after a reply costs one additional light request.

History import and export in Settings use ZIP archives. Before importing you can pick the chats to bring in and choose to add them to existing chats (local chats with the same id are skipped) or to replace all current chats and attachments. Exports can likewise include only the chats you select. Archives contain conversations and locally available original images, but exclude API keys, settings, and original non-image attachments. See the [history import/export documentation (Chinese)](src/services/chat/history/README.md) for the archive format and preservation details.

Settings → Data → Delete all chats clears all conversations, original attachments, and unsent drafts after confirmation. It stops ongoing replies and returns to a new chat. Your API key and settings are preserved and memory is left untouched (clear it separately under Settings → Memory); files already uploaded to the API service are not deleted. When self-hosting, this clears the server database rows, not the database file inside the volume.

## Documentation

| Document                                                 | Contents                                                        |
| -------------------------------------------------------- | --------------------------------------------------------------- |
| [docs/](./docs/README.md)                                | Documentation index                                             |
| [architecture.md](docs/architecture.md)                  | Layers, message tree and streaming, providers, memory           |
| [storage.md](docs/storage.md)                            | Storage backends, `/api` contract, schema, migrations           |
| [development.md](docs/development.md)                    | Local development, storage setup, mock endpoints, Android build |
| [deployment.md](docs/deployment.md)                      | Static hosting, Docker, and Cloudflare deployment               |
| [memory.md](docs/memory.md)                              | Memory behavior, data format, privacy boundaries                |
| [android.md](docs/android.md)                            | Android packaging, signing, limitations                         |
| [releases.md](docs/releases.md)                          | Versioning and automated release publishing                     |
| [history/README.md](src/services/chat/history/README.md) | Chat history archive format                                     |
| [server/README.md](server/README.md)                     | Server-side layout and backend differences                      |

## License

[MIT](LICENSE). The build copies the license to `dist/LICENSE`; include it when distributing the app. Third-party dependencies are subject to their own licenses.
