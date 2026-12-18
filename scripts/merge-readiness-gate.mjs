#!/usr/bin/env node
/** Fullsend merge-readiness policy. Run only from a trusted checkout. */
import { pathToFileURL } from 'node:url';

export const STATUS_CONTEXT = 'Fullsend Merge Readiness';
export const MAINTAINER_TEAM = '@red-hat-data-services/org-pulse-maintainers';
export const FULLSEND_BOT = 'fullsend-ai-review[bot]';
export const FULLSEND_BOT_ID = 278716355;
const READY = 'ready-for-merge';
const MANUAL = 'requires-manual-review';
const COMMENT_MARKER = '<!-- fullsend-merge-readiness -->';
const WRITE_PERMISSIONS = new Set(['admin', 'maintain', 'write']);
const APPROVAL_COMMAND = /^\s*\/(?:lgtm|approve)\s*$/i;
const SHA = /^[0-9a-f]{40}$/;
const MAX_PAGES = 100;

function normalizeLogin(login) {
  return String(login || '').replace(/^@/, '').toLowerCase();
}

function normalizePath(value) {
  return String(value || '').replace(/^\/+/, '');
}

function isHuman(user) {
  return user?.type === 'User' && Boolean(user.login) && !user.login.endsWith('[bot]');
}

function isTeamOwner(owner) {
  return owner.startsWith('@') && owner.slice(1).includes('/');
}

function globSource(pattern) {
  let result = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          result += '(?:.*/)?';
          i += 2;
        } else {
          result += '.*';
          i += 1;
        }
      } else {
        result += '[^/]*';
      }
    } else if (char === '?') {
      result += '[^/]';
    } else {
      result += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
    }
  }
  return result;
}

/** Parse the supported CODEOWNERS syntax, failing closed on unsupported rules. */
export function parseCodeowners(contents) {
  if (typeof contents !== 'string') throw new Error('CODEOWNERS is unavailable');
  const entries = [];
  for (const raw of contents.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const tokens = line.split(/\s+/);
    const commentIndex = tokens.findIndex(token => token.startsWith('#'));
    const [pattern, ...owners] = commentIndex < 0 ? tokens : tokens.slice(0, commentIndex);
    if (!pattern || pattern.startsWith('!') || pattern.includes('[') || pattern.includes(']') || pattern.includes('\\')) {
      throw new Error(`Unsupported CODEOWNERS pattern: ${pattern}`);
    }
    for (const owner of owners) {
      if (!/^@[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\/[a-z\d][a-z\d-]*)?$/i.test(owner)) {
        throw new Error(`Unsupported CODEOWNERS owner: ${owner}`);
      }
    }
    entries.push({ pattern, owners: owners.map(owner => owner.toLowerCase()) });
  }
  if (!entries.length) throw new Error('CODEOWNERS contains no rules');
  return entries;
}

export function patternMatches(pattern, filePath) {
  const path = normalizePath(filePath);
  const anchored = pattern.startsWith('/');
  const body = anchored ? pattern.slice(1) : pattern;
  if (!body || !path) return false;
  if (pattern === '*') return true;
  const directory = body.endsWith('/');
  const directoryBody = directory ? body.slice(0, -1) : body;
  const source = globSource(directoryBody);
  // As in gitignore, a slash within a pattern anchors it to the repository
  // root. A trailing slash alone does not anchor a directory name.
  const rootRelative = anchored || directoryBody.includes('/');
  if (directory) {
    return new RegExp(`${rootRelative ? '^' : '(?:^|/)'}${source}(?:/.*)?$`).test(path);
  }
  if (rootRelative) return new RegExp(`^${source}$`).test(path);
  if (!body.includes('/')) return path.split('/').some(part => new RegExp(`^${source}$`).test(part));
  return false;
}

/** The last matching CODEOWNERS rule is authoritative, including empty owners. */
export function ownersForPath(entries, filePath) {
  let found = null;
  for (const entry of entries) if (patternMatches(entry.pattern, filePath)) found = entry.owners;
  return found === null ? null : [...found];
}

function afterCurrentHead(timeline, headSha) {
  let headIndex = -1;
  let found = false;
  for (const [index, item] of timeline.entries()) {
    if (item.event === 'committed' && item.sha === headSha) {
      found = true;
      headIndex = index;
    } else if (item.event === 'head_ref_force_pushed') {
      headIndex = index;
    }
  }
  return found ? timeline.slice(headIndex + 1) : [];
}

/** Commands must be live comments appearing after the latest current-head timeline event. */
export function currentHeadApprovalComments(timeline, comments, headSha) {
  const live = new Map(comments.map(comment => [comment.id, comment]));
  return afterCurrentHead(timeline, headSha)
    .filter(item => item.event === 'commented')
    .map(item => live.get(item.id))
    .filter(item => item && isHuman(item.user) && APPROVAL_COMMAND.test(item.body || ''));
}

function time(value) {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

/** A later change request or dismissal supersedes an earlier approval. */
export function currentApprovers(reviews, { headSha, comments = [], authorLogin = '', afterTime = '', timeline = [], validReviewIds }) {
  const events = [];
  const cutoff = time(afterTime);
  const byReviewId = new Map(reviews.map(review => [review.id, review]));
  for (const review of reviews) {
    if (!isHuman(review.user) || !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) continue;
    if (review.state === 'APPROVED' && (review.commit_id !== headSha || (validReviewIds && !validReviewIds.has(review.id)))) continue;
    if (normalizeLogin(review.user.login) === normalizeLogin(authorLogin)) continue;
    const at = time(review.submitted_at);
    if (at > cutoff) events.push({ login: normalizeLogin(review.user.login), at, approved: review.state === 'APPROVED' });
  }
  for (const comment of comments) {
    if (!isHuman(comment.user) || !APPROVAL_COMMAND.test(comment.body || '')) continue;
    // Editing an old comment after a fresh review must not revive an old approval.
    const at = time(comment.created_at);
    if (at > cutoff) events.push({ login: normalizeLogin(comment.user.login), at, approved: true });
  }
  for (const item of timeline) {
    if (item.event !== 'review_dismissed') continue;
    const id = item.dismissed_review?.review_id || item.dismissed_review?.id || item.review_id;
    const review = byReviewId.get(id);
    const at = time(item.created_at);
    if (review && isHuman(review.user) && at > cutoff) {
      events.push({ login: normalizeLogin(review.user.login), at, approved: false });
    }
  }
  // At equal timestamp the rejecting event wins, because ordering is unknown.
  events.sort((a, b) => a.at - b.at || Number(b.approved) - Number(a.approved));
  const latest = new Map();
  for (const event of events) latest.set(event.login, event.approved);
  return [...latest].filter(([, approved]) => approved).map(([login]) => login);
}

function mapGet(map, key) {
  return map instanceof Map ? map.get(key) : map?.[key];
}

function memberOf(teamMembers, team, login) {
  const members = mapGet(teamMembers, team.toLowerCase());
  return Boolean(members && new Set([...members].map(normalizeLogin)).has(normalizeLogin(login)));
}

function matchesOwner(owner, login, teamMembers) {
  return isTeamOwner(owner) ? memberOf(teamMembers, owner, login) : normalizeLogin(owner) === normalizeLogin(login);
}

/** Use both old and new filenames for renames; refuse incomplete API results. */
export function changedPathNames(files) {
  const result = new Set();
  for (const file of files) {
    if (!file?.filename || typeof file.filename !== 'string') throw new Error('Changed file has no filename');
    result.add(normalizePath(file.filename));
    if (file.previous_filename) result.add(normalizePath(file.previous_filename));
  }
  return [...result];
}

function trustedFullsendReviews(reviews) {
  const valid = reviews.filter(review => review.user?.login === FULLSEND_BOT &&
    review.user?.type === 'Bot' && Number(review.user?.id) === FULLSEND_BOT_ID && time(review.submitted_at));
  valid.sort((a, b) => time(a.submitted_at) - time(b.submitted_at) || Number(a.id || 0) - Number(b.id || 0));
  return valid;
}

function latestFullsendReview(reviews) {
  return trustedFullsendReviews(reviews).at(-1);
}

// A later comment does not resolve a change request. GitHub marks a
// dismissed review DISMISSED; only a later approval supersedes an active one.
function hasOutstandingFullsendChangeRequest(reviews) {
  let blocked = false;
  for (const review of trustedFullsendReviews(reviews)) {
    if (review.state === 'CHANGES_REQUESTED') blocked = true;
    if (review.state === 'APPROVED') blocked = false;
  }
  return blocked;
}

function latestFullsendComment(comments) {
  const valid = comments.filter(comment => comment.user?.login === FULLSEND_BOT &&
    comment.user?.type === 'Bot' && Number(comment.user?.id) === FULLSEND_BOT_ID &&
    comment.body?.startsWith('<!-- fullsend:review-agent -->') &&
    time(comment.created_at) && time(comment.updated_at));
  // Fullsend creates one summary per run, then may edit it after posting the
  // native approval to add host-generated diff/head markers.
  valid.sort((a, b) => time(a.created_at) - time(b.created_at) || Number(a.id || 0) - Number(b.id || 0));
  return valid.at(-1);
}

function fullsendProjectionAction(comment) {
  const body = comment?.body || '';
  const match = body.match(/^<!-- fullsend:review-agent -->\r?\n(?:<!-- fullsend:review-diff-hash:[0-9a-f]{64} -->\r?\n<!-- fullsend:review-head:[0-9a-fA-F]{40,64} -->\r?\n)?<!-- fullsend:review-findings-v2:([A-Za-z0-9+/]+={0,2}) -->/);
  if (!match || (body.match(/<!-- fullsend:review-findings-v2:/g) || []).length !== 1) return null;
  try {
    const bytes = Buffer.from(match[1], 'base64');
    if (bytes.toString('base64') !== match[1]) return null;
    const projection = JSON.parse(bytes.toString('utf8'));
    return projection.version === 2 && ['approve', 'comment', 'reject', 'request-changes'].includes(projection.action) ? projection.action : null;
  } catch {
    return null;
  }
}

function isApprovedSummary(comment, review) {
  if (review?.state !== 'APPROVED' || fullsendProjectionAction(comment) !== 'approve') return false;
  const match = (comment?.body || '').match(/^<!-- fullsend:review-agent -->\r?\n<!-- fullsend:review-diff-hash:[0-9a-f]{64} -->\r?\n<!-- fullsend:review-head:([0-9a-fA-F]{40}) -->\r?\n/);
  return Boolean(match && match[1].toLowerCase() === review.commit_id);
}

/** Evaluate only current API data. Does not perform I/O or mutate labels. */
export function evaluateReadiness({ pullRequest, reviews = [], comments = [], timeline = [], changedFiles = [], entries = [], teamMembers = new Map(), permissions = new Map(), sharedHeads = [] }) {
  const headSha = pullRequest?.head?.sha || '';
  const result = (state, reason, extra = {}) => ({ state, reason, headSha, needsReadyLabel: false, missingPaths: [], ...extra });
  if (!SHA.test(headSha)) return result('failure', 'Current pull request head is unavailable');
  if (pullRequest.state !== 'open') return result('failure', 'Pull request is not open');
  if (pullRequest.draft) return result('pending', 'Pull request is a draft');
  if (sharedHeads.length) return result('failure', 'Head is shared with another pull request');

  const botReview = latestFullsendReview(reviews);
  const botComment = latestFullsendComment(comments);
  const labels = new Set((pullRequest.labels || []).map(label => typeof label === 'string' ? label : label.name));
  const commentAfterReview = botComment && (!botReview ||
    ((time(botComment.created_at) >= time(botReview.submitted_at) || time(botComment.updated_at) >= time(botReview.submitted_at)) &&
      !isApprovedSummary(botComment, botReview)));
  if (hasOutstandingFullsendChangeRequest(reviews) || botReview?.state === 'DISMISSED') {
    return result('failure', 'Fullsend review is blocked or dismissed');
  }
  if (botReview?.state === 'APPROVED' && botReview.commit_id === headSha && !labels.has(MANUAL) && !commentAfterReview) {
    return labels.has(READY) ? result('success', 'Current-head Fullsend review approved') : result('failure', 'Fullsend approval needs ready-for-merge label');
  }
  if (!labels.has(MANUAL)) return result('failure', 'Current-head Fullsend approval or manual-review label required');
  const currentManualReview = botReview?.state === 'COMMENTED' && botReview.commit_id === headSha;
  if (!botComment) return result('failure', 'Fullsend manual-review comment required');
  // The host-written projection proves the comment is a Fullsend review
  // result, but neither it nor the manual label attests to the reviewed SHA.
  // A reject projection may represent a held prior rejection; fail closed.
  if (!['approve', 'comment'].includes(fullsendProjectionAction(botComment))) {
    return result('failure', 'Fullsend review comment is missing a usable non-reject projection');
  }
  // A published approval is not a manual verdict. Require a later summary
  // before treating the manual label as an unpublished new review.
  if (botReview?.state === 'APPROVED' && !commentAfterReview) return result('failure', 'Fullsend manual-review label conflicts with its latest published approval');
  const cutoff = Math.max(time(botReview?.submitted_at), time(botComment?.updated_at));

  const liveComments = currentHeadApprovalComments(timeline, comments, headSha);
  const validReviewIds = new Set(afterCurrentHead(timeline, headSha).filter(item => item.event === 'reviewed').map(item => item.id));
  const approvers = currentApprovers(reviews, { headSha, comments: liveComments, authorLogin: pullRequest.user?.login, afterTime: new Date(cutoff).toISOString(), timeline, validReviewIds })
    .filter(login => WRITE_PERMISSIONS.has(mapGet(permissions, login)));
  const paths = changedPathNames(changedFiles);
  if (!paths.length) return result('failure', 'Cannot establish changed paths');
  const maintainer = approvers.find(login => ['admin', 'maintain'].includes(mapGet(permissions, login)) || memberOf(teamMembers, MAINTAINER_TEAM, login));
  const missingPaths = maintainer ? [] : paths.filter(path => {
    const owners = ownersForPath(entries, path);
    return !owners?.length || !approvers.some(login => owners.some(owner => matchesOwner(owner, login, teamMembers)));
  });
  if (missingPaths.length) return result('failure', 'Current-head owner approval required', { missingPaths });
  if (!labels.has(READY)) return result('pending', 'Adding ready-for-merge after owner approval', { needsReadyLabel: true });
  return result('success', currentManualReview && !commentAfterReview ? 'Current-head manual review approved by owners' : 'Owner override approved; Fullsend head is unverified');
}

/** Resolve every active queue predecessor; never infer membership from ref names. */
export async function resolveMergeGroup(entries, { headSha, baseSha }, isMainAncestor) {
  if (!SHA.test(headSha || '') || !SHA.test(baseSha || '')) throw new Error('Invalid merge-group SHA');
  const targets = entries.filter(entry => entry.headCommit?.oid === headSha && entry.baseCommit?.oid === baseSha);
  if (targets.length !== 1) throw new Error('Merge-group queue entry is missing or ambiguous');
  const chain = [];
  const seen = new Set();
  let entry = targets[0];
  while (entry) {
    const head = entry.headCommit?.oid;
    const base = entry.baseCommit?.oid;
    if (!SHA.test(head || '') || !SHA.test(base || '') || !Number.isInteger(entry.position) || !entry.pullRequest?.number || seen.has(head)) {
      throw new Error('Invalid or cyclic merge-group queue chain');
    }
    seen.add(head);
    chain.push(entry);
    const predecessors = entries.filter(candidate => candidate.headCommit?.oid === base);
    if (predecessors.length > 1) throw new Error('Ambiguous merge-group predecessor');
    if (predecessors.length === 1) {
      if (predecessors[0].position >= entry.position) throw new Error('Invalid merge-group queue order');
      entry = predecessors[0];
    } else {
      if (!await isMainAncestor(base)) throw new Error('Merge-group predecessor is missing');
      break;
    }
  }
  return chain.reverse();
}

export class GitHubApi {
  constructor({ token, repository, apiUrl = 'https://api.github.com', defaultBranch = 'main', botLogin = 'rhai-org-pulse[bot]' }) {
    if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repository || '') || !defaultBranch) throw new Error('Invalid GitHub API configuration');
    this.token = token;
    this.repository = repository;
    this.apiUrl = apiUrl.replace(/\/$/, '');
    this.defaultBranch = defaultBranch;
    this.botLogin = botLogin;
  }

  async request(path, { method = 'GET', body } = {}) {
    const response = await fetch(`${this.apiUrl}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28'
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (!response.ok) {
      const error = new Error(`GitHub ${method} ${path} failed (${response.status})`);
      error.status = response.status;
      throw error;
    }
    if (response.status === 204) return null;
    return response.json();
  }

  async paginated(path) {
    const all = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const items = await this.request(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      if (!Array.isArray(items)) throw new Error('Unexpected paginated GitHub response');
      all.push(...items);
      if (items.length < 100) return all;
    }
    throw new Error('GitHub pagination exceeded safety limit');
  }

  async getPullRequest(number) { return this.request(`/repos/${this.repository}/pulls/${number}`); }
  async getPullRequestsForCommit(sha) {
    // The commit association endpoint can return [] for a live fork PR, and
    // may omit closed PRs. Statuses belong to the SHA, so inspect all PR heads.
    const requests = await this.paginated(`/repos/${this.repository}/pulls?state=all`);
    return requests.filter(item => item.head?.sha === sha);
  }
  async getReviews(number) { return this.paginated(`/repos/${this.repository}/pulls/${number}/reviews`); }
  async getChangedFiles(number) { return this.paginated(`/repos/${this.repository}/pulls/${number}/files`); }
  async getTimeline(number) { return this.paginated(`/repos/${this.repository}/issues/${number}/timeline`); }
  async getComments(number) { return this.paginated(`/repos/${this.repository}/issues/${number}/comments`); }

  async getCodeowners(ref) {
    const item = await this.request(`/repos/${this.repository}/contents/.github/CODEOWNERS?ref=${encodeURIComponent(ref)}`);
    if (item.encoding !== 'base64' || !item.content || item.truncated) throw new Error('CODEOWNERS is missing or incomplete');
    return Buffer.from(item.content, 'base64').toString('utf8');
  }

  async getMainSha() {
    const branch = await this.request(`/repos/${this.repository}/branches/${encodeURIComponent(this.defaultBranch)}`);
    const sha = branch?.commit?.sha;
    if (!SHA.test(sha || '')) throw new Error('Default-branch SHA is unavailable');
    return sha;
  }

  async getTeamMembers(owner) {
    const [org, slug] = owner.replace(/^@/, '').split('/');
    if (!org || !slug) throw new Error('Invalid team owner');
    const members = await this.paginated(`/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(slug)}/members`);
    return new Set(members.filter(isHuman).map(user => normalizeLogin(user.login)));
  }

  async collaboratorPermission(login) {
    try {
      const permission = await this.request(`/repos/${this.repository}/collaborators/${encodeURIComponent(login)}/permission`);
      const capabilities = permission.user?.permissions;
      if (permission.role_name === 'admin' || capabilities?.admin === true) return 'admin';
      if (permission.role_name === 'maintain' || capabilities?.maintain === true) return 'maintain';
      if (permission.role_name === 'write' || capabilities?.push === true) return 'write';
      return permission.permission || 'none';
    } catch (error) {
      if (error.status === 404) return 'none';
      throw error;
    }
  }

  async setStatus(sha, { state, description, targetUrl }) {
    if (!SHA.test(sha || '')) throw new Error('Cannot publish a status without a valid SHA');
    return this.request(`/repos/${this.repository}/statuses/${sha}`, {
      method: 'POST',
      body: { state, context: STATUS_CONTEXT, description: description.slice(0, 140), ...(targetUrl ? { target_url: targetUrl } : {}) }
    });
  }

  async addReadyLabel(number) {
    const path = `/repos/${this.repository}/labels/${encodeURIComponent(READY)}`;
    try {
      await this.request(path);
    } catch (error) {
      if (error.status !== 404) throw error;
      try {
        await this.request(`/repos/${this.repository}/labels`, { method: 'POST', body: { name: READY, color: '0e8a16', description: 'Fullsend review or authorized manual review is ready' } });
      } catch (createError) {
        if (createError.status !== 422) throw createError;
        await this.request(path); // Another run may have created it.
      }
    }
    await this.request(`/repos/${this.repository}/issues/${number}/labels`, { method: 'POST', body: { labels: [READY] } });
  }

  async removeReadyLabel(number) {
    try {
      await this.request(`/repos/${this.repository}/issues/${number}/labels/${encodeURIComponent(READY)}`, { method: 'DELETE' });
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }

  async updateComment(number, body) {
    const comments = await this.getComments(number);
    const existing = comments.find(item => item.user?.type === 'Bot' && item.user.login === this.botLogin && item.body?.includes(COMMENT_MARKER));
    if (existing?.body === body) return;
    if (existing) {
      await this.request(`/repos/${this.repository}/issues/comments/${existing.id}`, { method: 'PATCH', body: { body } });
    } else {
      await this.request(`/repos/${this.repository}/issues/${number}/comments`, { method: 'POST', body: { body } });
    }
  }

  async isAncestor(ancestor, descendant) {
    if (!SHA.test(ancestor || '') || !SHA.test(descendant || '')) throw new Error('Invalid ancestry SHA');
    if (ancestor === descendant) return true;
    const result = await this.request(`/repos/${this.repository}/compare/${ancestor}...${descendant}`);
    return result?.merge_base_commit?.sha === ancestor && ['ahead', 'identical'].includes(result.status);
  }

  async getQueueEntries(branch = this.defaultBranch) {
    const [owner, name] = this.repository.split('/');
    const query = `query($owner:String!, $name:String!, $branch:String!, $after:String) {
      repository(owner:$owner, name:$name) {
        mergeQueue(branch:$branch) {
          entries(first:100, after:$after) {
            totalCount pageInfo { hasNextPage endCursor }
            nodes { position state pullRequest { number headRefOid baseRefName state isDraft } baseCommit { oid } headCommit { oid } }
          }
        }
      }
    }`;
    const all = [];
    let after = null;
    let total = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const response = await this.request('/graphql', { method: 'POST', body: { query, variables: { owner, name, branch, after } } });
      if (response.errors?.length) throw new Error('GitHub merge-queue query failed');
      const connection = response.data?.repository?.mergeQueue?.entries;
      if (!connection || !Array.isArray(connection.nodes) || !connection.pageInfo || !Number.isInteger(connection.totalCount)) throw new Error('Merge-queue snapshot is unavailable');
      if (total !== null && total !== connection.totalCount) throw new Error('Merge queue changed while paginating');
      total = connection.totalCount;
      all.push(...connection.nodes);
      if (!connection.pageInfo.hasNextPage) {
        if (all.length !== total) throw new Error('Merge-queue snapshot is incomplete');
        return all;
      }
      if (!connection.pageInfo.endCursor || connection.pageInfo.endCursor === after) throw new Error('Merge-queue pagination did not advance');
      after = connection.pageInfo.endCursor;
    }
    throw new Error('Merge-queue pagination exceeded safety limit');
  }
}

function runUrl(api) {
  const runId = process.env.GITHUB_RUN_ID;
  return runId ? `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${api.repository}/actions/runs/${runId}` : undefined;
}

function allRelevantTeams(entries, paths) {
  const teams = new Set([MAINTAINER_TEAM]);
  for (const path of paths) {
    for (const owner of ownersForPath(entries, path) || []) if (isTeamOwner(owner)) teams.add(owner);
  }
  return [...teams];
}

/** Load a complete, independently validated snapshot; no PR content is executed. */
export async function evaluatePullRequest(api, prNumber, { expectedHeadSha, codeownersRef } = {}) {
  if (!/^\d+$/.test(String(prNumber)) || Number(prNumber) < 1) throw new Error('Invalid pull request number');
  const pullRequest = await api.getPullRequest(prNumber);
  const headSha = pullRequest?.head?.sha;
  if (!SHA.test(headSha || '')) throw new Error('Pull request head SHA is unavailable');
  if (expectedHeadSha && expectedHeadSha !== headSha) throw new Error('Pull request head changed during evaluation');
  if (pullRequest.base?.ref !== (api.defaultBranch || 'main') || pullRequest.base?.repo?.full_name !== api.repository) {
    throw new Error('Pull request does not target the trusted repository and branch');
  }
  const [associated, reviews, liveComments] = await Promise.all([api.getPullRequestsForCommit(headSha), api.getReviews(prNumber), api.getComments(prNumber)]);
  if (!associated.some(item => Number(item.number) === Number(prNumber) && item.head?.sha === headSha)) {
    throw new Error('Cannot verify pull request association with head');
  }
  const sharedHeads = associated.filter(item => Number(item.number) !== Number(prNumber) && item.head?.sha === headSha).map(item => item.number);
  const latest = latestFullsendReview(reviews);
  const labels = new Set((pullRequest.labels || []).map(label => typeof label === 'string' ? label : label.name));
  const manual = labels.has(MANUAL) && latest?.state !== 'DISMISSED' && !hasOutstandingFullsendChangeRequest(reviews);
  const comments = liveComments;
  let timeline = [];
  let changedFiles = [];
  let entries = [];
  const teamMembers = new Map();
  const permissions = new Map();
  if (manual && !sharedHeads.length && !pullRequest.draft && pullRequest.state === 'open') {
    const ref = codeownersRef || await api.getMainSha();
    const [rawOwners, files, events] = await Promise.all([
      api.getCodeowners(ref), api.getChangedFiles(prNumber), api.getTimeline(prNumber)
    ]);
    if (!Number.isInteger(pullRequest.changed_files) || pullRequest.changed_files > 3000 || files.length !== pullRequest.changed_files) {
      throw new Error('Changed-files list is incomplete');
    }
    entries = parseCodeowners(rawOwners);
    changedFiles = files;
    timeline = events;
    const paths = changedPathNames(files);
    for (const team of allRelevantTeams(entries, paths)) teamMembers.set(team, await api.getTeamMembers(team));
    const commands = currentHeadApprovalComments(events, liveComments, headSha);
    const cutoff = Math.max(time(latest?.submitted_at), time(latestFullsendComment(liveComments)?.updated_at));
    const validReviewIds = new Set(afterCurrentHead(events, headSha).filter(item => item.event === 'reviewed').map(item => item.id));
    const candidates = currentApprovers(reviews, { headSha, comments: commands, authorLogin: pullRequest.user?.login, afterTime: new Date(cutoff).toISOString(), timeline: events, validReviewIds });
    for (const login of candidates) permissions.set(login, await api.collaboratorPermission(login));
  }
  const result = evaluateReadiness({ pullRequest, reviews, comments, timeline, changedFiles, entries, teamMembers, permissions, sharedHeads });
  return { pullRequest, reviews, result };
}

function hasReady(pullRequest) {
  return (pullRequest.labels || []).some(label => (typeof label === 'string' ? label : label.name) === READY);
}

function safeInline(value) {
  return String(value).replace(/[\r\n`\\]/g, ' ').replace(/@/g, '＠').slice(0, 300);
}

export function renderComment(result) {
  const lines = [COMMENT_MARKER, `## Fullsend Merge Readiness — ${result.state === 'success' ? 'ready' : 'not ready'}`, '',
    `Current head: \`${safeInline(result.headSha.slice(0, 12))}\``, '', `- ${safeInline(result.reason)}.`];
  if (result.missingPaths?.length) {
    lines.push(`- Owner approval is missing for: ${result.missingPaths.slice(0, 20).map(path => `\`${safeInline(path)}\``).join(', ')}${result.missingPaths.length > 20 ? ', …' : ''}.`);
  }
  if (result.state !== 'success') {
    lines.push('', 'For a Fullsend manual-review result, a maintainer or owner with write access can submit an approving review or post a standalone `/lgtm` or `/approve`. An eligible author can use a command on their own PR.',
      'Approve after the latest Fullsend review summary and each new commit. If Fullsend did not publish a current-head review, an eligible approval accepts responsibility without proof that Fullsend reviewed this commit.');
  }
  return `${lines.join('\n')}\n`;
}

async function status(api, sha, state, description) {
  await api.setStatus(sha, { state, description, targetUrl: runUrl(api) });
}

/** Publish a fail-closed PR status, re-reading data before any success or label mutation. */
export async function runPullRequestGate(api, prNumber, { expectedHeadSha } = {}) {
  const initial = await api.getPullRequest(prNumber);
  const headSha = initial?.head?.sha;
  if (!SHA.test(headSha || '')) throw new Error('Pull request head is unavailable');
  if (expectedHeadSha && expectedHeadSha !== headSha) return { stale: true };
  process.env.MERGE_READINESS_STATUS_SHA = headSha;
  await status(api, headSha, 'pending', 'Evaluating current-head review');
  let snapshot = await evaluatePullRequest(api, prNumber, { expectedHeadSha: headSha });
  if (snapshot.result.needsReadyLabel) {
    snapshot = await evaluatePullRequest(api, prNumber, { expectedHeadSha: headSha });
    if (snapshot.result.needsReadyLabel) {
      await api.addReadyLabel(prNumber);
      snapshot = await evaluatePullRequest(api, prNumber, { expectedHeadSha: headSha });
    }
  }
  if (snapshot.result.state === 'success') {
    // Re-read all approval, membership, label and current-head data before success.
    snapshot = await evaluatePullRequest(api, prNumber, { expectedHeadSha: headSha });
  }
  await status(api, headSha, snapshot.result.state, snapshot.result.reason);
  if (snapshot.result.state !== 'success' && hasReady(snapshot.pullRequest) && !snapshot.pullRequest.draft) {
    // Fail first. Only then remove a stale label after another authoritative read.
    let fresh;
    try {
      fresh = await evaluatePullRequest(api, prNumber, { expectedHeadSha: headSha });
    } catch (error) {
      console.warn(`Could not recheck readiness: ${error.message}`);
    }
    if (fresh?.result.state === 'success') {
      // A new review may have completed between reads. Confirm it once more
      // before replacing the already-published failure with success.
      snapshot = await evaluatePullRequest(api, prNumber, { expectedHeadSha: headSha });
      await status(api, headSha, snapshot.result.state, snapshot.result.reason);
      if (snapshot.result.state !== 'success') {
        try {
          fresh = await evaluatePullRequest(api, prNumber, { expectedHeadSha: headSha });
        } catch (error) {
          fresh = null;
          console.warn(`Could not recheck readiness: ${error.message}`);
        }
      }
    }
    if (fresh && fresh.result.state !== 'success' && !fresh.result.needsReadyLabel && hasReady(fresh.pullRequest) && !fresh.pullRequest.draft) {
      try {
        await api.removeReadyLabel(prNumber);
      } catch (error) {
        console.warn(`Could not safely clear stale readiness label: ${error.message}`);
      }
    }
  }
  try {
    await api.updateComment(prNumber, renderComment(snapshot.result));
  } catch (error) {
    console.warn(`Could not publish readiness guidance: ${error.message}`);
  }
  return snapshot.result;
}

function queueFingerprint(entries) {
  return JSON.stringify(entries.map(entry => ({
    position: entry.position, state: entry.state, number: entry.pullRequest?.number,
    prHead: entry.pullRequest?.headRefOid, prState: entry.pullRequest?.state,
    draft: entry.pullRequest?.isDraft, baseRef: entry.pullRequest?.baseRefName,
    base: entry.baseCommit?.oid, head: entry.headCommit?.oid
  })).sort((a, b) => a.position - b.position));
}

/** Re-evaluate every identifiable PR in a merge group, or fail closed. */
export async function runMergeGroupGate(api, { headSha, baseSha, headRef }) {
  if (!SHA.test(headSha || '') || !SHA.test(baseSha || '')) throw new Error('Merge-group SHAs are unavailable');
  process.env.MERGE_READINESS_STATUS_SHA = headSha;
  await status(api, headSha, 'pending', 'Evaluating merge group');
  const mainSha = await api.getMainSha();
  const entries = await api.getQueueEntries(api.defaultBranch || 'main');
  const chain = await resolveMergeGroup(entries, { headSha, baseSha }, base => api.isAncestor(base, mainSha));
  const refMatch = String(headRef || '').match(/(?:^|\/)pr-(\d+)-([0-9a-f]{40})$/);
  if (!refMatch || Number(refMatch[1]) !== Number(chain.at(-1).pullRequest.number) || refMatch[2] !== baseSha) {
    throw new Error('Merge-group reference does not match the queue entry');
  }
  const evaluated = [];
  for (const entry of chain) {
    const pr = entry.pullRequest;
    if (pr.state !== 'OPEN' || pr.isDraft || pr.baseRefName !== (api.defaultBranch || 'main') || !SHA.test(pr.headRefOid || '')) {
      throw new Error('Merge-queue entry is not an eligible current PR');
    }
    const snapshot = await evaluatePullRequest(api, pr.number, { expectedHeadSha: pr.headRefOid, codeownersRef: mainSha });
    evaluated.push({ number: pr.number, result: snapshot.result });
  }
  const freshMain = await api.getMainSha();
  const freshEntries = await api.getQueueEntries(api.defaultBranch || 'main');
  if (freshMain !== mainSha || queueFingerprint(entries) !== queueFingerprint(freshEntries)) throw new Error('Merge queue changed during evaluation');
  // Approval, labels and permissions can change independently of the queue.
  for (const entry of chain) {
    const snapshot = await evaluatePullRequest(api, entry.pullRequest.number, { expectedHeadSha: entry.pullRequest.headRefOid, codeownersRef: mainSha });
    const existing = evaluated.find(item => item.number === entry.pullRequest.number);
    existing.result = snapshot.result;
  }
  const finalMain = await api.getMainSha();
  const finalEntries = await api.getQueueEntries(api.defaultBranch || 'main');
  if (finalMain !== mainSha || queueFingerprint(entries) !== queueFingerprint(finalEntries)) throw new Error('Merge queue changed during evaluation');
  const failed = evaluated.filter(item => item.result.state !== 'success');
  await status(api, headSha, failed.length ? 'failure' : 'success', failed.length ? `Readiness required for ${failed.length} queued PR(s)` : 'All queued PRs are ready');
  return { state: failed.length ? 'failure' : 'success', evaluated };
}

async function main() {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const api = new GitHubApi({ token, repository: process.env.GITHUB_REPOSITORY, apiUrl: process.env.GITHUB_API_URL, defaultBranch: process.env.DEFAULT_BRANCH || 'main', botLogin: process.env.MERGE_READINESS_BOT_LOGIN });
  if (process.env.MERGE_GROUP_HEAD_SHA) {
    return runMergeGroupGate(api, { headSha: process.env.MERGE_GROUP_HEAD_SHA, baseSha: process.env.MERGE_GROUP_BASE_SHA, headRef: process.env.MERGE_GROUP_HEAD_REF });
  }
  if (!process.env.PR_NUMBER) throw new Error('PR_NUMBER is required');
  return runPullRequestGate(api, process.env.PR_NUMBER, { expectedHeadSha: process.env.EXPECTED_HEAD_SHA || undefined });
}

async function reportError(error) {
  console.error(`Fullsend Merge Readiness failed: ${error.message}`);
  const sha = process.env.MERGE_READINESS_STATUS_SHA;
  if (!sha || !process.env.GITHUB_REPOSITORY || !(process.env.GH_TOKEN || process.env.GITHUB_TOKEN)) return;
  try {
    const api = new GitHubApi({ token: process.env.GH_TOKEN || process.env.GITHUB_TOKEN, repository: process.env.GITHUB_REPOSITORY, apiUrl: process.env.GITHUB_API_URL, defaultBranch: process.env.DEFAULT_BRANCH || 'main' });
    await status(api, sha, 'error', 'Readiness evaluation failed');
  } catch (statusError) {
    console.error(`Could not publish readiness error: ${statusError.message}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(async error => {
    await reportError(error);
    process.exitCode = 1;
  });
}
