// The merge gate's rules (the "Review" section of the repo's CLAUDE.md), as one pure function:
// decide() reads the facts gate.mjs gathered from GitHub and returns what to do. No I/O here, so
// the tests can feed it anything. Every read fails closed: a list that could not be read in full,
// a value of the wrong shape or a missing owner means "do not merge", never "nothing found".

// packreview's review body, exactly as it renders it: this marker first, then a head line, then
// one verdict line naming the commit it read.
export const REVIEW_MARKER = '<!-- packreview:review -->';
export const VERDICT_RE =
  /^<!-- packreview:verdict v1 head=([0-9a-f]{40}) blocking=(\d+) nits=(\d+) -->$/m;
const VERDICT_ALL_RE = new RegExp(VERDICT_RE.source, 'gm');
// The session's read of a fix, on its own line of an issue comment by the owner. Any verdict word
// is read so that a "not-clean" (or a mistyped one) can block; only "clean" ever passes.
export const FIX_READ_RE = /^<!-- fix-read:v1 sha=([0-9a-f]{40}) verdict=([a-z-]+) -->$/;
// A Markdown code fence line, tested one line at a time: up to three spaces in, then three or more
// tildes, or three or more backticks with no other backtick on the line (a line such as
// "```pnpm lint``` passed" is an inline code span, not a fence). A comment that holds a fence may
// be quoting a marker as an example.
const FENCE_RE = /^ {0,3}(?:~{3,}|`{3,}[^`]*$)/;
export const SHA_RE = /^[0-9a-f]{40}$/;
// The one CI job (.github/workflows/ci.yml: the workflow and its job are both named `ci`), as
// GitHub Actions reports it. auto-merge.yml listens for the same workflow name.
export const CI_CHECK = 'ci';
export const CI_APP = 'github-actions';
// GitHub lists at most 250 commits on a PR; a longer one cannot be read in full.
export const COMMITS_MAX = 250;

// Paths the gate never merges, however green: its own workflows and code, the repo's rules and the
// review config. Matched without regard to case, so a case change cannot slip one by.
export const HELD_PATTERNS = [
  /^\.github\//i,
  /^\.claude\//i, // Claude's own settings, hooks and skills for this repo
  /^scripts\/merge-gate\//i,
  /(^|\/)AGENTS\.md$/i,
  /^\.(agents|codex)\//i,
  /^CLAUDE\.md$/i,
  /^\.packreview\.yml$/i,
];
export const FILES_UNREADABLE = '(file list unreadable)';

const upper = (v) => String(v ?? '').toUpperCase();
const stamp = (v) => (typeof v === 'string' && v ? Date.parse(v) : NaN);
const idOf = (row) => Number(row.id);

// The newest row by time, ties by id. An unreadable time makes the whole list unreadable (null).
export function newest(rows, timeOf) {
  if (!rows.length || rows.some((r) => !Number.isFinite(stamp(timeOf(r))))) return null;
  return rows.reduce((a, b) => {
    const ta = stamp(timeOf(a));
    const tb = stamp(timeOf(b));
    if (ta !== tb) return tb > ta ? b : a;
    return idOf(b) > idOf(a) ? b : a;
  });
}

// The verified packreview reviews: the owner's own login (never empty), a COMMENT review, the
// marker at the very start, exactly one verdict line, and that line naming the commit the review
// sits on. A body with a carriage return is not packreview's (it writes plain newlines; the web
// editor writes CRLF), so it counts for nothing, like any spoof, quote or edit.
export function verifiedReviews(reviews, owner) {
  if (typeof owner !== 'string' || !owner) return [];
  const out = [];
  for (const r of reviews ?? []) {
    if (!r || r.user !== owner || upper(r.state) !== 'COMMENTED') continue;
    if (typeof r.body !== 'string' || !r.body.startsWith(REVIEW_MARKER) || r.body.includes('\r'))
      continue;
    const lines = [...r.body.matchAll(VERDICT_ALL_RE)];
    if (lines.length !== 1 || lines[0][1] !== r.commitId) continue;
    out.push({
      id: r.id,
      commitId: r.commitId,
      blocking: Number(lines[0][2]),
      nits: Number(lines[0][3]),
      submittedAt: r.submittedAt,
    });
  }
  return out;
}

// Every fix-read marker in the owner's own issue comments (rows: { id, user, body, createdAt }).
// Nobody else's counts, the Actions bot's included. A marker is a whole Markdown line: the body is
// split at \n, \r\n and \r only, never at U+2028 or U+2029, which GitHub does not break lines on.
// A comment that holds a code fence anywhere carries no clean read, so an example quoted in one
// cannot pass: its clean markers come back marked `fenced` (so the gate can say why) and never
// count. Its other verdicts still count and block.
export function fixReadMarkers(comments, owner) {
  if (typeof owner !== 'string' || !owner) return [];
  const out = [];
  for (const c of comments ?? []) {
    if (!c || c.user !== owner || typeof c.body !== 'string') continue;
    const lines = c.body.split(/\r\n|\n|\r/);
    const hasFence = lines.some((line) => FENCE_RE.test(line));
    for (const line of lines) {
      const match = FIX_READ_RE.exec(line);
      if (!match) continue;
      const [, sha, verdict] = match;
      const marker = { sha, verdict, id: c.id, createdAt: c.createdAt };
      if (hasFence && verdict === 'clean') marker.fenced = true;
      out.push(marker);
    }
  }
  return out;
}

// The read of this exact head, fenced clean markers left out: any read that is not "clean" wins,
// else the newest clean one, else null.
export function fixReadFor(markers, head) {
  const mine = (markers ?? []).filter((m) => m && m.sha === head && !m.fenced);
  if (!mine.length) return null;
  return (
    mine.find((m) => m.verdict !== 'clean') ?? mine.reduce((a, b) => (idOf(b) > idOf(a) ? b : a))
  );
}

// The held paths a file list touches. A rename counts under both names: moving a held file away
// is a change to it.
export function heldPaths(files) {
  const names = (files ?? []).flatMap((f) => [f?.filename, f?.previousFilename]);
  return [
    ...new Set(
      names.filter((n) => typeof n === 'string' && HELD_PATTERNS.some((re) => re.test(n))),
    ),
  ];
}

// The CI verdict on the head: the newest `ci` check run GitHub Actions reported on that commit.
function ciOnHead(checkRuns, checkRunsComplete, head) {
  if (checkRunsComplete !== true || !Array.isArray(checkRuns)) return 'ci-unreadable';
  const runs = checkRuns.filter(
    (c) => c && c.name === CI_CHECK && c.app === CI_APP && c.headSha === head,
  );
  if (!runs.length) return 'ci-missing';
  const last = runs.reduce((a, b) => (idOf(b) > idOf(a) ? b : a));
  if (last.status !== 'completed') return 'ci-pending';
  if (last.conclusion !== 'success') return 'ci-not-success';
  return null;
}

// The packreview rules on the head: null when they pass, else the first that failed.
function reviewOnHead({ rows, head, commits, commitsComplete, comments, commentsComplete, owner }) {
  if (
    commitsComplete !== true ||
    !Array.isArray(commits) ||
    commits.length > COMMITS_MAX ||
    commits.at(-1)?.sha !== head
  )
    return 'commits-unreadable';
  const here = rows.filter((r) => r.commitId === head);
  if (here.some((r) => r.blocking > 0)) return 'packreview-findings';
  if (here.length) return null;

  // The fix round: no review on the head, the newest verified review sits on the commit before
  // the head on this PR, that commit is the head's only parent, and a clean fix read names the
  // head. One review is enough: the build's, then the owner's read of the fix instead of a second
  // packreview review. A PR packreview reviewed twice (the build's, then the fix's) has its next
  // fix taken the same way. A review on the head decides above, before any of this.
  const cur = commits.at(-1);
  const prev = commits.length > 1 ? commits.at(-2) : null;
  const parents = Array.isArray(cur.parents) ? cur.parents : [];
  if (parents.length !== 1) return 'packreview-no-review-on-head';
  const last = newest(rows, (r) => r.submittedAt);
  if (!last || !prev || last.commitId !== prev.sha || parents[0] !== prev.sha)
    return 'packreview-no-review-on-head';
  if (commentsComplete !== true || !Array.isArray(comments)) return 'fix-read-unreadable';
  const markers = fixReadMarkers(comments, owner);
  const read = fixReadFor(markers, head);
  if (!read) {
    return markers.some((m) => m.sha === head && m.fenced) ? 'fix-read-fenced' : 'fix-read-missing';
  }
  if (read.verdict !== 'clean') return 'fix-read-not-clean';
  const readTime = stamp(read.createdAt);
  const reviewTime = stamp(last.submittedAt);
  if (!Number.isFinite(readTime) || !Number.isFinite(reviewTime)) return 'fix-read-unreadable';
  // The read answers the newest review only when it was posted after it: a review of the parent
  // posted after the read (a re-post with new findings, say) waits for a new read.
  if (readTime <= reviewTime) return 'fix-read-before-review';
  return null;
}

// One decision for one PR: { action: 'merge', sha }, { action: 'held', paths } or
// { action: 'skip', why }. Ready-ness comes before the held paths, so "held" always means
// "everything else holds: this one is the owner's merge".
export function decide(input) {
  const {
    owner,
    repo,
    defaultBranch,
    pr,
    prConsistent,
    checkRuns,
    checkRunsComplete,
    reviews,
    reviewsComplete,
    reviewsSteady,
    commits,
    commitsComplete,
    comments,
    commentsComplete,
    threads,
    files,
    filesComplete,
  } = input ?? {};
  const skip = (why) => ({ action: 'skip', why });

  if (typeof owner !== 'string' || !owner) return skip('owner-missing');
  if (!pr || typeof pr !== 'object') return skip('pr-unreadable');
  if (pr.state !== 'open') return skip('pr-not-open');
  if (pr.draft !== false) return skip('draft');
  const head = pr.headSha;
  if (typeof head !== 'string' || !SHA_RE.test(head)) return skip('head-unreadable');
  // gather() reads the PR before and after its lists; one that changed between is not the PR the
  // lists describe.
  if (prConsistent !== true) return skip('pr-changed-during-read');
  if (typeof repo !== 'string' || !repo || pr.headRepo !== repo || pr.baseRepo !== repo)
    return skip('cross-repo');
  if (typeof defaultBranch !== 'string' || !defaultBranch || pr.baseRef !== defaultBranch)
    return skip('base-not-default-branch');
  if (pr.author !== owner) return skip('author-not-owner');

  const ci = ciOnHead(checkRuns, checkRunsComplete, head);
  if (ci) return skip(ci);

  if (reviewsComplete !== true || !Array.isArray(reviews)) return skip('reviews-unreadable');
  if (reviewsSteady !== true) return skip('reviews-changed-during-read');
  const rows = verifiedReviews(reviews, owner);
  if (!rows.length) return skip('no-verified-review');
  const review = reviewOnHead({
    rows,
    head,
    commits,
    commitsComplete,
    comments,
    commentsComplete,
    owner,
  });
  if (review) return skip(review);

  if (!threads || threads.complete !== true || !Array.isArray(threads.nodes))
    return skip('threads-unreadable');
  if (threads.nodes.some((t) => !t || t.isResolved !== true)) return skip('thread-open');

  if (filesComplete !== true || !Array.isArray(files))
    return { action: 'held', paths: [FILES_UNREADABLE] };
  if (files.some((f) => !f || typeof f.filename !== 'string' || !f.filename))
    return { action: 'held', paths: [FILES_UNREADABLE] };
  const held = heldPaths(files);
  if (held.length) return { action: 'held', paths: held };

  return { action: 'merge', sha: head };
}
