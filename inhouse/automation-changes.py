#!/usr/bin/env python3
"""Before an upstream update: what changes for automations between two upstream versions.

    inhouse/automation-changes.py                 # from the release inhouse sits on to upstream/main (sync-upstream.sh runs this)
    inhouse/automation-changes.py v0.1.198 v0.1.205

Upstream's commit messages carry no notes, so this reads each merged pull request's description from GitHub
(gh, signed in) and reports five things:
  1. Limit numbers that changed: server constants named *_CAP / *_LIMIT / *_STOP_AT / *_CEILING / per-day /
     per-turn, old value -> new value, with the pull request (catches #8831, images 50 -> 100 a day).
  2. Limits on automations: lines that pair a routine / webhook / unattended / no-person word with a refusal,
     drop, switch-off, cap or owner-only word (the shape of #8314, which dropped pictures made in routines),
     plus pull request titles about a limit. Test and checklist lines are left out.
  3. Lines that cite a provider's terms or policy as the reason for a change.
  4. Every "Behaviour changes" (or "Breaking") section, in full, from any pull request in the range.
  5. Files our in-house commits patch that upstream changed in the range (rebase conflicts and moved checks).
Read sections 1 to 3 before every update. The report is also written to inhouse/logs/.
"""
import json, os, re, subprocess, sys

REPO_OWNER, REPO_NAME = "milind-soni", "OpenMausBot"
BRANCH = os.environ.get("INHOUSE_BRANCH", "inhouse")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

AUTOMATION = re.compile(
    r"routine|webhook|unattended|no person|nobody|person started|person's own|a person's|only for a person|"
    r"person-only|automatic turn|automatic work|scheduled|check-back|outside app|bot api|guest's turn|"
    r"handed[- ]on|hand-off|teammate|coordinator|room goal", re.I)
LIMIT = re.compile(
    r"refus|dropped|\bdrops?\b|switched off|turned off|\boff for\b|tool off|no longer|stops?\b|stopped|"
    r"\blimit|\bcap\b|ceiling|block|denied|not attached|owner[- ]only|only the owner|only when|only in a turn|"
    r"opt[- ]in|needs? a person|now asks|must ask", re.I)
TITLE_LIMIT = re.compile(
    r"\blimits?\b|\bcaps?\b|\bquota|\b\d+ (images?|pictures?|calls?|turns?|runs?) a day|a day instead of|"
    r"per (day|turn|reply)|ceiling|person[- ]only|only for a person", re.I)
TERMS = re.compile(
    r"\bthe terms\b|terms of (use|service|that|the|its)|\bterms exclude|usage polic|acceptable use|\bToS\b|"
    r"provider('s)? (rules?|polic)|not allowed by", re.I)
NOISE = re.compile(r"\.test\.|\btests? (pass|files)|\bpassed\b|^- \[[ x]\]|oxlint|typecheck|vitest|ratchet|^\$ ", re.I)
SKIP_HEADING = re.compile(r"verif|tests?\b|testing|checklist|screenshot|review|quick check|related|notes? for", re.I)
LIMIT_CONST = re.compile(r"^([-+])\s*(?:export\s+)?(?:const|let)\s+([A-Z][A-Z0-9_]*)\s*(?::[^=]+)?=\s*([^;]+);")
LIMIT_NAME = re.compile(r"(^|_)(CAP|LIMIT|STOP_AT|CEILING|QUOTA|PER_DAY|DAILY|PER_TURN|PER_REPLY|MAX_RUNS|MAX_TURNS|"
                        r"MAX_IMAGES)(_|$)")
SECTION = re.compile(r"^#{1,6}\s*(behaviou?r changes?|breaking( changes?)?)\s*$", re.I)


def git(*args):
    return subprocess.run(["git", *args], cwd=ROOT, check=True, capture_output=True, text=True).stdout.strip()


def default_range():
    base = git("merge-base", BRANCH, "upstream/main")
    return git("describe", "--tags", "--abbrev=0", "--match", "v*", base), \
        git("describe", "--tags", "--match", "v*", "upstream/main")


def pr_numbers(frm, to):
    nums = []
    for subject in git("log", "--format=%s", f"{frm}..{to}").splitlines():
        found = re.findall(r"\(#(\d+)\)", subject)
        if found:
            nums.append(int(found[-1]))
    return sorted(set(nums))


def fetch(nums):
    out = {}
    for i in range(0, len(nums), 40):
        chunk = nums[i:i + 40]
        fields = " ".join(
            f"p{n}: issueOrPullRequest(number: {n}) {{ ... on PullRequest {{ number title body url mergedAt }} }}"
            for n in chunk)
        query = f'query {{ repository(owner: "{REPO_OWNER}", name: "{REPO_NAME}") {{ {fields} }} }}'
        res = subprocess.run(["gh", "api", "graphql", "-f", f"query={query}"], capture_output=True, text=True)
        try:
            data = json.loads(res.stdout or "{}").get("data") or {}
        except json.JSONDecodeError:
            data = {}
        if not data:
            sys.exit(f"gh could not read pull requests (is gh signed in?): {res.stderr.strip()[:300]}")
        for pr in (data.get("repository") or {}).values():
            if pr and pr.get("number"):
                out[pr["number"]] = pr
    return out


def strip(body):
    body = re.sub(r"<!--.*?-->", "", body or "", flags=re.S)
    return body.split("## Summary by CodeRabbit")[0]


def sections(body):
    keep, inside = [], False
    for line in body.splitlines():
        if re.match(r"^#{1,6}\s", line):
            inside = bool(SECTION.match(line.strip()))
            continue
        if inside and line.strip():
            keep.append(line.rstrip())
    return keep


def prose(body):
    """Body lines outside the verification / test / checklist sections, without test-output noise."""
    keep, skipping = [], False
    for line in body.splitlines():
        text = line.strip()
        if re.match(r"^#{1,6}\s", text):
            skipping = bool(SKIP_HEADING.search(text))
            continue
        if text and not skipping and not NOISE.search(text):
            keep.append(text)
    return keep


def limit_lines(pr, body):
    hits = [f"(title) {pr['title']}"] if TITLE_LIMIT.search(pr["title"]) else []
    for text in [pr["title"], *prose(body)]:
        if AUTOMATION.search(text) and LIMIT.search(text):
            hits.append(text)
    return hits


def terms_lines(body):
    return [t for t in prose(body) if TERMS.search(t)]


def changed_limits(frm, to):
    old, new = {}, {}
    diff = git("diff", "-U0", f"{frm}..{to}", "--", "server", "src", ":(exclude)*.test.ts", ":(exclude)*.test.tsx")
    for line in diff.splitlines():
        m = LIMIT_CONST.match(line)
        if m and LIMIT_NAME.search(m.group(2)):
            (old if m.group(1) == "-" else new)[m.group(2)] = m.group(3).strip()
    rows = []
    for name in sorted(set(old) | set(new)):
        if old.get(name) == new.get(name):
            continue
        subj = git("log", "--format=%s", "-G", f"{name}[ :][^=]*=", f"{frm}..{to}", "--", "server", "src").splitlines()
        where = subj[0] if subj else "commit not found"
        rows.append(f"- {name}: {old.get(name, '(new)')} -> {new.get(name, '(removed)')}   [{where}]")
    return rows


def patched_files(frm, to):
    ours = set(git("diff", "--name-only", f"{git('merge-base', BRANCH, 'upstream/main')}..{BRANCH}").splitlines())
    ours = {f for f in ours if not f.startswith("inhouse/")}
    theirs = set(git("diff", "--name-only", f"{frm}..{to}").splitlines())
    return sorted(ours & theirs)


def main():
    frm, to = (sys.argv[1], sys.argv[2]) if len(sys.argv) >= 3 else default_range()
    subprocess.run(["git", "fetch", "-q", "upstream", "--tags"], cwd=ROOT, check=False)
    nums = pr_numbers(frm, to)
    prs = fetch(nums)
    limits, changes, terms = [], [], []
    for n in nums:
        pr = prs.get(n)
        if not pr:
            continue
        body = strip(pr.get("body"))
        head = f"#{n} {pr['title']}\n  {pr['url']}"
        hits = limit_lines(pr, body)
        if hits:
            limits.append(head + "".join(f"\n  - {h[:400]}" for h in hits[:8]))
        cited = terms_lines(body)
        if cited:
            terms.append(head + "".join(f"\n  - {t[:400]}" for t in cited[:6]))
        sect = sections(body)
        if sect:
            changes.append(head + "".join(f"\n  {s[:400]}" for s in sect[:15]))
    files = patched_files(frm, to)
    numbers = changed_limits(frm, to)
    report = [
        f"# Upstream {frm} -> {to}: what changes for automations",
        f"{len(nums)} pull requests merged, {len(prs)} read from GitHub.",
        "",
        f"## 1. Limit numbers that changed ({len(numbers)})",
        "", *(numbers or ["(none)"]), "",
        f"## 2. Limits on automations ({len(limits)})",
        "Lines pairing routines / webhooks / unattended / no-person turns with a refusal, drop, switch-off, cap or",
        "owner-only rule, and titles about a limit. Read every one before updating; any that would stop a Craven or",
        "8zero8 job needs a decision.",
        "", *(limits or ["(none found)"]), "",
        f"## 3. Provider terms or policy cited ({len(terms)})",
        "", *(terms or ["(none found)"]), "",
        f"## 4. Behaviour changes sections ({len(changes)})",
        "", *(changes or ["(none found)"]), "",
        f"## 5. Files we patch that upstream changed ({len(files)})",
        "Re-check each against inhouse/CHANGELOG.md; the guard tests must still pass after the rebase.",
        "", *([f"- {f}" for f in files] or ["(none)"]), "",
    ]
    text = "\n".join(report)
    os.makedirs(os.path.join(ROOT, "inhouse", "logs"), exist_ok=True)
    path = os.path.join(ROOT, "inhouse", "logs", f"automation-changes-{frm}-{to}.md")
    with open(path, "w") as fh:
        fh.write(text)
    print(text)
    print(f"Saved: {path}")


if __name__ == "__main__":
    main()
