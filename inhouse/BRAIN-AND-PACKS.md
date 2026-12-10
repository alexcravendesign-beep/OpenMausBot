# The team brain and customer packs

The app holds the engine; a pack holds one customer's or one niche's system. Craven Cooling is the first pack
(`alexcravendesign-beep/craven-brain`, branch `inhouse-beta`, see its `PACK.md`).

## The brain
A folder of Markdown pages in its own git repo (default `<data dir>/brain`). Every change is a commit in the name of
the bot or person who made it, so a wrong change is seen in the history and undone with one revert commit. Any bot may
change any page, the hard rules included; there is no approval step.

| Part | What it does |
|---|---|
| Hard rules | `Rules/hard-rules.md` and every page with `always: true` in its frontmatter go into every bot's prompt each turn, read live (12 KB at most). |
| Auto-recall | Before each turn the brain passages matching the message (two words or more) go in with the recalled notes. |
| Bot tools | `brain_search`, `brain_get`, `brain_map`, `brain_lessons`, `brain_learn`, `brain_save`, `brain_history`, `brain_undo`, on every engine with MCP, plus the tools of every installed pack. |
| Lessons | `brain_learn` appends one dated line to `Lessons/<area>.md`; areas are the files there. Lessons naming a secret, or an email outside the company's domains, are refused. |
| GitHub | `remote` (HTTPS, SSH or a local path) and `branch`. A token is sent as an HTTP header, never put in a URL or the repo's config. The brain fetches, rebases and pushes every `syncMinutes` and after `brain sync`; a conflict leaves local work in place and reports it. An empty remote is filled on the first sync. |

Config (`config.json` → `brain`): `enabled`, `dir`, `remote`, `branch`, `token`, `syncMinutes`, `emailDomains`, `recall`.
Routes (owner only): `GET /api/brain`, `PUT /api/brain/settings`, `POST /api/brain/sync`, `GET /api/brain/search?q=`,
`GET|PUT /api/brain/page`, `GET /api/brain/history`, `POST /api/brain/undo`.

    openmausbot brain set --on --remote https://github.com/OWNER/REPO.git --token-env GITHUB_TOKEN
    openmausbot brain status | search "WORDS" | page PATH | history | undo SHA | sync

## Packs
A folder or git repo with a `pack.json` (`format: "openmausbot.pack"`; the schema is `packManifestSchema` in
`server/inhouse-packs.ts`):

| Field | What the install does |
|---|---|
| `team` | One or more OpenMaus packages (`.json`) or template folders (`team.md`/`bot.md`, as Share exports them). Each is added once; routines arrive paused. |
| `brain`, `brainSkip` | Copies the folder's files into the brain as one commit (`pack(<id>): version <v>`). The pack's team, skills and tools folders and `pack.json` are never pages. |
| `skills` | Adds each skill folder to the shared skills library, on for every bot, and turns the library on. |
| `topics` | Copies each bot's topic files (`<topics>/<bot name in lower case, dashes>/*.md`) into that bot's memory, and each `_shared` file into the memory of every bot `_shared/holders.json` lists for it. Topics the customer changed are kept on update. |
| `tools` | Folder of tool folders (default `tools`), each a `tool.json`: `name`, `description`, `command` (no shell; `{input}` is replaced; a `./` program must sit in the pack), `input` (JSON Schema), `timeoutSeconds`. The program gets the input as JSON on stdin and `OMB_PACK_DIR`, `OMB_BRAIN_DIR`, `OMB_BOT_NAME`, `OMB_BOT_ID`. |
| `browserProfiles` | My Chrome profiles; `cdpUrl` attaches to a Chrome already running on this server, `bots` names who uses it. |
| `everyBotRules` | Set only when the install's own rules are empty. |
| `emailDomains` | Added to the brain's company domains. |
| `questions` | Answered with `pack answer`; the answers become `Company/setup-<id>.md`. |

Installing again updates: new pages and skills arrive, a page or skill changed on the install since is kept and
reported, a team already added is not added again.

    openmausbot pack install SOURCE [--branch B] [--token-env NAME]
    openmausbot pack update ID [--token-env NAME] | remove ID [--dry-run] [--yes] | list | answer ID --set QUESTION=TEXT

A pack from a private `https://` repo needs a read-only token for that repo only (on GitHub, a fine-grained token with
Contents: Read-only). An SSH or folder address takes no token; it uses this computer's own access. The token given at install or update, or in Brain settings under Packs, is checked against the
repo and kept in `config.json` beside the brain's own token, one per pack, for that repo only. It is never written to
the pack's folder, its state file, the brain or a log, never shown again, and goes when the pack is removed. Settings
offers the brain's token when the pack is on the same host, and keeps it only if it can read the pack's repo.

## Flow through a signed-in Chrome
Start Chrome on the server with its own profile folder and `--remote-debugging-port=9333`, sign in to Google Flow in
it once, and give the pack a profile `{ "id": "flow", "name": "Flow Chrome", "cdpUrl": "http://127.0.0.1:9333" }`
naming the bots that make Flow videos. Their normal browser tool then attaches to that Chrome and keeps its sign-in;
no separate driver is needed.
