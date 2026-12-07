# Fullsend merge readiness

`Fullsend Merge Readiness` guides pull requests toward merge and publishes a
commit status. The status is intended to be required alongside the existing
CI, review, and merge-queue checks; adding the workflow alone does not change
the repository ruleset.

## Policy

- For an automatic pass, the current PR head needs a current `APPROVED`
  review from the configured Fullsend review bot and the `ready-for-merge`
  label, with no `requires-manual-review` label. A label by itself is not
  proof of a review: it can be added by a person or remain after a new commit.
  This automatic path does not treat human change requests as a veto; any
  separate required GitHub review rules continue to apply.
- If the PR has `requires-manual-review` and a usable Fullsend review
  summary, eligible human approvals can resolve that manual review. The gate
  adds `ready-for-merge` and retains
  `requires-manual-review` so the manual decision remains distinguishable
  from an automatic Fullsend approval. A published Fullsend
  `CHANGES_REQUESTED` review remains blocking until it is dismissed or
  superseded by a later Fullsend approval; a later comment does not clear it.
  A latest dismissed review also cannot supply manual-review evidence.
- When Fullsend has not published a `COMMENTED` review tied to the current
  head, an owner may still approve after a Fullsend review summary. This is
  a **human override**: neither the label nor the comment proves Fullsend
  reviewed that commit, and the summary may predate the latest push. The gate
  checks the bot's immutable identity and its
  host-generated summary projection, but it cannot detect an unpublished
  Fullsend rejection. It blocks missing, malformed, or rejecting projections,
  including Fullsend's prior-rejection hold even if it was downgraded to a
  manual review. A newer summary invalidates an older native approval.
- An eligible person with repository write access may submit an approving
  GitHub review or leave a standalone `/lgtm` or `/approve` PR comment.
  A PR author who is eligible may use a command on their own PR; GitHub does
  not allow an author to submit an approving review of their own PR. Bots
  cannot supply human approvals.
- A maintainer can cover the whole PR. Otherwise, eligible owners must
  collectively cover every changed path, including both names of a rename.
  Unowned paths require a maintainer. GitHub identities and team ownership
  come from the trusted base branch's `.github/CODEOWNERS`, not from
  dashboard display names. Module and page owners need explicit reviewed
  CODEOWNERS entries before the gate can recognize them. The current core
  CODEOWNERS names `@accorvin` for core and team-tracker paths; it has no
  distinct page-owner mappings.
- Approvals and commands count only for the current head and must follow the
  latest Fullsend review and review summary. Pushes, rebases, and a new Fullsend review
  require fresh approval; a later change request or dismissed approval from
  the same person can revoke an earlier approval. Deleted or edited-away
  commands trigger re-evaluation. Permission, team-membership, and ownership
  changes do not necessarily trigger a run; an old label or status can remain
  until the next evaluation. The merge-group check re-evaluates current access.
  An authorized owner's self-command also applies to their own changes to
  this gate or `CODEOWNERS`, as with other owned paths.
- When current evidence no longer supports readiness, the gate removes a
  stale `ready-for-merge` label after rechecking the PR. It does not remove
  `requires-manual-review`. A draft keeps its existing label for continuity;
  the label may be stale after a push. The readiness status stays pending
  until the PR is ready and the gate rechecks it. A PR head shared with another PR is blocked
  because commit statuses are attached to commits, not individual PRs.

The gate's status comment explains the current decision and next steps.
Fullsend can skip an unchanged diff on synchronize, fail to publish a native
review, or skip a native `COMMENTED` review when there are no inline findings.
In these cases an authorized maintainer can request `/fs-review`; alternatively,
eligible owners can use the human override described above when the manual
label and usable review summary are present.

## Events and security boundary

The evaluator checks live GitHub API data for PR events, label changes,
created/edited/deleted comments, reviews, and merge groups. The privileged
workflow checks out only the trusted default-branch policy; it never checks
out or runs PR code. Review events pass through a separate unprivileged
signal workflow. No artifacts or content from that run are trusted: its
GitHub-recorded head SHA is only a hint for resolving exactly one current
PR through a paginated open-PR lookup. GitHub's commit-to-PR endpoint can
omit a fork PR even when that SHA is its current head. An unresolved or
ambiguous review signal sets a failure status on the recorded SHA instead of
authorizing a merge.
If GitHub reports a fork signal SHA that is not its actual current PR head,
resolution fails and a later PR event or fresh review may be needed.

Merge queues can contain multiple PRs even if the queue ref names only the
last one. The evaluator obtains queue entries from GitHub, validates the
complete applicable chain, and evaluates each PR before publishing the
synthetic merge-group status. Missing or ambiguous queue information and API
errors fail closed. Queue membership and head attribution should be checked
with a live pilot: the implementation must never assume that parsing the
last PR number alone represents an entire merge group.

GitHub's label and status APIs are separate operations. Re-reading current
state, handling change events, and evaluating the merge group reduce races,
but cannot make them atomic. A manually changed label, revoked permission, or
new push can temporarily leave the display and status out of sync. Require
the merge queue and the App-owned status to enforce the latest evaluation;
repository ruleset bypass actors remain able to bypass repository policy.
The workflow marks the status pending before setting up the evaluator, but a
failure to start the workflow, resolve its event, or obtain the App token can
prevent even that update; monitor workflow failures during the pilot.

## Rollout

1. Merge the workflow and action while the new status is **not required**.
   Verify successful and failing same-repo and fork PRs, eligible
   self-commands, dismissed/edited approvals, label changes, duplicate
   heads, and a multi-PR merge queue. Confirm the App token can read the
   repository's GraphQL merge queue and the configured teams. GraphQL queue
   access with the scoped App token has not yet been verified in GitHub
   Actions. If access is denied, the check must fail closed; arrange the
   needed App installation access before making it required.
2. In the `main branch protection` ruleset, add the `Fullsend Merge Readiness`
   commit status as a required check and bind it to the existing
   `rhai-org-pulse` GitHub App where the ruleset supports an integration ID.
   Keep the existing required checks and merge queue. Check both normal PR
   heads and synthetic merge-group commits before enforcing this setting.
3. Monitor status comments and workflow failures. To suspend the gate,
   remove its required status from the ruleset; changing workflow YAML alone
   does not remove a required check.
