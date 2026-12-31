# openbrain

[![openbrain on Glama](https://glama.ai/mcp/servers/getengramkit/openbrain/badges/score.svg)](https://glama.ai/mcp/servers/getengramkit/openbrain)

Every AI tool you use starts from zero: what you told one assistant, the next never heard. openbrain is one
long-term memory they all share: an append-only Postgres table, an MCP server any model can use, a dashboard
for people (search, jot, metrics) and Slack capture.

Licensed under the [Functional Source License, FSL-1.1-ALv2](LICENSE): use it, change it and run it yourself for
anything except a competing product or service. Each release becomes Apache 2.0 two years after it ships, see
[License](#license). Prefer not to run it yourself? Hosted brains are at
[engramkit.com](https://engramkit.com).

Memories are never edited. A wrong or outdated memory is **superseded** by a new one (or **retracted**),
and the old version stays in its history.

Several people can share one brain. Each person has their own space, and **shared spaces** they are members of:
the **household**, which everyone is in, and any space a person makes for a project or a group. Postgres
row-level security keeps everyone to their own space and the shared spaces they are in, whatever the app does.

## 1. Run it

```sh
git clone https://github.com/getengramkit/openbrain.git && cd openbrain
cp .env.example .env
# In .env, set POSTGRES_PASSWORD, APP_DB_PASSWORD and SESSION_SECRET, each to its own: openssl rand -hex 32
# Leave the rest empty.
docker compose up -d --build --wait
```

- Dashboard: http://localhost:8787 (login required, see step 2)
- MCP endpoint: http://localhost:8787/mcp (bearer token)
- REST API: http://localhost:8787/api/memories (bearer token)

<details><summary>What runs</summary>

- `db`: Postgres 18 with pgvector, port 5433 on localhost only. `db/init/01-roles.sh` creates the
  `openbrain_app` role and the `openbrain` and `openbrain_test` databases the first time the volume is created.
- `migrate`: applies `db/migrations` with dbmate, then exits.
- `app`: the Node server (`src/server.ts`). It connects as `openbrain_app`, which can read and add memories but has no UPDATE or DELETE on them; deleting a space or an end user goes through a database function. `/healthz` says the process is up; `/readyz` also needs the database to answer, for readiness probes.
- `ollama`: CPU-only embeddings (`nomic-embed-text`) so search also matches by meaning. New memories are
  embedded within ~15 seconds; until then, and whenever Ollama is down, search uses keywords only.
</details>

## 2. People and logins

Account 1 (named `owner` until renamed) holds everything stored before accounts existed and is the **brain owner**,
who manages every shared space; `household` is the shared space everyone is in. The account script needs Node 24 or later.

```sh
npm install
npm run account -- list
npm run account -- rename owner alice
npm run account -- add bob
npm run account -- token bob            # prints bob's token once; only its hash is stored
npm run account -- password bob         # prompts twice; adds SESSION_SECRET to .env if missing
docker compose up -d app
```

The app listens on localhost only. To reach it from your other devices, put a reverse proxy or a VPN in front of
it, for example Tailscale (once; it persists across reboots):

```sh
sudo tailscale serve --bg --https=443 http://127.0.0.1:8787
```

Upgrading a single-user install: `npm run account -- token owner --from-env` and `... password owner --from-env`
keep the existing `OPENBRAIN_TOKEN` and `DASHBOARD_PASSWORD_HASH`, so connected tools keep working.

### Shared spaces

A person makes a shared space with a name (a lowercase slug no account has), a label, and members chosen from the
brain's people, and manages it. A space with only its maker in it is a private space, for a project.

| | Their own space | A shared space they are in | A shared space they are not in |
|---|---|---|---|
| Read, remember into | them | its members | no one (the brain owner neither, until they add themselves) |
| Supersede | them | its members | no one |
| Retract | them | whoever wrote the memory's first version, the space's manager, the brain owner | no one |
| Relabel, add or remove members, archive, delete | — | its manager, the brain owner | the brain owner |
| Hand to another member | — | its manager, the brain owner | the brain owner |
| Leave | — | any member but the manager (who hands the space on first) | — |

- The household is a shared space too. Every person is in it, a new person joins it, and its name stays
  `household` (file_task files there), so it can be relabelled but never archived or deleted. The brain owner manages it.
- A member who is removed stops seeing the space; what they wrote there stays in it.
- An archived space is read-only. A space is deleted only while it holds no memories; archive one that has some.
- Agents, apps and end users are never members of a shared space (beyond an agent's household exception below).
- Row-level security enforces all of it. `openbrain_app` changes spaces only through security-definer functions
  (`create_space()`, `relabel_space()`, `add_space_member()`, `remove_space_member()`, `archive_space()`,
  `delete_space()`) that check who is asking, and lists them with `my_spaces()`.

```sh
npm run account -- space list
npm run account -- space add garden alice The garden      # alice manages it
npm run account -- space members garden bob carol         # adds them, then lists the members
npm run account -- space rename household Our place
npm run account -- space remove-member garden carol
npm run account -- space manager garden bob             # bob manages it now
```

The script acts as the brain owner (as the manager, for `add`), through the same functions as the API.

Removing a person from the brain takes them out of every shared space, the household included. The brain owner
takes over (and joins) the spaces they managed, and every token, password and Open WebUI email of theirs stops
working. They can't be put in a space again, not even by the database owner. Their account and what they wrote stay.
Only the brain owner removes people, never themselves, and only through the script (`remove_person()`). The
migration that added this won't roll back while a removed person exists.

```sh
npm run account -- remove carol
```

### Documents

A person can add Markdown and text files for reference (runbooks, policies, a handbook), and search finds the right
section of them. Off until the brain owner turns it on. Off, nothing is added or found, and the files stay until deleted.

```sh
B=http://localhost:8787/api/documents; H="authorization: Bearer $OPENBRAIN_TOKEN"
curl -X PUT -H "$H" $B/settings -d '{"on": true}'      # the brain owner; GET says whether it is on, and what it holds
# Add files, or replace those at the same paths. Each answers added, replaced, unchanged or refused (with the reason).
curl -H "$H" $B -d '{"space": "household", "files": [{"path": "runbooks/backups.md", "content": "# Restoring\n..."}]}'
curl -H "$H" "$B/search?q=how+do+I+restore+a+backup"   # up to three sections, or none; &space= searches one space
curl -H "$H" $B/sections/<id>                          # one whole section
curl -H "$H" "$B?limit=100"                            # the list, a page at a time: pass next back as after
curl -H "$H" "$B?q=boiler"                             # only files with that in their path or title, or that say all those words
curl -H "$H" $B/export                                 # every file, as it was added
curl -X DELETE -H "$H" $B/<id>                         # one, or without an id every one you may delete (?space=)
```

- A document in your own space is yours alone. One in a shared space is its members' to read, and any member adds.
  Whoever added it, the space's manager and the brain owner (when they are in the space) replace or delete it.
- A request holds up to 100 files and 1 MB. A file that looks like it contains a secret is refused, by line.
- A section is found only when it is close enough in meaning to the question. Until a section is embedded, or while the
  embedder is down, it needs more than half the question's words instead. The question is never logged.
- Sections are embedded one at a time in the background. `SECTION_EMBED_URL` names a llama-server of their own, running
  the same model, so a big upload doesn't slow the one that searches use. Without it, on a small CPU, every search takes
  one to two seconds and often matches by words only until the upload is embedded (with one CPU, about a second a section).
- `DOCUMENT_SECTION_LIMIT` sets the most sections the whole brain holds. A file that would pass it is refused, with the
  count. With 0 documents can't be turned on, and any already there can only be exported and deleted. Unset
  or `unlimited`, there is no limit.
- `DOCUMENT_MONTHLY_ALLOWANCE` sets how much docs work the whole brain does in a calendar month (UTC): one unit is a section
  embedded or a second spent reading a linked site, the waits between its pages included and at least one a request,
  whether or not the page changed. It counts work, not what is kept, so
  deleting gives nothing back. When it is used up, files are still taken and found by their words, and the rest of their
  sections are embedded next month; linking and refreshing answer 429 with the date they work again; and a site being read
  stops there and keeps what it has. `GET $B/settings` says how much is used and when the count starts again. Embedding
  everything again for another model takes none of it. Unset or `unlimited`, there is no allowance and nothing is counted.
- Agents, apps and end users have no documents, and the MCP tools don't add or search them.

A documentation website can be linked by its address. Its pages become documents: search finds them, with each page's
address in `url`, under the same permissions and the same limit.

```sh
curl -H "$H" $B/sites -d '{"url": "https://docs.example.com/guide", "space": "household", "rightToCopy": true}'   # read in the background
curl -H "$H" $B/sites                                  # each site, how its reading went and how many pages it has
curl -X POST -H "$H" $B/sites/<id>/refresh             # read it again: changed pages replaced, pages now gone deleted
curl -X DELETE -H "$H" $B/sites/<id>                   # the site and its pages
```

- `rightToCopy` says that you have the right to copy the site into the brain and are responsible for it. Without it the site
  is refused. The site keeps who linked it and when they confirmed that (`addedBy`, `confirmedAt`).
- The pages read are those the site's `llms.txt` lists, then those its sitemap adds, or with neither, the links on the page
  given; only on that site and under that address, up to 300, one a second or slower if its `robots.txt` says so.
  `robots.txt` is obeyed. Files that hold a whole site, such as `llms-full.txt`, aren't read as pages, nor are translations
  of a page already read.
- Only public websites over HTTPS on the usual port are read. A private, loopback or link-local address is refused, also
  behind a name or a redirect. `DOCUMENT_SITE_HOSTS` (`wiki.lan,docs.lan:8443`) names private hosts that may be linked:
  anyone who may add documents can then read what those hosts serve without a sign-in. Unset, there are none.
- A brain's sites are read one at a time, and are read again only when someone asks. Pages aren't checked for secrets,
  since anyone can read them. The export holds the sites' addresses, not their pages.

### Limits on a tool

A client token reaches everything its person does until its tool is limited to certain spaces, each with an access:

- `read`: reads its memories and documents.
- `tasks`: reads them, and files new tasks (`file_task`), but saves nothing else there.
- `write`: reads and saves, and adds, replaces and deletes documents.

```sh
npm run account -- limit alice --client claude-code-laptop alice=write household=tasks   # alice is her own space
npm run account -- limit alice --client garden-bot garden=write                          # one project, nothing else
npm run account -- limits
npm run account -- limit alice --client garden-bot --clear
```

Restrictive row-level security policies enforce the limits, so nothing a model is told or sends gets past them, and
they only narrow what the person may do. A limited tool also can't make or manage spaces, or turn documents on or off.
Limits belong to the tool (the client name), so a new token for it keeps them, and they apply from its next request. For
a project with access of its own, make it a space and limit its tools to it; a tag only labels memories. A person's own
token (no `--client`) and the dashboard have no limits. The migration that added this won't roll back while a tool is
limited.

### Showing your memories in a dashboard on another site

A dashboard elsewhere can draw your memories from your browser, straight from this brain. Set `DASHBOARD_ORIGIN` to its
origin (one https origin); unset, no other site's pages can call the API. It needs a token of its own that only reads,
limited to the spaces you want it to show:

```sh
npm run --silent account -- token alice --client dashboard
npm run account -- limit alice --client dashboard alice=read household=read
```

The dashboard may use the token itself, or connect with it once: `POST /api/dashboard-connections` with the token and
`{"publicKey": "<base64url>"}`, the raw 32-byte Ed25519 public key of a key pair the dashboard's page holds (a JWK's
`x`), answers `201 {"id"}`. The brain keeps that key with the connection, as SSH keeps an authorized key, and from then on
the page signs its own short proofs with the private half: a compact JWS with header
`{"alg": "EdDSA", "typ": "dashboard-proof+jwt", "kid": "<connection id>"}` and claims `{"iat", "exp", "aud"}`, good for
at most five minutes (`src/proofs.ts`). `aud` is the origin of the address the page sends it to, such as
`https://brain.example.com` (scheme, host and port, lowercase, no path), and the brain takes a proof only for its own,
the origin of `PUBLIC_URL`, so a proof sent to any other address is no use here. Set `PUBLIC_URL` to the address the
dashboard reaches the brain at: unset or different, the brain refuses its proofs and says which address they were for.
A proof goes where the token would, reads as the token does, and writes nothing; all it
may change is to end its own connection (`DELETE /api/dashboard-connections/:id`), while the token may end any of its
connections. The brain fetches nothing from the dashboard and trusts no key but the one each connection was made with, so
the dashboard's servers can't open your brain unless they also hold that private key. How the dashboard keeps it is up
to the dashboard: whoever controls the page your browser runs can read what the token can while it is open, so connect
only one you trust, and otherwise use the token itself. Each connection is its own: connecting again makes another, and
a new key means a new connection. Revoking the token ends its connections, and one whose token may do more than read is
refused until it only reads again. The brain needs to be reachable by your browser, not by the dashboard's servers, so an
address on your own VPN works if your browser can open it over HTTPS. Nothing else needs setting.

### Agents

An agent account is a chat model's own memory, for a model you don't want reading everyone's (a local model in
Open WebUI, for one). It signs in with client tokens only. It reads and writes its own space, reads
the household memories tagged `agent-readable` and the household tasks it filed, and may file new household
tasks. It can't supersede or retract any household memory or see any person's. Row-level security enforces
all of this, not the app. To read or edit its memories yourself, give your own tool a client token for it:

```sh
npm run account -- add assistant --agent
npm run --silent account -- token assistant --client open-webui-assistant   # the model's connection
npm run --silent account -- token assistant --client alice                   # yours, to read it
```

### Developer API

An app account is a developer's key: one brain can hold the private memories of every person who uses the
developer's app. The key creates end users over HTTP, one insert each (two thousand take about a second), and
then acts for one of them per request, named in the `X-End-User` header by the app's own id for that person
(1 to 128 printable ASCII characters, no spaces: a user id, an email, `auth0|...`, a UUID).

```sh
npm run account -- add myapp --app
npm run --silent account -- token myapp --client myapp-prod      # the developer's key
```

```sh
KEY=...   # the app's client token
# Create an end user: 201 when new, 200 when it already exists. Returns {id, account, disabled, createdAt}.
curl -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"id":"user-4821"}' https://brain.example/api/end-users
# List them, a page at a time: {endUsers, next}. Pass next back as after.
curl -H "Authorization: Bearer $KEY" 'https://brain.example/api/end-users?limit=100'
# Disable one (its key requests get 403; its memories stay), or enable it again.
curl -X POST -H "Authorization: Bearer $KEY" https://brain.example/api/end-users/user-4821/disable
curl -X POST -H "Authorization: Bearer $KEY" https://brain.example/api/end-users/user-4821/enable
# Look one up, export everything it stored, or erase it (each 404 for an id the app doesn't have).
curl -H "Authorization: Bearer $KEY" https://brain.example/api/end-users/user-4821
curl -H "Authorization: Bearer $KEY" https://brain.example/api/end-users/user-4821/export
curl -X DELETE -H "Authorization: Bearer $KEY" https://brain.example/api/end-users/user-4821
# Remember and search as the end user. MCP (/mcp) takes the same header.
curl -H "Authorization: Bearer $KEY" -H 'X-End-User: user-4821' -H 'content-type: application/json' \
  -d '{"title":"Prefers email","content":"Contact by email, never phone.","kind":"preference","source":"myapp"}' \
  https://brain.example/api/memories
curl -H "Authorization: Bearer $KEY" -H 'X-End-User: user-4821' 'https://brain.example/api/memories?q=contact'
```

An end user reads and writes its own space only: not the household's, not a person's, not its app's and not
another end user's, and people don't see end users' memories either. Row-level security enforces this, not
the app. On memory routes the app's key needs `X-End-User` (400 without it); an unknown or disabled end user,
or the header on any other token, gets 403. `GET /api/whoami` names the app and, with the header, the end user.
`npm run account -- list` counts each app's end users rather than listing them.

For a person's access and erasure requests: `export` answers `{ endUser, memories, events }`, every version of
every memory the end user stored (retractions too) oldest first, and its events (the searches and tool calls made
as it); embeddings are left out, being derived from the text. `DELETE` erases its memories, every version, their
embeddings, its events and its account, and answers `{ id, account, erased: true }`. The app's id can be created
again afterwards; it becomes a new account with nothing in it. Through engramkit, use its routes instead, so its
learned links and working memory go too.

Set `PUBLIC_URL` in `.env` to the address you reach the dashboard at (for example `https://brain.example.com`) so Slack replies link to it.
Slack captures go to `SLACK_ACCOUNT` (default: the first person); a message starting `household:` goes to the household.

## 3. Connect an AI tool

Any MCP client that speaks Streamable HTTP works. Give each tool its own client token. Minting one
leaves the person's other tokens working, and a lost one can be revoked on its own. Memories a tool
remembers or supersedes get `metadata.client` set to the token's client name (or the User-Agent's
first word when the person's own token is used), unless the tool sets `metadata.client` itself. A tool
that sends an `X-openbrain-Model` header gets `metadata.model` set from it the same way (Open WebUI can
send `{{MODEL_ID}}` there).

```sh
npm run --silent account -- token alice --client claude-code-laptop   # stdout is only the token
npm run account -- revoke alice --client claude-code-laptop
npm run account -- list                                               # also lists live client tokens
```

For Claude Code:

```sh
claude mcp add --scope user --transport http openbrain http://localhost:8787/mcp \
  --header "Authorization: Bearer <the tool's token>"
```

For a client that starts its servers itself and speaks only stdio, run `src/stdio.ts` (Node 24 or later, after
`npm install`) with the database's address and the tool's token:

```sh
DATABASE_URL="postgres://openbrain_app:<APP_DB_PASSWORD>@127.0.0.1:5433/openbrain" OPENBRAIN_TOKEN="<the tool's token>" \
  OLLAMA_URL=http://127.0.0.1:11435 node src/stdio.ts
```

An MCP client starts the server from a folder of its own, so in its settings give the script's full path, such as
`/path/to/openbrain/src/stdio.ts`.

It acts as that token's person and offers the same tools. Keep the app from step 1 running too: it embeds new
memories, and until it has, they are found by keywords only. Without an embedder set, every search is by keywords only.

Memories go to your own space unless you pass `space`: the name of a shared space you are in, such as
`"household"` (or start a jot with `household:`). `list_spaces` names them.

<details><summary>Open WebUI: one tool server, each person as themselves</summary>

Open WebUI calls openbrain with one client token for everyone who signs in to it. To make each person's
chats read and write as that person, have Open WebUI sign who is asking, and tell openbrain the email each
person signs in to Open WebUI with:

1. On Open WebUI set `ENABLE_FORWARD_USER_INFO_HEADERS=true` and `FORWARD_USER_INFO_HEADER_JWT_SECRET`. Each
   tool call then carries `X-OpenWebUI-User-Jwt`, an HS256 JWT naming the user (`email`, `iss: open-webui`,
   expiring 300 seconds after it is minted).
2. On openbrain set `OPENWEBUI_JWT_SECRET` to the same value.
3. Map each person: `npm run account -- webui-email alice alice@example.com` (`--clear` removes it). Emails
   are stored lowercase and match whatever case Open WebUI sends.

With `OPENWEBUI_JWT_SECRET` set, a request whose bearer is a client token named `open-webui` must carry a
valid JWT (signed with the secret, issued by `open-webui`, unexpired with 30 seconds of leeway) whose email
belongs to a person. It then acts as that person, stamped `metadata.client: "open-webui"`. Anything else
(missing, forged or expired JWT, or an email no account has) is refused with 401 and the reason; it never
falls back to the token's owner. Other tokens ignore the header. Without the secret, the open-webui token acts
as its owner, as any client token does, so deploy this before setting the secret.
</details>

Tools without MCP can use the REST API, which mirrors the MCP tools:

| MCP tool | REST |
|---|---|
| `save_memory` | `POST /api/memories` |
| `file_task` (only when `TASK_HOSTS` is set) | `POST /api/memories` with kind `task`, space `household` and tags `task`, `open`, the severity (and `local`, and `host:<name>` for a task one machine must run, one of the names in `TASK_HOSTS`); the MCP tool also records the Open WebUI chat (`X-OpenWebUI-Chat-Id`) as `metadata.chat_id` |
| `search_memories` | `GET /api/memories?q=&kind=&source=&tag=&space=&since=&until=&all=true&due=true&in_effect=true&limit=&offset=`; `space` narrows to one space the token's account sees: its own name, or a shared space it is in |
| `list_spaces` | `GET /api/spaces` (`{spaces}`: the account's own space, then the shared spaces it is in or manages, each `{name, label, kind, role, manager, members, archived, canManage, memories}`, where `memories` counts its current memories, or is null for a space the brain owner manages without being in it); `GET /api/spaces/:name` for one |
| — | `POST /api/spaces` with `{name, label, members?}` (201, the new space; 409 when the name is taken) |
| — | `POST /api/spaces/:name/rename` with `{label}`; `POST /api/spaces/:name/members` with `{name}`; `DELETE /api/spaces/:name/members/:person` (200 with the space, or 204 when you left it) |
| — | `POST /api/spaces/:name/manager` with `{name}` (hands the space to another member) |
| — | `POST /api/spaces/:name/archive`, `/unarchive`; `DELETE /api/spaces/:name` (204; 409 while it holds memories). A refusal is 403, a space you can't see 404 |
| `get_memory` | `GET /api/memories/:id` |
| `get_memory_history` | `GET /api/memories/:id/history` |
| `supersede_memory` | `POST /api/memories/:id/supersede` |
| `retract_memory` | `POST /api/memories/:id/retract` with `{reason, source}` (403 unless you wrote the memory's first version, manage its space or own the brain) |
| — | `GET /api/facets` (counts by kind, tag, source) |
| — | `GET /api/metrics` (the `/metrics` page's numbers, as JSON; 403 for a token limited to some spaces) |
| — | `POST /api/jot` with `{text, source}` (free text, parsed like the dashboard's jot box) |
| — | `POST /api/events` (usage events for metrics, batched, deduplicated by `key`) |
| — | `GET /api/stream?kind=&tags=a,b` (server-sent events: one `event: memory` per new memory you can see, see below) |
| — | `GET /api/map?limit=` (`{memories, links, more}`: the newest current memories you can see, 1 to 500 of them, without content, for drawing a map; `links` is empty here) |
| — | `POST /api/dashboard-connections` with `{publicKey}`, `DELETE /api/dashboard-connections/:id` (only with `DASHBOARD_ORIGIN` set, see below) |
| — | `GET /api/whoami` (`{account}`: the account the token signs in as, or the person Open WebUI's JWT names; `client` too when a client token signed in, and `onlyReads` when that token can write nowhere) |

### What a memory says about itself

`save_memory` and `supersede_memory` also take these, all optional (`src/trust.ts`):

| Field | What it says |
|---|---|
| `basis` | How it is known: `stated`, `observed`, `inferred` or `copied`. `copied` needs an `evidence` entry naming the original |
| `confidence` | `low`, `medium` or `high` |
| `recheckOn` | The day it needs a fresh look (`YYYY-MM-DD`), or `never`. Without one: 90 days for a `project`, 180 for a `fact` or `reference`; other kinds don't go stale by age |
| `outcome` | `{status, attempts, successes, check: {what, passed}, error}`; status is `planned`, `tried`, `failed`, `done_unchecked` or `verified`. `verified` is refused without a check that passed. openbrain can't run the check, only insist that one is named |
| `evidence` | What it was drawn from: up to 20 of `{type, ref, quote}`, type `memory`, `file`, `url`, `message` or `command` |
| `scope`, `effectiveFrom`, `effectiveTo`, `reopenWhen` | An exception's limits: the only case it applies to, its first and last day, and what would reopen it |

A memory returns the fields it has, and `qualifiers`, one short line of what to weigh ("inferred, low confidence; ended
2026-12-20"), which searches show in brackets before the title. `due` lists memories past their recheck day, longest
overdue first: check one, then supersede it. `inEffect` leaves out what has ended or not begun; without it those are
returned with their note, never hidden. A supersede keeps an exception's limits unless it sends new ones (`null`
clears one); how the old version was known, and its outcome and evidence, stay with the old version.

<details><summary>Push: GET /api/stream</summary>

Hold the request open to hear about new memories as they are written, instead of polling:

```sh
curl -N -H "Authorization: Bearer $TOKEN" 'https://brain.example/api/stream?kind=task&tags=open'
```

- Each new memory the token's account can see (its own space or a shared space it is in) arrives as
  `event: memory` with `data: {"id", "kind", "space", "tags", "title"}`. The title is cut to 120 characters and
  content is never sent; fetch the memory by id. A superseding memory is a new memory and arrives too, and so
  does a retraction (kind `retraction`, with the retracted memory's tags).
- `?kind=` keeps one kind; `?tags=a,b` keeps memories that have every listed tag.
- The first line is `: connected`, and `: ping` follows every 25 seconds so proxies keep the connection.
- Nothing is replayed. After a reconnect, search for anything written while you were away.
- A database trigger announces each insert with `pg_notify('memory_created', ...)`; the server listens on one
  dedicated connection and reconnects with backoff if it drops.
</details>

<details><summary>Why there is no LLM inside openbrain</summary>

The model that writes a memory also chooses its title, kind and tags, guided by the MCP server's
instructions and tool descriptions. openbrain makes no model calls of its own, so it works the same
with any model and costs nothing per memory.
</details>

## 4. Jot things down

- **Dashboard:** the box at the top of the home page.
- **Slack:** create the app from `deploy/slack-app.yaml`, put `SLACK_APP_TOKEN` and `SLACK_BOT_TOKEN` in `.env`,
  restart `app`, and invite the bot to a channel (set `SLACK_CHANNEL` to its id to ignore other channels). DMs to
  the bot work too. A message starting with `?` searches instead.

The first line becomes the title. Start with `decision:`, `idea:`, `fact:`, `person:` … to set the kind; `#hashtags`
become tags. Messages containing secrets are refused.

## 5. Metrics

`/metrics` shows memories per week, Claude Code skill use and sessions, openbrain tool calls, the most recalled
memories, top searches and memories no AI has used. The events behind it are kept for good unless
`EVENT_RETENTION_DAYS` is set, and the text of searches unless `QUERY_RETENTION_DAYS` is (hosted engramkit brains set
90 and 30); past it, an event is deleted, or keeps only which memories it recalled. The server expires them at start
and daily. "No AI has used" means none since the oldest event kept. Claude Code usage comes
from local transcripts:

```sh
npm run ingest:claude         # safe to re-run
cp deploy/systemd/openbrain-ingest.* ~/.config/systemd/user/   # the units expect the checkout at ~/services/openbrain
systemctl --user enable --now openbrain-ingest.timer     # every 15 minutes
```

If `node` is not in `/usr/local/bin` or `/usr/bin`, add its directory to `PATH` in the unit.

On macOS, use the launchd job instead (ingest every 15 minutes; log in `~/Library/Logs/openbrain-ingest.log`). It
expects the checkout there too. If yours is elsewhere, edit the path in the units or the plist first:

```sh
cp deploy/launchd/com.openbrain.ingest.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.openbrain.ingest.plist
```

Only project folder names and skill names leave the transcripts, never message content.

## 6. Back up

```sh
scripts/backup.sh
```

It dumps the database, restores the dump into a throwaway container to prove it works, copies it to
`$OPENBRAIN_BACKUP_DIR` (default `~/openbrain-backups/`, or a private Keybase folder if Keybase is installed), and keeps
the newest 30. Dumps are not encrypted, so point it at storage you trust.
Set `OPENBRAIN_BACKUP_SSH` (ssh options and destination, e.g. `-i ~/.ssh/key admin@host`) to make
`OPENBRAIN_BACKUP_DIR` a path on that host and relay the dump over ssh. Run it nightly with the units in
`deploy/systemd/`:

```sh
cp deploy/systemd/openbrain-backup.* ~/.config/systemd/user/
systemctl --user enable --now openbrain-backup.timer
```

Restore into a fresh stack:

```sh
docker compose up -d --wait db
docker compose exec -T db pg_restore -U postgres -d openbrain --exit-on-error < openbrain-<stamp>.dump
```

## 7. Develop

```sh
npm install
npm test          # migrates openbrain_test, then runs every test against real Postgres
npm run typecheck
```

Tests run inside transactions that are rolled back, because memories cannot be deleted. The exception is `test/stream.test.ts`: Postgres only notifies on commit, so it commits its memories and removes them afterwards as the `postgres` superuser.

## 8. The rules, and how they are enforced

<details><summary>Memories cannot change</summary>

- `openbrain_app` has no UPDATE or DELETE privilege on `memory`.
- A trigger rejects UPDATE, DELETE and TRUNCATE for every role, including the owner.
- `supersedes` is unique, so each memory is replaced at most once and its history is a single line.
- `current_memory` is the view of what is true now: memories nothing supersedes, minus retraction markers.
- Every version's `author` is the signed-in account (for Open WebUI, the person its JWT names), set by a
  trigger from `viewer()`, so no writer can name someone else. In a shared space it says which person
  wrote each version; the author of the first version may retract the memory, and superseding it never earns that. Memories from before authors were recorded have none.
- Every version's `writer` is the tool that wrote it: the client token's client (`open-webui` for Open WebUI,
  whoever the JWT names), else the User-Agent's first word. The server sets it from the request, never from
  the memory sent, so unlike `metadata.client` a chat model can't claim to be another tool. The task-board
  listeners use it to refuse tasks a chat model wrote. Memories from before writers were recorded have none.
</details>

<details><summary>End users see only their own space</summary>

- `viewable()` lets a viewer read a shared space only when it is a member, and only people are members; agents
  (beyond their agent-readable exception), apps and end users never are.
- `openbrain_app` can't write `account`. An app adds end users only through `create_end_user()`, a
  security-definer function that refuses any viewer but an app and creates only that app's end users;
  `set_end_user_disabled()` likewise reaches only the asking app's end users.
- End users can't hold tokens or passwords (a check constraint), so only their app, acting for them, signs in as them.
- `export_end_user()` and `erase_end_user()` reach only the asking app's end users. Erasing is the one way a
  memory is deleted: the immutability trigger lets a DELETE through only while `erase_end_user()` is erasing that
  memory's owner, and `openbrain_app` has no DELETE on `memory` in the first place.
</details>

<details><summary>No secrets</summary>

- `src/secrets.ts` rejects private keys, vendor tokens (GitHub, AWS, Anthropic, OpenAI, Stripe, Google, Slack),
  JWTs, passwords in URLs, `password=...`-style assignments and long random strings.
- References are allowed: `$VAR`, `${VAR}`, `ENV_VAR_NAME`, file paths, `op://` and other secret-manager URIs.
- The `memory_no_secrets` check constraint repeats the unambiguous patterns in the database, for writers that skip the app.
</details>

<details><summary>Removing a memory that must not exist (break glass)</summary>

Only for something like a secret that got through, or a removal request. As the database owner:

```sh
npm run --silent purge -- <id>...                  # any version's ids; add --match '<phrase>' for searches that held it
```

A document goes the same way, by its id. It deletes every version of the memory's history (the ones before and after the id, its retraction too), their
vectors, and the events that name a version or hold one of its titles or a `--match` phrase, then rewrites those
tables and checkpoints so the rows don't linger on disk. It prints the ids and counts it deleted, never the text. The
`purge_memory()` function it calls is the only way to delete a memory apart from erasing an app's end user; the app
can't run it.

Then rotate the secret if it was one: older backups still contain the memory until they age out, and restoring one
brings it back unless the purge is run again after the restore. Hosted engramkit keeps a log of its purges and runs
them again after every restore.
</details>

## License

openbrain is licensed under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE)
(FSL-1.1-ALv2). You may use, copy, change and share it for any purpose except a competing use: making it available to
others in a commercial product or service that substitutes for openbrain or for another product or service Krux
Holdings LLC offers with it, or that offers the same or substantially similar functionality. Running it for yourself or inside your own organization is allowed. Two years after each
release, that release is also available under the Apache License 2.0. For other terms, write to hello@engramkit.com.

Copyright 2026 Krux Holdings LLC (https://engramkit.com)

Security problems: see [SECURITY.md](SECURITY.md).
