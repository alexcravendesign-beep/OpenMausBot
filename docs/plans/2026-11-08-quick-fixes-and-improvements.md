# Quick fixes, features and improvements — 2026-11-08

Status: proposal, for Nick to pick from. Prepared from `dev` @ `8a522d7ad`
(`dev`, `inhouse`, `origin/dev` and `origin/inhouse` all point at the same commit).

This is a candidate list, not a commitment. Every item says what the evidence is,
what the change is, how to prove it, and whether it is upstream-shaped. Nothing
here is a rewrite; the fork's rule is still extension point first, smallest
additive core diff, tests in the same commit, and a dated `inhouse/CHANGELOG.md`
entry.

## What I checked before writing this

| Check | Result |
| --- | --- |
| `pnpm typecheck` | green |
| `pnpm lint` (oxlint, deny warnings) | green |
| `pnpm i18n:check` | green; 16 locales, 9,832 English strings, coverage 32–100% |
| `pnpm check:contrast` | green except two deliberately preserved `midnight` pairs |
| Source guards (`file-size-ratchet`, `index-route-ratchet`, `comment-history`, copy/Select guards) | green |
| Inhouse tests (`server/starter-notes.test.ts`, `server/team-setup.e2e.test.ts`) | green |
| Diff against `origin/main` | 18 files, +360 / −9 lines |
| `TODO` / `FIXME` / `HACK` in source | none |
| Test files | 2,463 |
| Known-failing e2e cases | 2, listed in `inhouse/known-failures.txt` |

I did **not** run the full suite (about 3.5 h on VM 205) or reproduce the two
known failures. Treat the failure item below as a hypothesis until it is run on
the box.

## How the list was chosen

Each candidate answers the founding brief's kill questions:

- Could a skill, routine, webhook, MCP server, custom engine or bot soul do this
  with zero core diff? If yes, it is not on this list.
- Would upstream want it as it stands? If yes, it is marked **upstream PR** and
  should branch off `main`, so the patch can leave our stack.
- Does a plain Claude or Codex prompt already do it well? If yes, it is not a
  feature.

---

# Tranche 0 — quick fixes (same day, low risk)

| # | Item | Effort | Upstream PR? |
| --- | --- | --- | --- |
| 0.1 | Delete tracked `.tmpexp/` scratch files | 10 min | yes |
| 0.2 | Fix `vite.config.ts` double plugin construction | 15 min | no (ours) |
| 0.3 | Harden the green gate in `inhouse/full-test.sh` | 1 h | no |
| 0.4 | Remove the production footgun from `inhouse/release.sh` | 30 min | no |
| 0.5 | Stop `inhouse/build.sh` rewriting git identity | 10 min | no |
| 0.6 | Add `test:changed` and `check` scripts | 15 min | yes |
| 0.7 | Tidy the double import in `server/index.ts:393` | 5 min | yes |
| 0.8 | Optional: fix `midnight` contrast pairs | 1 h + design call | yes |

## 0.1 Delete tracked `.tmpexp/` scratch files

**Evidence:** `git ls-files .tmpexp` returns five files (`ext.mjs`, `r.mjs`,
`r.mjs.bak`, `r.mjs.bak2`, `run.mjs`). Nothing imports or references them; they
are a markdown-link experiment added in `03bc81510` (an unrelated OpenAI stream
fix). They are not part of the build, tests or docs.

**Change:** delete the folder, add `.tmpexp/` to `.gitignore` so a local
scratch directory cannot be committed again.

**Verify:** `git grep tmpexp -- ':!docs/plans'` is empty; `pnpm typecheck &&
pnpm lint` still green.

**Kill question:** a repository cleanup, not a prompt or a skill.

## 0.2 Fix `vite.config.ts` double plugin construction

**Evidence:** line 75:

```ts
plugins: [react(), tailwindcss(), railPage(), ...(productNamePage() ? [productNamePage()!] : [])],
```

`productNamePage()` runs twice and builds two plugin objects with the same
`name`. The second is the one Vite keeps. It works today, but the guard and the
instance are not the same object, which is exactly the kind of thing that breaks
when the plugin grows state.

**Change:**

```ts
const productNamePlugin = productNamePage();
...
plugins: [react(), tailwindcss(), railPage(), ...(productNamePlugin ? [productNamePlugin] : [])],
```

**Verify:** `VITE_PRODUCT_NAME=Alex pnpm exec vite build`, then check
`dist/index.html` `<title>` and `dist/manifest.webmanifest` `name` / `short_name`.
Also `pnpm typecheck`.

## 0.3 Harden the green gate in `inhouse/full-test.sh`

**Evidence:** three holes in the release gate:

1. Line 16 stores the vitest exit code in `v`, but line 34 never uses it. A run
   that exits non-zero with no failed assertions in the JSON can be marked
   green.
2. The `node -e` that reads the JSON is not checked. If the JSON is malformed or
   the reporter wrote nothing, `$fails` is empty, `unexpected` is empty, and the
   run is marked green.
3. The gate covers vitest, broker, electron and packaged-server, but not
   `typecheck`, `lint`, `i18n:check` or `check:contrast`. `release.sh` trusts the
   mark for HEAD, so a commit that skipped `sync-upstream.sh` can reach the box
   without those checks.

**Change:** include `$v` and the JSON-reader exit code in the green condition;
treat a missing or unreadable JSON as red; run the four static checks before the
long suite and record their exit codes the same way.

**Verify:** on a scratch branch, break one assertion and confirm the script says
RED and writes no `full-test.ok`; then fix it and confirm GREEN. Also run it once
with `vitest` pointed at a deliberately truncated JSON to prove the malformed
case is red.

**Why now:** this is the gate that decides whether a build reaches VM 204. The
cost of a false green is much higher than an hour of shell.

## 0.4 Remove the production footgun from `inhouse/release.sh`

**Evidence:** `release.sh --to 204` still copies a tarball to 192.168.1.196 and
installs it. `inhouse/BRIEF.md` says, in the safety section: "Production is VM
204 ... Never ssh to it, never run `release.sh --to 204`. Promotion to
production is Nick's call, by hand." The script contradicts the brief.

**Change:** delete the `--to 204` branch, or keep the code behind an explicit
`ALLOW_PROD=1` plus an interactive confirmation. Default behaviour becomes
build → install here → restart the dev service. Promotion stays a hand-run step.

**Verify:** `inhouse/release.sh --to 204` exits with a clear message and touches
nothing; the normal path still restarts the dev box.

## 0.5 Stop `inhouse/build.sh` rewriting git identity

**Evidence:** lines 13–14 run `git config user.name "Nick Lewis"` and
`git config user.email ...` on every build. A build should not mutate the
checkout's config; it also silently changes the author of any later commit made
from that shell.

**Change:** remove both lines. Set the identity once in the checkout, or use
`git -c user.name=... -c user.email=... commit` where a script needs it.

**Verify:** run `inhouse/build.sh`; `git config --local --get user.name` is
unchanged.

## 0.6 Add `test:changed` and `check` scripts

**Evidence:** `inhouse/sync-upstream.sh` runs `pnpm vitest run --changed main`
by hand, and there is no single local command for the static gate that CI runs
(`lint`, `i18n:check`, `check:contrast`, source guards). New contributors have to
read the workflow.

**Change** in `package.json`:

```json
"test:changed": "vitest run --changed main",
"check": "pnpm typecheck && pnpm lint && pnpm i18n:check && pnpm check:contrast"
```

Optionally add the source-guard vitest call to `check` as `check:guards`.

**Verify:** `pnpm check` green on HEAD; `pnpm test:changed` lists only the files
our diff touches.

## 0.7 Tidy the double import in `server/index.ts`

**Evidence:** line 393 puts two imports on one line:

```ts
import { botSkillTemplateSchema, newBotDefaultsSchema } from "./new-bot-defaults.ts"; import { seedStarterNotes } from "./starter-notes.ts";
```

**Change:** split the line. No behaviour change.

**Verify:** `pnpm typecheck`.

## 0.8 Optional: fix the `midnight` contrast pairs

**Evidence:** `pnpm check:contrast` reports `--color-accent-ink` on
`--color-accent` at 3.65:1 and `--color-danger-ink` on `--color-danger` at
3.10:1, both below 4.5:1 for the 13–15 px labels they carry. The CSS comment
says the gaps are preserved deliberately because `midnight` is "the original"
skin, and `scripts/check-skin-contrast.mjs` encodes them as
`BASELINE_FLOORS`.

**Change:** either darken the two fills slightly or give `midnight` dark ink
tokens, then delete the two `BASELINE_FLOORS` entries. This is a design call:
the skin stops matching upstream's palette exactly.

**Verify:** `pnpm check:contrast` green; visual pass on the desktop and phone
widths.

---

# Tranche 1 — reliability (1–3 days)

## 1.1 Close the two known-failing e2e cases

**Evidence:** `inhouse/known-failures.txt` lists
`server/cloud-lending-memory.e2e.test.ts :: his own line in a thread a bot
opened...` and `server/cloud-lending.e2e.test.ts :: the person's Mac, lent by
itself...`. The 2026-11-06 changelog entry says they poll 15 s (hard-coded) for
the engine's turn dump after a server restart, and 42 sibling cases using the
same helper pass on the same box. The entry itself calls a longer poll "a
PR-shaped fix".

**Change:** replace the hard-coded poll with `hostTimeout()` plus a generous
bound (60 s on this box) or a retry helper that waits for the dump, then remove
both lines from `known-failures.txt` and record the reason in the changelog.

**Verify:** run both files three times on VM 205; then a full `full-test.sh`
reports zero unexpected failures. Do not remove the entries until that run is
green.

**Risk:** if the real cause is a lost event rather than a slow box, a longer
poll hides it. The first run should capture timing evidence (the dump's arrival
time) before changing the timeout.

## 1.2 Add lint, contrast and i18n to `inhouse/sync-upstream.sh`

**Evidence:** the daily script runs `install`, `typecheck` and `changed-tests`.
GitHub CI triggers on `main` pushes and pull requests only
(`.github/workflows/ci.yml`), so an `inhouse`/`dev` push never gets the static
checks. Our own diff can break a guard without anyone noticing until release.

**Change:** add three `step` calls after `typecheck`: `lint`,
`contrast` (`pnpm check:contrast`), `i18n` (`pnpm i18n:check`). Keep the logs in
`inhouse/logs/` like the others.

**Verify:** run the script; all five steps log `ok`.

## 1.3 Make `seedStarterNotes` failure-safe

**Evidence:** `server/starter-notes.ts` loops over the defaults' memory files and
calls `journalMemoryWrite` for each. If one write throws (read-only folder, bad
path, disk full), the loop stops, `team-setup-requests.ts` rethrows, and the
whole setup fails *after* the store has already created the bots. There is no
test for that path.

**Change:** decide the contract explicitly. Preferred: validate the paths once
before creating anything, and make the write loop best-effort, returning
`{ written, failed }`; report failures on the receipt instead of failing the
hire. If fail-closed is preferred, pre-validate before `applyTeamSetup` so no
half-created team is left behind.

**Verify:** new unit test with an unwritable path; `server/team-setup.e2e.test.ts`
still green; a hire with a bad default shows the documented behaviour.

## 1.4 Prove one renderer-only surface

**Evidence:** `docs/verification/README.md` says the control surface cannot yet
prove Settings, sidebar drag-and-drop, the VM modal, the browser panel or the
updater UI. Those are exactly the places a UI regression ships unnoticed.

**Change:** pick the highest-blast-radius surface first — Settings (theme, model,
defaults for new bots) — and add a `control-omb ui` recipe plus a verification
doc. Then add it to the README map. Sidebar drag-and-drop (thread order and
pinning, a recent feature) is the second.

**Verify:** the recipe passes against a fixture and fails when the expected
control is removed.

---

# Tranche 2 — improvements (about a week)

## 2.1 One release-readiness command

**Evidence:** `release.sh` checks only `full-test.ok`. Everything else
(typecheck, lint, contrast, i18n, guards, a clean tree, the current branch) is
tribal knowledge spread across `sync-upstream.sh`, `full-test.sh` and CI.

**Change:** add `inhouse/preflight.sh` (or `pnpm release:check`) that runs the
static gate, prints the HEAD sha, whether a green full-test covers it, whether
the tree is clean, and what is missing. It should not build or deploy.

**Verify:** green on HEAD; red after touching a source file without re-running
the affected tests.

## 2.2 Keep an upstream patch queue

**Evidence:** the brief says anything upstream would want should leave our stack
as a PR. Today that is decided ad hoc. Our diff already contains at least three
upstream-shaped pieces: starter notes for Chief-created bots, the Tailscale
`--public-url` fix, and the product-name page hook (the last is arguably
in-house only).

**Change:** add a short table to `inhouse/CHANGELOG.md` or a new
`inhouse/UPSTREAM.md`: patch, branch off `main`, PR link, status. When a patch
lands upstream, the rebase drops it and the table records that.

**Verify:** every row points at a branch that rebases cleanly on `main`.

## 2.3 Decide the i18n support line

**Evidence:** `pnpm i18n:check` is valid but coverage is very uneven: `pt-br`
100%, `zh-tw` 100%, `ja` 79%, `zh` 78%, `ko` 75%, `pl`/`ru` 70%, `it` 68%,
`es` 62%, `tr`/`vi` 57%, `uk` 36%, `fr` 33%, `hi` 32%. Missing keys fall back to
English, so the product is usable, but "we support 16 languages" is not true in
practice.

**Change:** add `pnpm i18n:report` (per-locale missing count and the top missing
keys) and pick a supported set with a coverage floor. Do not machine-fill
without review; the strings carry product voice.

**Verify:** the report's counts match `i18n:check`; the docs list the supported
locales and the floor.

## 2.4 Optional: a `midnight` accessibility decision

Same trade-off as 0.8. If the skin is meant to mirror upstream, leave the
baseline and say so in the docs; if it is our default, fix it. Do not leave it
implicit.

---

# Tranche 3 — larger work (weeks, not days)

## 3.1 Decompose `server/index.ts`, one route family at a time

**Evidence:** `server/index.ts` is 15,635 lines, by far the largest source file;
`scripts/testing/index-route-ratchet.test.ts` already exists to stop it growing
with new routes; upstream's harness plan explicitly deferred the decomposition.
Every rebase pays for the file's size.

**Shape:** one cohesive family per PR into `server/routes/` (the pattern already
exists), no behaviour change, tests moved with the code, ratchet baseline
updated deliberately. Do not mix this with fixes.

**Verify:** full suite plus the packaged-server smoke; `pnpm typecheck`; no
route count change.

**Risk:** high. This is the item most likely to create rebase conflicts, so it
should be a deliberate series, not opportunistic edits.

## 3.2 Remote workspace / multi-device

**Evidence:** `docs/plans/remote-workspace.md` is still a plan; there is no
`RemoteWorkspace` implementation in `server/` or `src/`. The sequencing says
server descriptor + pairing/sessions first, then clients.

**Verdict:** not quick. Needs a product decision on whether the in-house setup
wants more than one machine before any code is written.

## 3.3 Local-model polish

**Evidence:** the OpenAI-compatible family and `server/drivers/ollama-context.ts`
exist, so local models are not a greenfield feature. The remaining work is
discovery, context-window honesty and the UI's "unavailable with the reason"
states. Verify against the local-model recipe before adding anything.

---

# Recommended order

1. **Week 1:** 0.1 → 0.7, then 1.2, then 1.1. These are cheap, remove two
   release risks, and make the daily loop trustworthy.
2. **Week 2:** 1.3, 1.4, 2.1, 2.2. This closes the starter-notes edge case,
   proves a renderer surface, and makes release readiness one command.
3. **Then pick one:** 2.3 (i18n), 3.1 (server decomposition), or 3.2 (remote
   workspace). Do not start two of them at once.

# Not doing now

- Rewriting the store or `server/index.ts` wholesale.
- Adding a runtime dependency without a one-line reason in the commit.
- Machine-translating every locale and calling it support.
- Changing the `midnight` skin without a design decision.
- Running `pnpm test` in the foreground on this box; it is a 3.5 h suite.

# Definition of done for any item

- Branch: `feat/*` off `inhouse`, or off `main` when it is upstream-shaped.
- Tests in the same commit; `pnpm typecheck` and `pnpm test:changed` green.
- A verified run on VM 205 using the isolated fixture in
  `docs/verification/README.md`, never the live data directory.
- A dated `inhouse/CHANGELOG.md` entry: what, why, core files touched and line
  count, and a two-minute verification.
- `inhouse/sync-upstream.sh` still passes afterwards.

# Open questions for Nick

1. Is "Alex" the final in-house product name? `inhouse/build.sh` sets it, but
   `src/lib/brand.ts` still falls back to MausBot in a plain `pnpm dev`.
2. Which renderer-only surface hurts most when it breaks: Settings, sidebar
   ordering/pinning, the VM modal, the browser panel, or the updater?
3. Should `midnight` keep its upstream contrast gaps, or should it meet AA?
4. Is remote workspace still a goal this quarter, or do we stay single-machine?
5. Which locales are actually supported? Today 13 of 16 are under 80%.
