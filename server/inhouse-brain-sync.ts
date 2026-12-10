// In-house: the brain's copy off this machine, a git remote such as a private GitHub repository. A token never goes on
// argv or into the repository's config: it reaches git as an HTTP header through GIT_CONFIG_* for that one call.
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { BrainRefusal, git, gitAsync, withBrainLockAsync } from "./inhouse-brain.ts";

export interface BrainRemote {
  url: string;
  branch?: string;
  token?: string;
}

export type BrainSyncState = "no-remote" | "up-to-date" | "pushed" | "pulled" | "pulled-and-pushed" | "pending";

export interface BrainSyncResult {
  state: BrainSyncState;
  detail?: string;
}

/** https://host/owner/repo(.git), ssh://…, git@host:owner/repo, or a local path or file:// URL; never a URL carrying a user's password or token. */
export function checkRemoteUrl(url: unknown): string {
  if (typeof url !== "string" || !url.trim()) throw new BrainRefusal("Give the repository's address, for example https://github.com/you/brain.git.");
  const clean = url.trim();
  if (/^https:\/\//i.test(clean)) {
    let parsed: URL;
    try { parsed = new URL(clean); } catch { throw new BrainRefusal("That repository address is not a valid URL."); }
    if (parsed.password || parsed.username) throw new BrainRefusal("Put the token in the token field, not in the address.");
    return clean;
  }
  if (/^(ssh|file):\/\/[^\s]+$/i.test(clean) || /^\/[^\s]+$/.test(clean) || /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/.test(clean)) return clean;
  throw new BrainRefusal("Use an https://, SSH or local repository address.");
}

export function checkBranch(branch: unknown): string {
  const value = typeof branch === "string" && branch.trim() ? branch.trim() : "main";
  if (!/^[A-Za-z0-9._/-]{1,100}$/.test(value) || value.includes("..") || value.startsWith("-") || value.startsWith("/")) throw new BrainRefusal("That branch name is not valid.");
  return value;
}

export function remoteEnv(token?: string): NodeJS.ProcessEnv {
  if (!token) return {};
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  };
}

const CLONE_TIMEOUT_MS = 180_000, STALE_CLONE_MS = 2 * CLONE_TIMEOUT_MS, STALE_REF_LOCK_MS = 3 * 60_000;

function scrub(text: string | undefined, token?: string): string {
  const flat = (text ?? "").trim().split("\n").slice(-3).join(" ").slice(0, 300);
  return token ? flat.split(token).join("••••") : flat;
}

/** Puts the brain at `root` from the remote when `root` is missing or empty; a remote without the branch leaves `root` for a new brain the next sync pushes. */
export async function cloneBrain(root: string, remote: BrainRemote): Promise<void> {
  if (existsSync(root) && readdirSync(root).length) throw new BrainRefusal(`${root} already has files; the brain is only cloned into an empty folder.`);
  const url = checkRemoteUrl(remote.url), branch = checkBranch(remote.branch);
  const parent = dirname(root), prefix = `.${basename(root)}.cloning-`;
  mkdirSync(parent, { recursive: true });
  for (const name of readdirSync(parent)) {
    if (!name.startsWith(prefix)) continue;
    try { if (Date.now() - statSync(join(parent, name)).mtimeMs > STALE_CLONE_MS) rmSync(join(parent, name), { recursive: true, force: true }); } catch { continue; }
  }
  const unfinished = join(parent, `${prefix}${process.pid}-${Date.now().toString(36)}`);
  try {
    const result = await gitAsync(parent, ["clone", "-q", "--branch", branch, "--", url, unfinished], { env: remoteEnv(remote.token), timeoutMs: CLONE_TIMEOUT_MS });
    if (result.status !== 0) {
      const why = scrub(result.stderr || result.error?.message, remote.token);
      if (/Remote branch \S+ not found in upstream/i.test(why)) return;
      throw new BrainRefusal(`The brain could not be copied from ${url}: ${why}`);
    }
    if (existsSync(root)) {
      if (readdirSync(root).length) throw new BrainRefusal(`${root} gained files while the brain was being copied; it was left as it is.`);
      try { rmSync(root, { recursive: true }); } catch { return copyCloneInto(unfinished, root); }
    }
    renameSync(unfinished, root);
  } finally {
    rmSync(unfinished, { recursive: true, force: true });
  }
}

/** For a `root` the OS will not remove, such as a mount point: `.git` arrives last, in one rename, so a copy cut short is never taken for the brain. */
function copyCloneInto(clone: string, root: string): void {
  try {
    for (const name of readdirSync(clone)) if (name !== ".git") cpSync(join(clone, name), join(root, name), { recursive: true, verbatimSymlinks: true });
    const incoming = join(root, `.git.incoming-${process.pid}`);
    cpSync(join(clone, ".git"), incoming, { recursive: true, verbatimSymlinks: true });
    renameSync(incoming, join(root, ".git"));
  } catch (error) {
    for (const name of readdirSync(root)) rmSync(join(root, name), { recursive: true, force: true });
    throw new BrainRefusal(`The brain could not be copied into ${root}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** git leaves `<ref>.lock` behind when it is killed mid-update, and every later fetch then refuses that ref. */
function clearStaleRefLocks(root: string): void {
  const dotGit = join(root, ".git");
  const visit = (dir: string, locksHere: boolean) => {
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      const path = join(dir, name);
      try {
        const info = statSync(path);
        if (info.isDirectory()) visit(path, true);
        else if (locksHere && name.endsWith(".lock") && Date.now() - info.mtimeMs > STALE_REF_LOCK_MS) rmSync(path, { force: true });
      } catch { continue; }
    }
  };
  visit(join(dotGit, "refs"), true);
  for (const name of ["packed-refs.lock", "FETCH_HEAD.lock"]) {
    try { if (Date.now() - statSync(join(dotGit, name)).mtimeMs > STALE_REF_LOCK_MS) rmSync(join(dotGit, name), { force: true }); } catch { continue; }
  }
}

/** Why the remote refused to list its branches with `token`, or null when it answered. */
export async function remoteRefusal(cwd: string, url: string, token?: string): Promise<string | null> {
  const result = await gitAsync(cwd, ["ls-remote", "--heads", "--", checkRemoteUrl(url)], { env: remoteEnv(token), timeoutMs: 60_000 });
  return result.status === 0 ? null : scrub(result.stderr || result.error?.message, token) || "no answer";
}

/** git's words when an HTTPS host turned the credentials away; GitHub answers "not found" for a private repo it will not show. */
export const isAccessRefusal = (why: string): boolean =>
  /authentication failed|could not read username|terminal prompts disabled|repository not found|access denied|permission denied|returned error: 40[134]/i.test(why);

async function setBrainRemote(root: string, url: string): Promise<void> {
  const has = (await gitAsync(root, ["remote", "get-url", "origin"])).status === 0;
  const result = await gitAsync(root, has ? ["remote", "set-url", "origin", checkRemoteUrl(url)] : ["remote", "add", "origin", checkRemoteUrl(url)]);
  if (result.status !== 0) throw new BrainRefusal(`The brain's remote could not be set: ${scrub(result.stderr)}`);
}

const countNow = (root: string, range: string): number => Number.parseInt(git(root, ["rev-list", "--count", range]).stdout.trim(), 10) || 0;
const count = async (root: string, range: string): Promise<number> => Number.parseInt((await gitAsync(root, ["rev-list", "--count", range])).stdout.trim(), 10) || 0;

/** Fetch, then fast-forward, rebase this machine's commits on the remote's, or push, so both copies end the same.
 * Only the local merge holds the brain's lock, and it never yields while holding it: bots keep saving while the network steps run.
 * A conflict or a dirty working tree leaves every local commit in place and answers "pending". */
export async function syncBrain(root: string, remote: BrainRemote | null): Promise<BrainSyncResult> {
  if (!remote?.url) return { state: "no-remote" };
  const branch = checkBranch(remote.branch);
  const env = remoteEnv(remote.token);
  await setBrainRemote(root, remote.url);
  clearStaleRefLocks(root);
  const fetched = await gitAsync(root, ["fetch", "-q", "origin", branch], { env, timeoutMs: 120_000 });
  const remoteRef = `refs/remotes/origin/${branch}`;
  if (fetched.status !== 0 && !/couldn't find remote ref|could not find remote ref/i.test(fetched.stderr)) {
    return { state: "pending", detail: `Could not reach the remote: ${scrub(fetched.stderr || fetched.error?.message, remote.token)}` };
  }
  const merged = await withBrainLockAsync(root, (): BrainSyncResult | { pulled: boolean } => {
    if (fetched.status !== 0) return { pulled: false };
    const behind = countNow(root, `HEAD..${remoteRef}`), ahead = countNow(root, `${remoteRef}..HEAD`);
    if (behind && !ahead) {
      if (git(root, ["merge", "-q", "--ff-only", remoteRef]).status !== 0) return { state: "pending", detail: "The remote's changes could not be applied: a file here has unsaved edits." };
      return { pulled: true };
    }
    if (behind && ahead) {
      if (git(root, ["status", "--porcelain", "--untracked-files=normal"]).stdout.trim()) return { state: "pending", detail: "Both copies changed and this one has unsaved edits; save or remove them first." };
      if (git(root, ["rebase", "-q", remoteRef]).status !== 0) {
        git(root, ["rebase", "--abort"]);
        return { state: "pending", detail: "Both copies changed the same lines. This machine's commits are kept; resolve it in the repository." };
      }
      return { pulled: true };
    }
    return { pulled: false };
  });
  if ("state" in merged) return merged;
  const { pulled } = merged;
  if (fetched.status === 0 && !(await count(root, `${remoteRef}..HEAD`))) return { state: pulled ? "pulled" : "up-to-date" };
  const pushed = await gitAsync(root, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`], { env, timeoutMs: 120_000 });
  if (pushed.status !== 0) return { state: "pending", detail: `Saved here; the push failed: ${scrub(pushed.stderr || pushed.error?.message, remote.token)}` };
  return { state: pulled ? "pulled-and-pushed" : "pushed" };
}
