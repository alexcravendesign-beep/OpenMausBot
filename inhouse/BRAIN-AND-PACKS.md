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
| `questions` | Answered in Brain settings or with `pack answer`; the answers become `Company/setup-<id>.md`. A question with `env` also sets that variable for the pack's commands, routines and services, `default` fills it until answered, and a `secret` answer is kept in `config.json`, never on the page. |
| `requires` | Packs installed with this one (Settings ticks them too). Their answers and `env` reach this pack's programs. |
| `skillsOnly`, `skillsSkip`, `topicsOnly` | Lets several packs share one repo: each takes only its own skills and bots' topics. |
| `topicsSkip` | Topic file names never installed, for pages that describe only the box the pack came from. |
| `programs` | What the pack's programs need: `commands` on the PATH, `fonts` or `paths` (a macOS app), with `install` commands for `brew`, `apt`, `dnf` or `npm` and the `platforms` it applies to. Install and Settings list each missing one with its command; nothing is installed without the owner. |
| `env` | Variables for the pack's programs. `{home}` is the folder holding `pack.json`, `{root}` the pack's root, `{data}` the pack's data folder in the app's data folder, `{NAME}` an earlier variable. |
| `commands`, `setup`, `routines`, `services` | The four places a script can live, below. |

## The four places for a script
Every program a pack brings lives in exactly one place:

| Place | For | Declared as |
|---|---|---|
| Pack tool | Anything a bot runs while working | `commands`: `name`, `path` in the pack, `description`, `timeoutSeconds`. It is on every bot's PATH and is a brain tool; `tool: false` keeps it on the PATH only, for a routine or service to start. |
| Skill | A script that belongs to a written standard | A file in the skill's folder, run as the skill's `SKILL.md` says. |
| Routine | Anything on a timer | `routines`: `id`, `name`, `run` (argv), `everyMinutes` (5 to 1440). It becomes an upstream routine script that starts `run` in the background and returns, so a long job is not cut off at the routine's 30 s limit. |
| Service | Anything that runs all the time | `services`: `id`, `name`, `run`, `cwd`, `platforms`, `repeatSeconds` for a job that exits and runs again after that long. |

`setup` steps (such as `npm ci` in a folder of the pack) run after each install or update whose files changed.
Every program starts through one runner in the app's data folder, which reads the pack's answers, keys and `env`
when it starts, so a changed answer reaches the next run. It sees `OMB_APP_URL`, `OMB_DATA_DIR`, `OMB_BRAIN_DIR`,
`OMB_SKILLS_DIR`, `OMB_PACK_ID`, `OMB_PACK_DIR`, `OMB_PACK_HOME` and `OMB_PACK_DATA`. Output goes to
`pack-logs/<id>/` in the data folder. A script never names a machine's folders, addresses or accounts: they come
from a question, `env` or these variables.

## Services
A service is a launchd user agent on macOS (`~/Library/LaunchAgents`) and a systemd user unit on Linux
(`~/.config/systemd/user`; the box needs `loginctl enable-linger` for services to run while no one is signed in).
Its name carries a hash of the app's data folder, so two copies of the app never share one. Install starts it;
Brain settings shows each service's state with Start, Stop and Restart, and the last lines of its log when it is
not running; removing the pack stops and deletes it. On a machine with neither, the pack installs and its services
show as not supported.

## Writing a pack
1. Put each workstream in its own folder with a `pack.json`; one repo can hold several (`packs/<id>/pack.json`),
   with a core pack the others `require`.
2. Name the bots' teams, skills and topics it brings, and nothing more.
3. Move each script into one of the four places, read folders and addresses from variables, and ask for the rest.
4. List the programs it needs with their install commands on macOS and Linux.
5. Never put a key, token, password or sign-in in the pack: ask for it with a `secret` question.
6. Install it on a test copy of the app, run its tools, then remove it and check only its own parts went.

Installing again updates: new pages and skills arrive, a page or skill changed on the install since is kept and
reported, a team already added is not added again. Removing a pack deletes its tools, routines, services, data
folder, logs, saved token and secret answers; the bots, pages, skills and topics it added stay.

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
