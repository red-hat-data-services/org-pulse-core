# Code review criteria

Apply these criteria to the PR diff and the relevant surrounding code. Read
`AGENTS.md` for the authoritative hard constraints; violations are blocking.
For module changes, also read `docs/MODULES.md`. Compare behavior with the PR's
stated requirements when available. Report a finding only when the change
introduces or directly exposes an actionable issue; identify the affected code,
trigger, and consequence.

## Checklist

- **Correctness:** Check data shapes, edge cases, errors, concurrency, and
  assumptions at API boundaries.
- **Security:** Check input handling, authorization, injection, and exposure of
  sensitive data or secrets.
- **Project conventions:** Apply the hard constraints and relevant module
  requirements, including storage, secrets, exports, documentation, and
  `@openapi` annotations. OpenAPI validation checks the generated spec and
  operation counts, but does not verify every handler individually.
- **Performance:** Check for unbounded work, unnecessary requests or renders,
  and resource leaks.
- **Reuse:** For substantial new functionality, check existing shared APIs,
  platform extension points, and components for the same capability. Flag
  avoidable duplication when reuse fits the requirements and module boundaries.
- **Maintainability:** Flag complexity, dead code, or misleading names when they
  materially affect readability or behavior.

## Integration test coverage

Inspect changes under `modules/` and the PR's changes under `tests/integration/`.
The documented triggers include:

- Views or components combining data sources, implementing multi-step workflows,
  or rendering complex interactive UI.
- Server routes with non-trivial logic, aggregation, or stateful operations.
- Server logic fetching or transforming external data, calculating domain
  results, or orchestrating multi-step operations.

Exceptions are styling without logic changes, documentation-only changes,
non-behavioral manifest metadata, and trivial refactoring without behavior
changes. The existing policy also says to warn when *any* module file changes
without a matching integration test in the diff; that wording is broader than
the specific triggers above. Where the two readings differ, describe the missing
coverage and the ambiguity rather than asserting a resolved policy.

For a non-exempt change missing a matching test, identify the affected module files and behavior,
include **`Warning: Missing Integration Test Warning`**, and request appropriate
Playwright coverage under `tests/integration/`. Consider sidebar navigation,
view loading and rendering, API responses, and interactive workflows; give a
minimal test example when useful. Test filenames need not match module slugs.

## CI verdict

The Claude workflow expects structured output with `verdict` (`PASS` or `FAIL`)
and `unfixed_blocking_issues` (objects with `category` and `description`). Judge
the final PR state after any autofixes. Set `FAIL` and list every remaining
blocking issue for security vulnerabilities, bugs causing runtime errors,
breaking changes, and violations of `AGENTS.md` hard constraints. An issue
remains blocking even when the reviewer cannot fix it. Use a descriptive
category such as `security`, `bug`, `breaking-change`, or `hard-constraint`.

Set `PASS` with an empty array only when none of those blocking issues remain.
Minor suggestions, style nits, and issues fixed by autofix do not block. The
integration-test warning above is not separately listed as a CI verdict
criterion; report it without inventing a new blocking rule.

## Feedback

Be concise and actionable. Avoid style nitpicks that do not affect readability.
Frame ambiguous or subjective concerns as suggestions, not blockers. Limit
comments to the PR and directly affected code.
