// The merge gate's I/O (the rules are in decide.mjs). auto-merge.yml runs the copy of this file
// on the default branch, never the PR's. It takes only the PR number (a review event, or the `pr`
// input of a hand dispatch) or the head sha (a ci workflow_run) from the event payload, reads
// everything else from the GitHub API, asks decide() and acts on the answer. It never logs a
// body: review and comment text is data.
//
// Exit 0 on a skip, a hold or a merge (a later trigger tries again); exit 1 when GitHub answers
// an error or refuses the merge, so the run shows red.
//
//   GH_TOKEN=... REPO=owner/name OWNER=login GITHUB_EVENT_NAME=... GITHUB_EVENT_PATH=... \
//     node scripts/merge-gate/gate.mjs
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { decide, SHA_RE, CI_CHECK } from './decide.mjs';

export const PER_PAGE = 100;
// 30 pages of 100 covers GitHub's own caps (3,000 files, 250 commits). A list that still has
// more after that is unreadable in full.
export const MAX_PAGES = 30;
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
// A hand dispatch's `pr` input: digits only, no sign, no leading zero, at most ten.
const DISPATCH_PR_RE = /^[1-9][0-9]{0,9}$/;

export class GitHubError extends Error {
  constructor(status, method, path) {
    super(`${method} ${path} answered ${status}`);
    this.status = status;
  }
}

export function makeClient({ token, apiUrl, graphqlUrl, fetchImpl = fetch }) {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'merge-gate',
  };
  async function rest(method, path, body) {
    const res = await fetchImpl(`${apiUrl}${path}`, {
      method,
      headers: body ? { ...headers, 'content-type': 'application/json' } : headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new GitHubError(res.status, method, path.split('?')[0]);
    return res.status === 204 ? null : res.json();
  }
  async function graphql(query, variables) {
    const res = await fetchImpl(graphqlUrl, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new GitHubError(res.status, 'POST', '/graphql');
    const out = await res.json();
    if (!out || out.errors) throw new GitHubError('graphql-errors', 'POST', '/graphql');
    return out.data;
  }
  return { rest, graphql };
}

const withPage = (path, page) =>
  `${path}${path.includes('?') ? '&' : '?'}per_page=${PER_PAGE}&page=${page}`;

// Every row of a list endpoint that answers a bare array. complete only when a short page ended
// the list inside MAX_PAGES.
export async function readAll(client, path) {
  const rows = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const got = await client.rest('GET', withPage(path, page));
    if (!Array.isArray(got)) return { rows, complete: false };
    rows.push(...got);
    if (got.length < PER_PAGE) return { rows, complete: true };
  }
  return { rows, complete: false };
}

// The check runs named `ci` on one commit (an object list with total_count). complete only when
// every one GitHub counted was read.
export async function readCheckRuns(client, repo, sha) {
  const path = `/repos/${repo}/commits/${sha}/check-runs?check_name=${CI_CHECK}&filter=all`;
  const rows = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const got = await client.rest('GET', withPage(path, page));
    if (!got || !Number.isInteger(got.total_count) || !Array.isArray(got.check_runs))
      return { rows, complete: false };
    rows.push(...got.check_runs);
    if (got.check_runs.length < PER_PAGE || rows.length >= got.total_count)
      return { rows, complete: rows.length === got.total_count };
  }
  return { rows, complete: false };
}

export const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes { isResolved }
      }
    }
  }
}`;

// Every review thread on the PR. complete only when the last page says there is no next one, the
// count matches, and no cursor repeats.
export async function readThreads(client, repo, number) {
  const [owner, name] = repo.split('/');
  const nodes = [];
  const seen = new Set();
  let after = null;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const data = await client.graphql(THREADS_QUERY, { owner, name, number, after });
    const t = data?.repository?.pullRequest?.reviewThreads;
    if (!t || !Array.isArray(t.nodes) || !t.pageInfo || !Number.isInteger(t.totalCount))
      return { complete: false, nodes };
    nodes.push(...t.nodes);
    if (t.pageInfo.hasNextPage !== true)
      return { complete: t.pageInfo.hasNextPage === false && nodes.length === t.totalCount, nodes };
    const next = t.pageInfo.endCursor;
    if (typeof next !== 'string' || !next || seen.has(next)) return { complete: false, nodes };
    seen.add(next);
    after = next;
  }
  return { complete: false, nodes };
}

// The open PR in this repo whose head is exactly this sha, or null (none, or more than one).
export function prsForSha(rows, sha, repo) {
  if (!repo || !SHA_RE.test(String(sha ?? ''))) return null;
  const numbers = new Set(
    (rows ?? [])
      .filter(
        (r) =>
          r &&
          r.state === 'open' &&
          r.head?.sha === sha &&
          r.head?.repo?.full_name === repo &&
          r.base?.repo?.full_name === repo &&
          Number.isInteger(r.number),
      )
      .map((r) => r.number),
  );
  return numbers.size === 1 ? [...numbers][0] : null;
}

// What the event names: { number } for a review or a hand dispatch, { sha } for a ci run, or
// { why } when none can be read. Nothing else in the payload is used.
export function fromEvent(name, event) {
  if (name === 'pull_request_review') {
    const n = event?.pull_request?.number;
    return Number.isInteger(n) && n > 0 ? { number: n } : { why: 'event-unreadable' };
  }
  if (name === 'workflow_dispatch') {
    const pr = event?.inputs?.pr;
    return typeof pr === 'string' && DISPATCH_PR_RE.test(pr)
      ? { number: Number(pr) }
      : { why: 'event-unreadable' };
  }
  if (name === 'workflow_run') {
    const sha = event?.workflow_run?.head_sha;
    return typeof sha === 'string' && SHA_RE.test(sha) ? { sha } : { why: 'event-unreadable' };
  }
  return { why: 'event-not-handled' };
}

// The PR as decide() reads it.
const prOf = (raw) =>
  raw && {
    number: raw.number,
    state: raw.state,
    draft: raw.draft,
    headSha: raw.head?.sha,
    headRepo: raw.head?.repo?.full_name,
    baseRepo: raw.base?.repo?.full_name,
    baseRef: raw.base?.ref,
    author: raw.user?.login,
  };

// The PR's reviews as decide() reads them. A row that is not a review (not an object, or with no
// integer id or no string state) makes the list incomplete, so it reads as unreadable instead of
// being dropped.
async function readReviews(client, repo, number) {
  const { rows, complete } = await readAll(client, `/repos/${repo}/pulls/${number}/reviews`);
  const valid = rows.filter(
    (r) => r && typeof r === 'object' && Number.isInteger(r.id) && typeof r.state === 'string',
  );
  return {
    complete: complete && valid.length === rows.length,
    rows: valid.map((r) => ({
      id: r.id,
      user: r.user?.login,
      state: r.state,
      body: r.body,
      commitId: r.commit_id,
      submittedAt: r.submitted_at,
    })),
  };
}

// What must read the same in the first and last reads of the PR: its head, its base, its state
// and draft flag, and the counts the commit and file lists are checked against.
const steadyFields = (raw) => [
  raw.head?.sha,
  raw.head?.repo?.full_name,
  raw.base?.ref,
  raw.base?.repo?.full_name,
  raw.state,
  raw.draft,
  raw.commits,
  raw.changed_files,
];

// The facts decide() reads, in the shapes it expects. The PR is read first, for its head, and
// again last. Between them the lists run from the least mutable (commits, files) to the ones that
// authorize the merge (ci, reviews, comments, threads), then the reviews once more, so a change
// that shows in a later read (a push, a retarget, a close, a draft flip, anything in a later list,
// or a review posted or dismissed while the comments and threads were read) stops the merge. Two
// reviews reads that differ are not steady. A comment deleted or a thread reopened after its own
// list was read, or a review after its second read, shows in nothing later in this gather. A PR
// whose first and last reads differ is not vouched for.
export async function gather(client, repo, owner, number) {
  const info = await client.rest('GET', `/repos/${repo}`);
  const first = await client.rest('GET', `/repos/${repo}/pulls/${number}`);
  const base = { owner, repo, defaultBranch: info?.default_branch, pr: prOf(first) };
  if (!base.pr || !SHA_RE.test(String(base.pr.headSha ?? ''))) return base;

  const commits = await readAll(client, `/repos/${repo}/pulls/${number}/commits`);
  const files = await readAll(client, `/repos/${repo}/pulls/${number}/files`);
  const checks = await readCheckRuns(client, repo, base.pr.headSha);
  const reviews = await readReviews(client, repo, number);
  const comments = await readAll(client, `/repos/${repo}/issues/${number}/comments`);
  const threads = await readThreads(client, repo, number);
  const laterReviews = await readReviews(client, repo, number);
  const raw = await client.rest('GET', `/repos/${repo}/pulls/${number}`);
  const last = raw && typeof raw === 'object' ? steadyFields(raw) : null;
  return {
    ...base,
    pr: prOf(raw),
    prConsistent: !!last && steadyFields(first).every((v, i) => v === last[i]),
    checkRuns: checks.rows.map((c) => ({
      id: c.id,
      name: c.name,
      app: c.app?.slug,
      headSha: c.head_sha,
      status: c.status,
      conclusion: c.conclusion,
    })),
    checkRunsComplete: checks.complete,
    // The first reviews read, which the second must equal (they are the same when steady).
    reviews: reviews.rows,
    reviewsComplete: reviews.complete,
    reviewsSteady:
      reviews.complete &&
      laterReviews.complete &&
      JSON.stringify(reviews.rows) === JSON.stringify(laterReviews.rows),
    commits: commits.rows.map((c) => ({
      sha: c.sha,
      parents: Array.isArray(c.parents) ? c.parents.map((p) => p?.sha) : null,
    })),
    commitsComplete: commits.complete && commits.rows.length === raw?.commits,
    comments: comments.rows.map((c) => ({
      id: c.id,
      user: c.user?.login,
      body: c.body,
      createdAt: c.created_at,
    })),
    commentsComplete: comments.complete,
    files: files.rows.map((f) => ({
      filename: f.filename,
      previousFilename: f.previous_filename,
    })),
    filesComplete: files.complete && files.rows.length === raw?.changed_files,
    threads,
  };
}

// One gate pass. Returns the exit code; log gets one line.
export async function run({ env, client, readEvent, log }) {
  const repo = env.REPO;
  const owner = env.OWNER;
  if (typeof repo !== 'string' || !REPO_RE.test(repo)) {
    log('gate: skip: repo-unreadable');
    return 0;
  }
  if (typeof owner !== 'string' || !owner) {
    log('gate: skip: owner-missing');
    return 0;
  }
  const target = fromEvent(env.GITHUB_EVENT_NAME, readEvent());
  if (target.why) {
    log(`gate: skip: ${target.why}`);
    return 0;
  }
  let number = target.number;
  if (number === undefined) {
    const pulls = await readAll(client, `/repos/${repo}/commits/${target.sha}/pulls`);
    number = pulls.complete ? prsForSha(pulls.rows, target.sha, repo) : null;
    if (number === null) {
      log(`gate: skip: no-pr-for-head ${target.sha}`);
      return 0;
    }
  }
  const d = decide(await gather(client, repo, owner, number));
  if (d.action === 'skip') {
    log(`gate: pr #${number} skip: ${d.why}`);
    return 0;
  }
  if (d.action === 'held') {
    log(`gate: pr #${number} held: ${JSON.stringify(d.paths)}`);
    return 0;
  }
  // The merge fences only the head sha, so read and decide once more right before it: a base
  // retargeted, a review posted or dismissed, a thread reopened, a fix-read comment deleted or a
  // ci rerun gone red while the first read ran, or in this one before a later list, stops the
  // merge here. GitHub has no compare-and-merge, so each list can still change after its own last
  // read in this one.
  const again = decide(await gather(client, repo, owner, number));
  if (again.action !== 'merge' || again.sha !== d.sha) {
    log(`gate: pr #${number} skip: changed-during-read`);
    return 0;
  }
  const out = await client.rest('PUT', `/repos/${repo}/pulls/${number}/merge`, {
    merge_method: 'squash',
    sha: d.sha,
  });
  if (out?.merged !== true) {
    log(`gate: pr #${number} merge refused at ${d.sha}`);
    return 1;
  }
  log(`gate: pr #${number} merged ${d.sha}`);
  return 0;
}

async function main() {
  const env = process.env;
  const client = makeClient({
    token: env.GH_TOKEN,
    apiUrl: env.GITHUB_API_URL || 'https://api.github.com',
    graphqlUrl: env.GITHUB_GRAPHQL_URL || 'https://api.github.com/graphql',
  });
  const readEvent = () => JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  try {
    process.exitCode = await run({ env, client, readEvent, log: (line) => console.log(line) });
  } catch (err) {
    // The message only for GitHub's own errors: another error's text can quote a response body.
    console.log(
      `gate: error: ${err instanceof GitHubError ? err.message : `unexpected ${err?.name}`}`,
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
