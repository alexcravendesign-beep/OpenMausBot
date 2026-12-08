# Gpt — OpenMausBot improvement plan

Proposed 8 November 2026, based on local commit `8a522d7ad` (v0.1.149) and the canonical `Company/openmaus.md` brain record. This is a static review and proposed sequence, not a runtime audit or an approved implementation backlog. No live service was accessed and no tests were run for this planning task.

## Direction

Make it easier to trust a team of bots with a complete job: see what is happening, keep the brief consistent, recover interrupted work and find the finished output. Preserve cheap upstream updates. Use skills, existing tools and small adapters before adding core behavior.

Already present: inbox and approval cards, team coordination and receipts, automation history, memory recall and journals, usage traces and budgets, encrypted workspace export/restore, and optional company cloud backups. Extend these rather than rebuilding them.

Estimates below are rough engineering effort, including focused verification, for one engineer. Provider behavior and integration work can increase them; the full release suite adds elapsed time.

## 1. Quick fixes: release confidence

### Q1 — Make the full-test result fail closed

**Priority:** first. **Effort:** 0.5–1 day. **Evidence:** `inhouse/full-test.sh`.

The script captures Vitest's exit status but does not use it in the green decision. It extracts only failed assertions from the JSON. A suite-load error or an unhandled error can therefore escape the assertion allowlist check. JSON parsing failure is not explicitly fatal; a previous same-commit report is not removed before the run. The script also finishes successfully after printing RED, so its process exit status is unreliable.

Require a fresh, valid report; explicitly reject suite/runtime/parse errors; allow only precisely explained assertion failures; return nonzero on RED. Prevent concurrent runs from overwriting each other's evidence. Record a full commit SHA and refuse a green marker if the checkout changed during the run.

**Done when:** synthetic success, allowed assertion failure, unexpected failure, suite-load error, malformed/stale/missing report and interrupted run each produce the correct exit status and marker. No 3-hour run is needed to exercise the result parser.

### Q2 — Build and install the checkout that was actually checked

**Priority:** first, alongside Q1. **Effort:** 0.5–1 day. **Evidence:** `inhouse/build.sh`, `inhouse/install-fork.sh`, `inhouse/release.sh`.

Release starts in its own repository, but build and install switch to `~/OpenMausBot`. From this Studio checkout, or any feature checkout, these can target a different repository. Build also fetches upstream and changes Git identity, which are surprising build-time effects. The release gate compares committed trees but does not reject dirty files; changes under all of `inhouse/`, including release tooling, are exempt from the tested-tree comparison.

Resolve every path from the invoking script, separate bootstrap/sync from build, require a clean checkout and record the exact package path/checksum and source SHA. Narrow the test exemption to documentation-only changes. Validate destination arguments before any installation. Preserve production promotion as an explicit separate operation.

**Done when:** temporary checkouts with different commits cannot build/install one another; dirty or unverified source and invalid targets fail before side effects; the installed artifact has traceable provenance. Tests must substitute installation/restart commands.

### Q3 — Make local development and sync assumptions explicit

**Priority:** next. **Effort:** 0.5 day. **Evidence:** `inhouse/sync-upstream.sh`, `inhouse/README.md`, current local branches.

This checkout is on `dev` with `inhouse` available and no local `main`; the documented workflow assumes VM 205 and local `main`. This is a portability/documentation mismatch, not proof that the VM workflow is broken.

Add a read-only preflight for branch/base availability, remotes, supported Node/pnpm and release host requirements. Document Studio planning/development versus VM packaging. Separate sync/verification from pushing, so each operation has an explicit scope. Complete missing changelog entries for the public-URL and build changes.

**Done when:** a fresh clone gets actionable guidance without an accidental checkout, push, install or service restart.

### Q4 — Resolve the two unexplained test exclusions

**Priority:** next. **Effort:** 0.5–1 day, diagnosis dependent. **Evidence:** `inhouse/known-failures.txt`, `inhouse/CHANGELOG.md`.

The two cloud-lending exclusions are attributed to slow restarts, explicitly as an inference. Reproduce on an isolated fixture, retain logs and replace time-based assumptions with a bounded readiness condition if that is the actual cause. Track unresolved exceptions with an owner, reason and review date.

**Done when:** each exclusion is removed or has reproducible evidence explaining the remaining failure. Do not merely increase every timeout.

## 2. Features: easier to direct real work

### F1 — A compact job summary in the existing conversation

**Priority:** first product slice. **Effort:** 2–3 days.

Show the lead, participating bots, current stage, last meaningful activity, what is blocking progress and links to results. Start as a read-only card in the originating conversation. Reuse coordination receipts, inbox states and usage traces (`docs/verification/room-coordination.md`, `shared/inbox.ts`, `shared/usage-trace.ts`, `src/components/usage/TraceView.tsx`).

This is a proposed presentation improvement; first inspect existing task surfaces to identify precisely what is missing. Do not introduce a second scheduler or independent task state store.

**Done when:** a three-bot fixture shows queued, working, waiting-for-person, failed and completed states consistently, including after reconnect/restart; links respect access rights. Waiting on a person must not appear as a stalled model.

### F2 — One versioned brief, with visible corrections

**Priority:** after F1. **Effort:** 2–4 days.

The brain records a video-job correction reaching some participants but not the researcher, causing conflicting work. Existing coordination already supports follow-up messages; the improvement is consistent propagation and evidence of which revision each participant received.

Prototype a shared brief and correction receipt using current coordination tools and a skill. If that cannot reliably enforce the behavior, add a small versioned brief contract: job ID, revision, owner, correction and recipients. Distinguish delivered from read/acknowledged. A correction must not invent new approval or broaden a bot's permissions.

**Done when:** a correction reaches working, queued and waiting participants once; an unavailable participant is visible; earlier outputs retain their original brief version. Use a three-bot scenario matching the recorded failure.

### F3 — Finished deliverables attached to the job

**Priority:** after F1; can precede F2 if finding outputs is the larger daily pain. **Effort:** 1–2 days for a small slice.

Add a deliverable receipt with title, version, file/link, originating job, reviewer outcome and visibility. Render it with existing attachments/pages and chat cards before considering a separate library. Keep draft, reviewed and published states distinct.

**Done when:** the user can find the final result without searching chat, open an older version, see the review evidence and tell whether a link is public. No automatic publishing is introduced.

### F4 — Actionable failure recovery

**Priority:** after job state is dependable. **Effort:** 2–4 days.

Extend existing failure/inbox cards to distinguish expired sign-in, provider limits, unavailable computer, failed tool and interrupted external job. Offer the relevant action: reconnect, wait, inspect output or explicitly retry the failed stage. First verify existing retry behavior rather than assuming it is absent.

For rendering, adapt the already-shipped detached render/status mechanism recorded in the brain; do not build a competing process runner.

**Done when:** retries preserve successful work and cannot silently repeat a post, email or other external action. Ambiguous outcomes require reconciliation before retry. Provider fallback preserves user-selected provider and approval rules.

## 3. Operational improvements

### I1 — Shared knowledge update preview

**Effort:** 1–2 days for an adapter/command; UI is separate.

`server/starter-notes.ts` already seeds newly hired bots. Existing bots receive shared updates through the brain-documented `brain-sync` process. Add preview/diff, managed-topic version and per-bot stale/conflict reporting around that process, using existing journaled memory writes. Preserve each bot's own notes and edited MEMORY.md.

**Done when:** a shared-topic correction propagates once, personal notes survive, conflicting edits are reported and a change can be undone. Do not replace the canonical brain or duplicate the memory engine.

### I2 — Prove recovery on the self-hosted deployment

**Effort:** 1–2 days after confirming current backup operations.

Reuse encrypted workspace backups (`docs/verification/workspace-backups.md`); company cloud backups are a separate existing capability with desktop/eligibility constraints. Inventory the self-hosted gaps before choosing scheduling/storage. Cover external project files and provider sign-ins in the recovery instructions: ordinary workspace exports deliberately do not transfer those credentials.

**Done when:** a disposable restore recovers a conversation, memory, attachment and configuration, a new fake-engine turn succeeds, and the operator can see backup age/failure. Routines remain paused as designed. Never test restore against live data.

### I3 — Keep the fork small

**Effort:** 0.5 day initially, then per change.

Maintain a patch ledger with purpose, touched core files, verification and upstream-candidate status. Start with the existing starter-note and public-URL fixes. Follow `server/host/README.md` and route factories; keep behavior changes separate from extraction work and respect file-size ratchets. Open upstream PRs only when Nick requests them.

## Suggested delivery order

1. Q1 and Q2: trustworthy tests, packages and release checks.
2. Q3 and Q4: predictable development and explained failures.
3. F1: a small, useful job summary; use it on one representative workflow.
4. F2 and F3: consistent corrections and visible finished work.
5. F4, I1 and I2: select the next slice from observed recovery, knowledge or backup pain. Bring I2 forward if the inventory confirms no usable backup.

A realistic first week is release hardening plus the first read-only job summary, depending on test diagnosis. The remaining items are candidate follow-on slices, not a promise to ship the whole list in a week.

For every code slice: typecheck, focused affected tests, the relevant isolated verification recipe, a dated in-house changelog entry and an upstream-diff review. UI changes need fixture evidence; release needs the complete suite and a tested package. Existing verification documentation is evidence of intended coverage, not a claim that this checkout passed it today.

Defer a new workflow engine, additional model integrations, a replacement memory database, a broad server rewrite and cosmetic redesign until these concrete workflow gaps are addressed.
