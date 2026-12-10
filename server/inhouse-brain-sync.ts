// In-house: the brain's copy off this machine, a git remote such as a private GitHub repository. A token never goes on
// argv or into the repository's config: it reaches git as an HTTP header through GIT_CONFIG_* for that one call.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname } from "node:path";

import { BrainRefusal, git, withBrainLock } from "./inhouse-brain.ts";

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

function scrub(text: string | undefined, token?: string): string {
  const flat = (text ?? "").trim().split("\n").slice(-3).join(" ").slice(0, 300);
  return token ? flat.split(token).join("••••") : flat;
}

/** Puts the brain at `root` from the remote when `root` is missing or empty; a remote without the branch leaves `root` for a new brain the next sync pushes. */
export function cloneBrain(root: string, remote: BrainRemote): void {
  if (existsSync(root) && readdirSync(root).length) throw new BrainRefusal(`${root} already has files; the brain is only cloned into an empty folder.`);
  const url = checkRemoteUrl(remote.url), branch = checkBranch(remote.branch);
  mkdirSync(dirname(root), { recursive: true });
  const result = git(dirname(root), ["clone", "-q", "--branch", branch, "--", url, root], { env: remoteEnv(remote.token), timeoutMs: 180_000 });
  if (result.status === 0) return;
  const why = scrub(result.stderr || result.error?.message, remote.token);
  if (/Remote branch \S+ not found in upstream/i.test(why)) return;
  throw new BrainRefusal(`The brain could not be copied from ${url}: ${why}`);
}

export function setBrainRemote(root: string, url: string | null): void {
  const has = git(root, ["remote", "get-url", "origin"]).status === 0;
  if (!url) { if (has) git(root, ["remote", "remove", "origin"]); return; }
  const result = git(root, has ? ["remote", "set-url", "origin", checkRemoteUrl(url)] : ["remote", "add", "origin", checkRemoteUrl(url)]);
  if (result.status !== 0) throw new BrainRefusal(`The brain's remote could not be set: ${scrub(result.stderr)}`);
}

const count = (root: string, range: string): number => Number.parseInt(git(root, ["rev-list", "--count", range]).stdout.trim(), 10) || 0;

/** Fetch, then fast-forward, rebase this machine's commits on the remote's, or push, so both copies end the same.
 * A conflict or a dirty working tree leaves every local commit in place and answers "pending". */
export function syncBrain(root: string, remote: BrainRemote | null): BrainSyncResult {
  if (!remote?.url) return { state: "no-remote" };
  const branch = checkBranch(remote.branch);
  const env = remoteEnv(remote.token);
  return withBrainLock(root, () => {
    setBrainRemote(root, remote.url);
    const fetched = git(root, ["fetch", "-q", "origin", branch], { env, timeoutMs: 120_000 });
    const remoteRef = `refs/remotes/origin/${branch}`;
    const remoteHas = fetched.status === 0 || git(root, ["rev-parse", "--verify", "-q", remoteRef]).status === 0;
    if (fetched.status !== 0 && !/couldn't find remote ref|could not find remote ref/i.test(fetched.stderr)) {
      return { state: "pending", detail: `Could not reach the remote: ${scrub(fetched.stderr, remote.token)}` };
    }
    let pulled = false;
    if (remoteHas && fetched.status === 0) {
      const behind = count(root, `HEAD..${remoteRef}`), ahead = count(root, `${remoteRef}..HEAD`);
      if (behind && !ahead) {
        if (git(root, ["merge", "-q", "--ff-only", remoteRef]).status !== 0) return { state: "pending", detail: "The remote's changes could not be applied: a file here has unsaved edits." };
        pulled = true;
      } else if (behind && ahead) {
        if (git(root, ["status", "--porcelain", "--untracked-files=normal"]).stdout.trim()) return { state: "pending", detail: "Both copies changed and this one has unsaved edits; save or remove them first." };
        if (git(root, ["rebase", "-q", remoteRef]).status !== 0) {
          git(root, ["rebase", "--abort"]);
          return { state: "pending", detail: "Both copies changed the same lines. This machine's commits are kept; resolve it in the repository." };
        }
        pulled = true;
      }
      if (!count(root, `${remoteRef}..HEAD`)) return { state: pulled ? "pulled" : "up-to-date" };
    }
    const pushed = git(root, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`], { env, timeoutMs: 120_000 });
    if (pushed.status !== 0) return { state: "pending", detail: `Saved here; the push failed: ${scrub(pushed.stderr, remote.token)}` };
    return { state: pulled ? "pulled-and-pushed" : "pushed" };
  });
}
