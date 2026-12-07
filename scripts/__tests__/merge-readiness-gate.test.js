// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  GitHubApi,
  currentApprovers,
  currentHeadApprovalComments,
  evaluateReadiness,
  ownersForPath,
  parseCodeowners,
  resolveMergeGroup,
  runMergeGroupGate,
  runPullRequestGate
} from '../merge-readiness-gate.mjs'

const HEAD = 'a'.repeat(40)
const OLD_HEAD = 'b'.repeat(40)
const BASE = 'c'.repeat(40)
const REVIEW_BOT = { login: 'fullsend-ai-review[bot]', type: 'Bot', id: 278716355 }
const HUMAN = (login) => ({ login, type: 'User' })
const CODEOWNERS = `
/modules/alpha/ @alice
/modules/beta/ @bob
/modules/private/ @red-hat-data-services/product-owners
/deploy/release.yaml
`
const ENTRIES = parseCodeowners(CODEOWNERS)
const TEAMS = new Map([
  ['@red-hat-data-services/org-pulse-maintainers', new Set(['morgan'])],
  ['@red-hat-data-services/product-owners', new Set(['paige'])]
])

function botReview(state = 'APPROVED', commit = HEAD, id = 1, user = REVIEW_BOT) {
  return { id, state, commit_id: commit, submitted_at: `2026-12-07T10:00:0${id}Z`, user }
}

function humanReview(login, state = 'APPROVED', time = '2026-12-07T10:10:00Z', commit = HEAD) {
  return { id: 99, state, commit_id: commit, submitted_at: time, user: HUMAN(login) }
}

function command(id, login, body = '/approve', time = '2026-12-07T10:05:00Z') {
  return { id, body, user: HUMAN(login), created_at: time, updated_at: time }
}

function fullsendComment(action = 'comment', time = '2026-12-07T10:01:00Z') {
  const projection = Buffer.from(JSON.stringify({ version: 2, action, findings: [] })).toString('base64')
  return {
    id: 700, user: REVIEW_BOT, created_at: time, updated_at: time,
    body: `<!-- fullsend:review-agent -->\n<!-- fullsend:review-findings-v2:${projection} -->\nReview summary`
  }
}

function baseScenario(overrides = {}) {
  return {
    pullRequest: {
      number: 17,
      state: 'open',
      draft: false,
      user: HUMAN('alice'),
      head: { sha: HEAD },
      base: { sha: BASE, ref: 'main', repo: { full_name: 'red-hat-data-services/org-pulse-core' } },
      changed_files: 1,
      labels: [{ name: 'ready-for-merge' }]
    },
    reviews: [botReview()],
    comments: [],
    timeline: [{ event: 'committed', sha: HEAD }],
    changedFiles: [{ filename: 'modules/alpha/index.js' }],
    entries: ENTRIES,
    teamMembers: TEAMS,
    permissions: new Map([['alice', 'write'], ['bob', 'write'], ['paige', 'write'], ['morgan', 'write']]),
    sharedHeads: [],
    ...overrides
  }
}

function manualScenario({ commands = [command(10, 'alice')], ...overrides } = {}) {
  const scenario = baseScenario(overrides)
  scenario.pullRequest = {
    ...scenario.pullRequest,
    labels: [{ name: 'requires-manual-review' }, { name: 'ready-for-merge' }]
  }
  scenario.reviews = overrides.reviews ?? [botReview('COMMENTED')]
  scenario.comments = [...commands, fullsendComment('comment', '2026-12-07T10:00:00Z')]
  scenario.timeline = overrides.timeline ?? [
    { event: 'committed', sha: HEAD },
    ...commands.map(({ id }) => ({ event: 'commented', id }))
  ]
  return scenario
}

const passes = (scenario) => evaluateReadiness(scenario).state === 'success'

function overrideScenario(overrides = {}) {
  const scenario = manualScenario({ reviews: [], ...overrides })
  scenario.comments[scenario.comments.length - 1] = fullsendComment()
  return scenario
}

describe('owner override without a commit-bound Fullsend review', () => {
  it('allows current owners to accept responsibility and adds the ready label', async () => {
    const scenario = overrideScenario()
    expect(evaluateReadiness(scenario).reason).toMatch(/head is unverified/)
    scenario.pullRequest.labels = [{ name: 'requires-manual-review' }]
    const api = fakeApi(scenario)
    await runPullRequestGate(api, 17)
    expect(api.calls.some(({ kind }) => kind === 'add-label')).toBe(true)
    expect(api.calls.some(({ kind, state }) => kind === 'status' && state === 'success')).toBe(true)
  })

  it('allows an owner to accept a new head after an older Fullsend summary', () => {
    const scenario = overrideScenario()
    scenario.timeline = [
      { event: 'committed', sha: OLD_HEAD }, { event: 'commented', id: 700 },
      { event: 'committed', sha: HEAD }, { event: 'commented', id: 10 }
    ]
    expect(evaluateReadiness(scenario).reason).toMatch(/head is unverified/)
    expect(passes(scenario)).toBe(true)
  })

  it('requires the actual bot, a valid host projection, and the manual-review label', () => {
    for (const invalid of [
      { ...fullsendComment(), user: HUMAN('fullsend-ai-review[bot]') },
      { ...fullsendComment(), user: { ...REVIEW_BOT, id: 42 } },
      { ...fullsendComment(), body: '<!-- fullsend:review-agent -->\nforged summary' },
      { ...fullsendComment(), body: fullsendComment().body + '\n<!-- fullsend:review-findings-v2:e30= -->' },
      fullsendComment('reject')
    ]) {
      const scenario = overrideScenario()
      scenario.comments[1] = invalid
      expect(passes(scenario)).toBe(false)
    }
    const noLabel = overrideScenario()
    noLabel.pullRequest.labels = [{ name: 'ready-for-merge' }]
    expect(passes(noLabel)).toBe(false)
    const riskDowngrade = overrideScenario()
    riskDowngrade.comments[1] = fullsendComment('approve')
    expect(passes(riskDowngrade)).toBe(true)
  })

  it('requires a new command after the current head and latest Fullsend summary or edit', () => {
    const scenario = overrideScenario()
    scenario.comments[0].created_at = '2026-12-07T10:00:30Z'
    expect(passes(scenario)).toBe(false)
    scenario.comments[0].created_at = '2026-12-07T10:05:00Z'
    scenario.comments[1].updated_at = '2026-12-07T10:06:00Z'
    expect(passes(scenario)).toBe(false)
    scenario.comments[1].updated_at = '2026-12-07T10:01:00Z'
    scenario.timeline = [{ event: 'commented', id: 10 }, { event: 'committed', sha: HEAD }]
    expect(passes(scenario)).toBe(false)
  })

  it('never bypasses a published Fullsend rejection or dismissal, including from an older head', () => {
    for (const state of ['CHANGES_REQUESTED', 'DISMISSED']) {
      expect(passes(overrideScenario({ reviews: [botReview(state, OLD_HEAD)] }))).toBe(false)
    }
  })

  it('also rejects missing or rejecting projections with a current-head native manual review', () => {
    const noSummary = manualScenario()
    noSummary.comments = noSummary.comments.filter(({ user }) => user.type !== 'Bot')
    expect(passes(noSummary)).toBe(false)
    const rejection = manualScenario()
    rejection.comments[1] = fullsendComment('reject', '2026-12-07T10:00:00Z')
    expect(passes(rejection)).toBe(false)
  })

  it('does not use an older native approval if a newer Fullsend summary appeared', () => {
    const scenario = baseScenario({ comments: [fullsendComment()] })
    expect(passes(scenario)).toBe(false)
    scenario.pullRequest.labels.push({ name: 'requires-manual-review' })
    scenario.comments.push(command(10, 'alice'))
    scenario.timeline.push({ event: 'commented', id: 10 })
    expect(passes(scenario)).toBe(true)
  })

  it('accepts a native approval when Fullsend edits its existing summary to add host markers', () => {
    const comment = fullsendComment('approve', '2026-12-07T10:00:00Z')
    comment.updated_at = '2026-12-07T10:00:02Z'
    comment.body = comment.body.replace('<!-- fullsend:review-agent -->\n', `<!-- fullsend:review-agent -->\n<!-- fullsend:review-diff-hash:${'d'.repeat(64)} -->\n<!-- fullsend:review-head:${HEAD} -->\n`)
    expect(passes(baseScenario({ comments: [comment] }))).toBe(true)
    comment.body = comment.body.replace(HEAD, OLD_HEAD)
    expect(passes(baseScenario({ comments: [comment] }))).toBe(false)
    comment.body = fullsendComment('approve').body
    expect(passes(baseScenario({ comments: [comment] }))).toBe(false)
    comment.body = fullsendComment('comment').body
    comment.updated_at = '2026-12-07T10:00:01Z'
    expect(passes(baseScenario({ comments: [comment] }))).toBe(false)
  })
})

describe('Fullsend review evidence', () => {
  it('accepts the ready label only with the trusted Fullsend approval for the current head', () => {
    expect(passes(baseScenario())).toBe(true)
    expect(passes(baseScenario({ reviews: [] }))).toBe(false)
    expect(passes(baseScenario({ reviews: [botReview('APPROVED', OLD_HEAD)] }))).toBe(false)
    expect(passes(baseScenario({ reviews: [botReview('APPROVED', HEAD, 1, HUMAN('fullsend-ai-review[bot]'))] }))).toBe(false)
    expect(passes(baseScenario({ reviews: [botReview('APPROVED', HEAD, 1, { ...REVIEW_BOT, id: 123 })] }))).toBe(false)
  })

  it('rejects missing labels, blocked reviews, dismissed reviews, and stale ready labels', () => {
    const noLabel = baseScenario()
    noLabel.pullRequest.labels = []
    expect(passes(noLabel)).toBe(false)
    expect(passes(baseScenario({ reviews: [botReview('CHANGES_REQUESTED')] }))).toBe(false)
    expect(passes(baseScenario({ reviews: [botReview('DISMISSED')] }))).toBe(false)
    expect(passes(baseScenario({ reviews: [botReview('APPROVED'), botReview('CHANGES_REQUESTED', HEAD, 2)] }))).toBe(false)
    const conflicting = baseScenario()
    conflicting.pullRequest.labels.push({ name: 'requires-manual-review' })
    expect(passes(conflicting)).toBe(false)
  })

  it('never treats a manual label and a human command as permission to bypass changes requested', () => {
    const scenario = manualScenario({ reviews: [botReview('CHANGES_REQUESTED')] })
    scenario.pullRequest.labels.push({ name: 'ready-for-merge' })
    expect(passes(scenario)).toBe(false)
  })

  it('keeps an undismissed Fullsend change request blocking after a later comment', () => {
    const reviews = [botReview('CHANGES_REQUESTED', OLD_HEAD, 1), botReview('COMMENTED', HEAD, 2)]
    expect(passes(manualScenario({ reviews }))).toBe(false)

    // GitHub changes the original review state on dismissal.
    reviews[0].state = 'DISMISSED'
    expect(passes(manualScenario({ reviews }))).toBe(true)
  })

  it('clears an older Fullsend change request when Fullsend later approves', () => {
    const reviews = [botReview('CHANGES_REQUESTED', OLD_HEAD, 1), botReview('APPROVED', HEAD, 2)]
    expect(passes(baseScenario({ reviews }))).toBe(true)
    reviews.push(botReview('CHANGES_REQUESTED', HEAD, 3), botReview('COMMENTED', HEAD, 4))
    expect(passes(manualScenario({ reviews }))).toBe(false)
  })

  it('does not let a spoofed Fullsend approval clear an active change request', () => {
    const reviews = [
      botReview('CHANGES_REQUESTED', OLD_HEAD, 1),
      botReview('APPROVED', HEAD, 2, { ...REVIEW_BOT, id: 42 }),
      botReview('COMMENTED', HEAD, 3)
    ]
    expect(passes(manualScenario({ reviews }))).toBe(false)
  })
})

describe('manual review authorization', () => {
  it('accepts trailing CODEOWNERS comments and keeps explicit unowned rules', () => {
    const entries = parseCodeowners('/modules/alpha/ @alice # Alpha owner\n/deploy/ # Intentionally unowned\n')
    expect(ownersForPath(entries, 'modules/alpha/page.vue')).toEqual(['@alice'])
    expect(ownersForPath(entries, 'deploy/release.yaml')).toEqual([])
    expect(() => parseCodeowners('/modules/alpha/ invalid-owner # no valid owner')).toThrow()
  })

  it('anchors CODEOWNERS patterns containing a slash to the repository root', () => {
    const entries = parseCodeowners('modules/alpha/ @alice\nmodules/beta/file.js @bob\n')
    expect(ownersForPath(entries, 'modules/alpha/page.vue')).toEqual(['@alice'])
    expect(ownersForPath(entries, 'nested/modules/alpha/page.vue')).toBeNull()
    expect(ownersForPath(entries, 'modules/beta/file.js')).toEqual(['@bob'])
    expect(ownersForPath(entries, 'nested/modules/beta/file.js')).toBeNull()
  })

  it('allows the owner to explicitly approve their own PR on the current head', () => {
    const scenario = manualScenario()
    scenario.pullRequest.labels = [{ name: 'requires-manual-review' }]
    const result = evaluateReadiness(scenario)
    expect(result.state).toBe('pending')
    expect(result.needsReadyLabel).toBe(true)
    scenario.pullRequest.labels.push({ name: 'ready-for-merge' })
    expect(evaluateReadiness(scenario).state).toBe('success')
  })

  it('does not grant implicit author approval, author native self-approval, or a stale command', () => {
    expect(passes(manualScenario({ commands: [] }))).toBe(false)
    expect(passes(manualScenario({ commands: [], reviews: [botReview('COMMENTED'), humanReview('alice')] }))).toBe(false)
    const stale = manualScenario({
      commands: [command(10, 'alice')],
      timeline: [{ event: 'committed', sha: OLD_HEAD }, { event: 'commented', id: 10 }, { event: 'committed', sha: HEAD }]
    })
    expect(passes(stale)).toBe(false)
  })

  it('requires a current write-capable human owner or maintainer', () => {
    const readOnly = manualScenario({ permissions: new Map([['alice', 'read']]) })
    expect(passes(readOnly)).toBe(false)
    const outsider = manualScenario({ commands: [command(11, 'bob')] })
    expect(passes(outsider)).toBe(false)
    const bot = manualScenario({ commands: [{ ...command(12, 'alice'), user: { login: 'alice', type: 'Bot' } }] })
    expect(passes(bot)).toBe(false)
    const maintainer = manualScenario({ commands: [command(13, 'morgan')] })
    expect(passes(maintainer)).toBe(true)
  })

  it('allows repository maintain/admin roles to override all paths, but not unrelated write users', () => {
    const changedFiles = [{ filename: 'unowned/path.js' }]
    for (const role of ['maintain', 'admin']) {
      const scenario = manualScenario({
        changedFiles,
        commands: [command(20, 'zoe')],
        permissions: new Map([['zoe', role]])
      })
      expect(passes(scenario)).toBe(true)
    }
    const writer = manualScenario({
      changedFiles,
      commands: [command(20, 'zoe')],
      permissions: new Map([['zoe', 'write']])
    })
    expect(passes(writer)).toBe(false)
  })

  it('requires every affected path to be covered, including rename sources', () => {
    const changedFiles = [
      { filename: 'modules/alpha/new.js', previous_filename: 'modules/beta/old.js' },
      { filename: 'modules/private/page.vue' }
    ]
    const aliceOnly = manualScenario({ changedFiles })
    expect(passes(aliceOnly)).toBe(false)
    const allOwners = manualScenario({
      changedFiles,
      commands: [command(10, 'alice'), command(11, 'bob'), command(12, 'paige')]
    })
    expect(passes(allOwners)).toBe(true)
    const maintainer = manualScenario({ changedFiles, commands: [command(13, 'morgan')] })
    expect(passes(maintainer)).toBe(true)
  })

  it('requires a maintainer for unowned paths and honors last-match-wins empty ownership', () => {
    expect(ownersForPath(ENTRIES, 'deploy/release.yaml')).toEqual([])
    const unowned = [{ filename: 'deploy/release.yaml' }]
    expect(passes(manualScenario({ changedFiles: unowned }))).toBe(false)
    expect(passes(manualScenario({ changedFiles: unowned, commands: [command(13, 'morgan')] }))).toBe(true)
  })

  it('fails closed if another PR shares the same head or the PR is a draft', () => {
    expect(passes(baseScenario({ sharedHeads: [22] }))).toBe(false)
    const draft = baseScenario()
    draft.pullRequest.draft = true
    expect(passes(draft)).toBe(false)
  })
})

describe('fresh human approval signals', () => {
  it('accepts only live standalone commands after the current-head timeline entry', () => {
    const comments = [command(1, 'alice'), command(2, 'alice', 'please /approve'), command(3, 'alice', '/lgtm')]
    const timeline = [
      { event: 'committed', sha: OLD_HEAD }, { event: 'commented', id: 1 },
      { event: 'committed', sha: HEAD }, { event: 'commented', id: 2 },
      { event: 'commented', id: 3 }, { event: 'commented', id: 4 }
    ]
    expect(currentHeadApprovalComments(timeline, comments, HEAD).map(({ id }) => id)).toEqual([3])
  })

  it('does not resurrect a deleted or edited-away command', () => {
    const timeline = [{ event: 'committed', sha: HEAD }, { event: 'commented', id: 1 }, { event: 'commented', id: 2 }]
    const live = [command(2, 'alice', 'I changed my mind')]
    expect(currentHeadApprovalComments(timeline, live, HEAD)).toEqual([])
  })

  it('requires a fresh command after a force push, even if the same head returns', () => {
    const comments = [command(1, 'alice'), command(2, 'alice', '/lgtm')]
    const timeline = [
      { event: 'committed', sha: HEAD }, { event: 'commented', id: 1 },
      { event: 'head_ref_force_pushed' }, { event: 'commented', id: 2 }
    ]
    expect(currentHeadApprovalComments(timeline, comments, HEAD).map(({ id }) => id)).toEqual([2])
  })

  it('revokes an earlier command when that reviewer later requests changes', () => {
    const comments = [command(1, 'bob', '/lgtm', '2026-12-07T10:05:00Z')]
    const reviews = [humanReview('bob', 'CHANGES_REQUESTED', '2026-12-07T10:06:00Z')]
    expect(currentApprovers(reviews, { headSha: HEAD, authorLogin: 'alice', comments })).not.toContain('bob')
    comments[0].updated_at = '2026-12-07T10:07:00Z'
    expect(currentApprovers(reviews, { headSha: HEAD, authorLogin: 'alice', comments })).not.toContain('bob')
  })

  it('revokes an earlier command when a prior review is dismissed later', () => {
    const comments = [command(1, 'bob', '/lgtm', '2026-12-07T10:05:00Z')]
    const review = humanReview('bob', 'APPROVED', '2026-12-07T10:04:00Z')
    const timeline = [{ event: 'review_dismissed', created_at: '2026-12-07T10:06:00Z', dismissed_review: { review_id: review.id } }]
    expect(currentApprovers([review], { headSha: HEAD, authorLogin: 'alice', comments, timeline })).not.toContain('bob')
  })

  it('requires a new approval after the head changes', () => {
    const reviews = [humanReview('bob', 'APPROVED', '2026-12-07T10:05:00Z', OLD_HEAD)]
    expect(currentApprovers(reviews, { headSha: HEAD, authorLogin: 'alice', comments: [] })).toEqual([])
  })

  it('requires a native approval after a force push even if the same head returns', () => {
    const review = humanReview('bob')
    const scenario = manualScenario({ commands: [], reviews: [botReview('COMMENTED'), review], changedFiles: [{ filename: 'modules/beta/index.js' }] })
    scenario.timeline = [{ event: 'committed', sha: HEAD }, { event: 'reviewed', id: review.id }]
    expect(passes(scenario)).toBe(true)
    scenario.timeline.push({ event: 'head_ref_force_pushed' })
    expect(passes(scenario)).toBe(false)
    scenario.timeline.push({ event: 'reviewed', id: review.id })
    expect(passes(scenario)).toBe(true)
  })

  it('invalidates an earlier manual command after a new Fullsend review on the same head', () => {
    const earlierCommand = command(1, 'alice', '/approve', '2026-12-07T10:00:01.500Z')
    const initial = manualScenario({ commands: [earlierCommand], reviews: [botReview('COMMENTED')] })
    expect(passes(initial)).toBe(true)
    initial.reviews.push(botReview('COMMENTED', HEAD, 2))
    expect(passes(initial)).toBe(false)
    const renewed = command(2, 'alice', '/approve', '2026-12-07T10:00:03Z')
    initial.comments.push(renewed)
    initial.timeline.push({ event: 'commented', id: renewed.id })
    expect(passes(initial)).toBe(true)
  })

  it('does not revive a pre-review approval by editing the old comment afterward', () => {
    const oldCommand = command(1, 'alice', '/approve', '2026-12-07T09:59:00Z')
    oldCommand.updated_at = '2026-12-07T10:05:00Z'
    expect(passes(manualScenario({ commands: [oldCommand] }))).toBe(false)
  })
})

describe('GitHub API boundary', () => {
  afterEach(() => vi.restoreAllMocks())

  function response(data) {
    return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }

  function api() {
    return new GitHubApi({ token: 'test-token', repository: 'red-hat-data-services/org-pulse-core', apiUrl: 'https://api.example.test' })
  }

  it('retrieves every GraphQL queue page and rejects incomplete snapshots', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
    const page = (nodes, hasNextPage, endCursor, totalCount) => response({
      data: { repository: { mergeQueue: { entries: { nodes, pageInfo: { hasNextPage, endCursor }, totalCount } } } }
    })
    fetch.mockResolvedValueOnce(page([{ position: 1 }], true, 'next', 2))
      .mockResolvedValueOnce(page([{ position: 2 }], false, null, 2))
    expect(await api().getQueueEntries('main')).toEqual([{ position: 1 }, { position: 2 }])
    expect(JSON.parse(fetch.mock.calls[1][1].body).variables.after).toBe('next')

    fetch.mockResolvedValueOnce(page([{ position: 1 }], true, 'next', 3))
      .mockResolvedValueOnce(page([{ position: 2 }], false, null, 3))
    await expect(api().getQueueEntries('main')).rejects.toThrow(/incomplete/i)
  })

  it('does not patch an unchanged sticky comment, avoiding self-triggered event loops', async () => {
    const body = '<!-- fullsend-merge-readiness -->\nCurrent state'
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response([
      { id: 1, user: { login: 'rhai-org-pulse[bot]', type: 'Bot' }, body }
    ]))
    await api().updateComment(17, body)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch.mock.calls[0][1].method).toBe('GET')
  })

  it('finds fork heads and closed duplicates by paginating all PRs', async () => {
    const unrelated = Array.from({ length: 99 }, (_, index) => ({ number: 1000 + index, head: { sha: OLD_HEAD } }))
    const fork = { number: 17, state: 'open', head: { sha: HEAD, repo: { full_name: 'alice/org-pulse-core' } } }
    const closedDuplicate = { number: 18, state: 'closed', head: { sha: HEAD } }
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response([...unrelated, fork]))
      .mockResolvedValueOnce(response([closedDuplicate]))
    expect(await api().getPullRequestsForCommit(HEAD)).toEqual([fork, closedDuplicate])
    expect(fetch.mock.calls[0][0]).toContain('/pulls?state=all&per_page=100&page=1')
    expect(fetch.mock.calls[1][0]).toContain('/pulls?state=all&per_page=100&page=2')
    expect(fetch.mock.calls.some(([url]) => url.includes('/commits/'))).toBe(false)
  })

  it('creates the repository label before adding it to the PR when it does not exist', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('{}', { status: 404 }))
      .mockResolvedValueOnce(response({ name: 'ready-for-merge' }))
      .mockResolvedValueOnce(response([{ name: 'ready-for-merge' }]))
    await api().addReadyLabel(17)
    expect(fetch.mock.calls.map(([url, options]) => [options.method, new URL(url).pathname])).toEqual([
      ['GET', '/repos/red-hat-data-services/org-pulse-core/labels/ready-for-merge'],
      ['POST', '/repos/red-hat-data-services/org-pulse-core/labels'],
      ['POST', '/repos/red-hat-data-services/org-pulse-core/issues/17/labels']
    ])
    expect(JSON.parse(fetch.mock.calls[1][1].body).name).toBe('ready-for-merge')
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({ labels: ['ready-for-merge'] })
  })

  it('rechecks a 422 creation race before adding the label', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('{}', { status: 404 }))
      .mockResolvedValueOnce(new Response('{}', { status: 422 }))
      .mockResolvedValueOnce(response({ name: 'ready-for-merge' }))
      .mockResolvedValueOnce(response([{ name: 'ready-for-merge' }]))
    await api().addReadyLabel(17)
    expect(fetch.mock.calls.map(([, options]) => options.method)).toEqual(['GET', 'POST', 'GET', 'POST'])
    expect(new URL(fetch.mock.calls[2][0]).pathname).toBe('/repos/red-hat-data-services/org-pulse-core/labels/ready-for-merge')
  })

  it('fails if creation is refused or a suspected 422 race cannot be verified', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('{}', { status: 404 }))
      .mockResolvedValueOnce(new Response('{}', { status: 403 }))
    await expect(api().addReadyLabel(17)).rejects.toThrow(/403/)
    expect(fetch).toHaveBeenCalledTimes(2)

    fetch.mockResolvedValueOnce(new Response('{}', { status: 404 }))
      .mockResolvedValueOnce(new Response('{}', { status: 422 }))
      .mockResolvedValueOnce(new Response('{}', { status: 404 }))
    await expect(api().addReadyLabel(17)).rejects.toThrow(/404/)
    expect(fetch).toHaveBeenCalledTimes(5)
  })

  it('propagates failure to add an existing label to the PR', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response({ name: 'ready-for-merge' }))
      .mockResolvedValueOnce(new Response('{}', { status: 403 }))
    await expect(api().addReadyLabel(17)).rejects.toThrow(/403/)
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})

function fakeApi(scenario) {
  let pullRequest = structuredClone(scenario.pullRequest)
  const calls = []
  return {
    repository: 'red-hat-data-services/org-pulse-core',
    defaultBranch: 'main',
    calls,
    mutatePullRequest: (change) => change(pullRequest),
    getPullRequest: async () => structuredClone(pullRequest),
    getPullRequestsForCommit: async () => [{ number: pullRequest.number, head: { sha: pullRequest.head.sha } }],
    getReviews: async () => structuredClone(scenario.reviews),
    getChangedFiles: async () => structuredClone(scenario.changedFiles),
    getCodeowners: async () => CODEOWNERS,
    getTimeline: async () => structuredClone(scenario.timeline),
    getComments: async () => structuredClone(scenario.comments),
    getTeamMembers: async (owner) => scenario.teamMembers.get(owner) ?? new Set(),
    collaboratorPermission: async (login) => scenario.permissions.get(login) ?? 'none',
    getMainSha: async () => BASE,
    setStatus: async (sha, status) => calls.push({ kind: 'status', sha, ...status }),
    addReadyLabel: async () => {
      calls.push({ kind: 'add-label' })
      if (!pullRequest.labels.some(({ name }) => name === 'ready-for-merge')) {
        pullRequest.labels.push({ name: 'ready-for-merge' })
      }
    },
    removeReadyLabel: async () => {
      calls.push({ kind: 'remove-label' })
      pullRequest.labels = pullRequest.labels.filter(({ name }) => name !== 'ready-for-merge')
    },
    updateComment: async (_number, body) => calls.push({ kind: 'comment', body })
  }
}

describe('real PR gate boundary with a fake GitHub API', () => {
  it('keeps the ready label through a draft round trip but rechecks a new head', async () => {
    const api = fakeApi(baseScenario())
    api.mutatePullRequest(pr => { pr.draft = true })
    const draft = await runPullRequestGate(api, 17)
    expect(draft.state).toBe('pending')
    expect(api.calls.some(({ kind }) => kind === 'remove-label')).toBe(false)

    api.calls.length = 0
    api.mutatePullRequest(pr => { pr.draft = false })
    const ready = await runPullRequestGate(api, 17)
    expect(ready.state).toBe('success')
    expect(api.calls.some(({ kind, state }) => kind === 'status' && state === 'success')).toBe(true)

    api.calls.length = 0
    api.mutatePullRequest(pr => {
      pr.draft = true
      pr.head.sha = 'd'.repeat(40)
    })
    expect((await runPullRequestGate(api, 17)).state).toBe('pending')
    api.calls.length = 0
    api.mutatePullRequest(pr => { pr.draft = false })
    expect((await runPullRequestGate(api, 17)).state).toBe('failure')
    expect(api.calls.some(({ kind, state }) => kind === 'status' && state === 'success')).toBe(false)
  })

  it('adds the ready label only after a valid override and checks it again before success', async () => {
    const scenario = manualScenario()
    scenario.pullRequest.labels = [{ name: 'requires-manual-review' }]
    const api = fakeApi(scenario)
    await runPullRequestGate(api, 17)
    const addIndex = api.calls.findIndex(({ kind }) => kind === 'add-label')
    const successIndex = api.calls.findIndex(({ kind, state }) => kind === 'status' && state === 'success')
    expect(addIndex).toBeGreaterThanOrEqual(0)
    expect(successIndex).toBeGreaterThan(addIndex)
    expect(api.calls[successIndex].sha).toBe(HEAD)
    await runPullRequestGate(api, 17)
    expect(api.calls.filter(({ kind }) => kind === 'add-label')).toHaveLength(1)
  })

  it('publishes no success when adding the label fails', async () => {
    const scenario = manualScenario()
    scenario.pullRequest.labels = [{ name: 'requires-manual-review' }]
    const api = fakeApi(scenario)
    api.addReadyLabel = async () => { throw new Error('permission denied') }
    await runPullRequestGate(api, 17).catch(() => {})
    expect(api.calls.some(({ kind, state }) => kind === 'status' && state === 'success')).toBe(false)
  })

  it('fails closed even if removing an invalid ready label fails', async () => {
    const api = fakeApi(baseScenario({ reviews: [botReview('APPROVED', OLD_HEAD)] }))
    api.removeReadyLabel = async () => { throw new Error('permission denied') }
    await runPullRequestGate(api, 17).catch(() => {})
    expect(api.calls.some(({ kind, state }) => kind === 'status' && state === 'success')).toBe(false)
    expect(api.calls.some(({ kind, state }) => kind === 'status' && state === 'failure')).toBe(true)
  })

  it('does not remove the label when a fresh recheck finds the PR now eligible', async () => {
    const api = fakeApi(baseScenario())
    let calls = 0
    api.getReviews = async () => ++calls === 1 ? [botReview('APPROVED', OLD_HEAD)] : [botReview()]
    const result = await runPullRequestGate(api, 17)
    expect(api.calls.some(({ kind }) => kind === 'remove-label')).toBe(false)
    expect(result.state).toBe('success')
    expect(api.calls.filter(({ kind }) => kind === 'status').at(-1).state).toBe('success')
    expect(api.calls.find(({ kind }) => kind === 'comment').body).toContain('— ready')
  })

  it('does not publish success if eligibility disappears during the recovery confirmation', async () => {
    const api = fakeApi(baseScenario())
    let calls = 0
    api.getReviews = async () => ++calls === 2 ? [botReview()] : [botReview('APPROVED', OLD_HEAD)]
    const result = await runPullRequestGate(api, 17)
    expect(result.state).toBe('failure')
    expect(api.calls.some(({ kind, state }) => kind === 'status' && state === 'success')).toBe(false)
    expect(api.calls.find(({ kind }) => kind === 'comment').body).toContain('— not ready')
  })

  it('cannot publish success for a head that moves between evaluation and publication', async () => {
    const api = fakeApi(baseScenario())
    const read = api.getPullRequest
    let calls = 0
    api.getPullRequest = async () => {
      const pr = await read()
      if (++calls > 1) pr.head.sha = 'd'.repeat(40)
      return pr
    }
    await runPullRequestGate(api, 17).catch(() => {})
    expect(api.calls.some(({ kind, state }) => kind === 'status' && state === 'success')).toBe(false)
  })

  it('fails closed if an API read needed for authorization fails', async () => {
    const api = fakeApi(baseScenario())
    api.getReviews = async () => { throw new Error('GitHub API failed') }
    await runPullRequestGate(api, 17).catch(() => {})
    expect(api.calls.some(({ kind, state }) => kind === 'status' && state === 'success')).toBe(false)
  })

  it('accepts a unique matching fork PR and rejects a second PR sharing its head', async () => {
    const scenario = baseScenario()
    scenario.pullRequest.head.repo = { full_name: 'alice/org-pulse-core' }
    const api = fakeApi(scenario)
    await runPullRequestGate(api, 17)
    expect(api.calls.some(({ kind, state }) => kind === 'status' && state === 'success')).toBe(true)

    api.calls.length = 0
    api.getPullRequestsForCommit = async () => [
      { number: 17, head: { sha: HEAD } },
      { number: 18, state: 'closed', head: { sha: HEAD } }
    ]
    await runPullRequestGate(api, 17)
    expect(api.calls.some(({ kind, state }) => kind === 'status' && state === 'success')).toBe(false)
    expect(api.calls.some(({ kind, state }) => kind === 'status' && state === 'failure')).toBe(true)
  })
})

describe('merge queue chains', () => {
  const first = {
    position: 1,
    pullRequest: { number: 101, headRefOid: '1'.repeat(40), baseRefName: 'main', state: 'OPEN', isDraft: false },
    baseCommit: { oid: BASE },
    headCommit: { oid: 'd'.repeat(40) }
  }
  const second = {
    position: 2,
    pullRequest: { number: 102, headRefOid: '2'.repeat(40), baseRefName: 'main', state: 'OPEN', isDraft: false },
    baseCommit: { oid: first.headCommit.oid },
    headCommit: { oid: 'e'.repeat(40) }
  }
  const ancestor = async (sha) => sha === BASE

  it('includes all earlier PRs represented by a continuous synthetic-commit chain', async () => {
    const chain = await resolveMergeGroup([second, first], {
      headSha: second.headCommit.oid,
      baseSha: second.baseCommit.oid
    }, ancestor)
    expect(chain.map((entry) => entry.pullRequest.number)).toEqual([101, 102])
  })

  it('fails closed when the target, a predecessor, or trusted base is missing', async () => {
    const target = { headSha: second.headCommit.oid, baseSha: second.baseCommit.oid }
    await expect(resolveMergeGroup([first], target, ancestor)).rejects.toThrow()
    await expect(resolveMergeGroup([second], target, ancestor)).rejects.toThrow()
    await expect(resolveMergeGroup([first, second], { ...target, baseSha: BASE }, ancestor)).rejects.toThrow()
    await expect(resolveMergeGroup([first, second], target, async () => false)).rejects.toThrow()
  })

  it('fails closed for ambiguous or cyclic queue membership', async () => {
    const target = { headSha: second.headCommit.oid, baseSha: second.baseCommit.oid }
    const duplicate = { ...first, pullRequest: { ...first.pullRequest, number: 103 } }
    await expect(resolveMergeGroup([first, duplicate, second], target, ancestor)).rejects.toThrow()
    const cycle = { ...first, baseCommit: { oid: second.headCommit.oid } }
    await expect(resolveMergeGroup([cycle, second], target, ancestor)).rejects.toThrow()
  })

  function queueApi() {
    const api = fakeApi(baseScenario())
    const entries = [first, second]
    const prs = new Map(entries.map((entry) => [entry.pullRequest.number, {
      ...baseScenario().pullRequest,
      number: entry.pullRequest.number,
      head: { sha: entry.pullRequest.headRefOid }
    }]))
    api.getMainSha = async () => BASE
    api.getQueueEntries = async () => structuredClone(entries)
    api.isAncestor = async (ancestor, descendant) => ancestor === BASE && descendant === BASE
    api.getPullRequest = async (number) => structuredClone(prs.get(number))
    api.getReviews = async (number) => [botReview('APPROVED', prs.get(number).head.sha)]
    api.getPullRequestsForCommit = async (sha) => [...prs.values()]
      .filter((pr) => pr.head.sha === sha)
      .map((pr) => ({ number: pr.number, head: { sha } }))
    return { api, entries, prs }
  }

  const target = {
    headSha: second.headCommit.oid,
    baseSha: second.baseCommit.oid,
    headRef: `gh-readonly-queue/main/pr-102-${second.baseCommit.oid}`
  }

  it('evaluates each PR in a group, not just the PR named in the queue ref', async () => {
    const { api, prs } = queueApi()
    api.getReviews = async (number) => [botReview(number === 101 ? 'CHANGES_REQUESTED' : 'APPROVED', prs.get(number).head.sha)]
    const result = await runMergeGroupGate(api, target)
    expect(result.state).toBe('failure')
    expect(result.evaluated.map((item) => item.number)).toEqual([101, 102])
    expect(api.calls.some(({ kind, state, sha }) => kind === 'status' && state === 'success' && sha === target.headSha)).toBe(false)
  })

  it('publishes success only after every PR is ready and the queue is stable', async () => {
    const { api } = queueApi()
    const result = await runMergeGroupGate(api, target)
    expect(result.state).toBe('success')
    expect(api.calls.some(({ kind, state, sha }) => kind === 'status' && state === 'success' && sha === target.headSha)).toBe(true)
  })

  it('fails closed if the queue changes during evaluation', async () => {
    const { api, entries } = queueApi()
    let reads = 0
    api.getQueueEntries = async () => {
      const snapshot = structuredClone(entries)
      if (++reads > 1) snapshot[0].position = 5
      return snapshot
    }
    await expect(runMergeGroupGate(api, target)).rejects.toThrow()
    expect(api.calls.some(({ kind, state }) => kind === 'status' && state === 'success')).toBe(false)
  })

  it('rejects queue changes during the final PR evaluation pass', async () => {
    const { api, entries } = queueApi()
    let reads = 0
    api.getQueueEntries = async () => {
      const snapshot = structuredClone(entries)
      if (++reads >= 3) snapshot[0].position = 5
      return snapshot
    }
    await expect(runMergeGroupGate(api, target)).rejects.toThrow()
    expect(api.calls.some(({ kind, state }) => kind === 'status' && state === 'success')).toBe(false)
  })

  it('rejects trusted-base changes during the final PR evaluation pass', async () => {
    const { api } = queueApi()
    let reads = 0
    api.getMainSha = async () => ++reads >= 3 ? 'f'.repeat(40) : BASE
    await expect(runMergeGroupGate(api, target)).rejects.toThrow()
    expect(api.calls.some(({ kind, state }) => kind === 'status' && state === 'success')).toBe(false)
  })

  it('fails closed if a queued PR head no longer matches GitHub', async () => {
    const { api, prs } = queueApi()
    prs.get(101).head.sha = 'f'.repeat(40)
    await expect(runMergeGroupGate(api, target)).rejects.toThrow()
    expect(api.calls.some(({ kind, state }) => kind === 'status' && state === 'success')).toBe(false)
  })
})
