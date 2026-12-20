// The merge gate's tests: decide() against fixtures, the paging and event
// reads against a fake GitHub, and the workflow text the gate depends on.
//
//   node --test "scripts/merge-gate/*.test.mjs"   (the repo's test:gate script)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  decide,
  verifiedReviews,
  fixReadMarkers,
  heldPaths,
  newest,
  FILES_UNREADABLE,
  COMMITS_MAX,
} from './decide.mjs';
import {
  makeClient,
  readAll,
  readCheckRuns,
  readThreads,
  gather,
  fromEvent,
  prsForSha,
  run,
  GitHubError,
  MAX_PAGES,
  PER_PAGE,
} from './gate.mjs';

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
const OWNER = 'example-owner';
const REPO = 'example-owner/example-repo';
const BASE = 'ba5e'.repeat(10);
const A = 'a1'.repeat(20);
const B = 'b2'.repeat(20);
const C = 'c3'.repeat(20);
const D = 'd4'.repeat(20);

// A review body exactly as packreview renders one: the marker, the head line, the verdict line.
const body = ({ head = C, verdictSha = head, blocking = 0, nits = 0 } = {}) =>
  [
    '<!-- packreview:review -->',
    `<!-- packreview:head ${head} -->`,
    `<!-- packreview:verdict v1 head=${verdictSha} blocking=${blocking} nits=${nits} -->`,
    `**Actionable comments posted: ${blocking}**`,
    blocking ? '' : 'No findings on this range.',
  ]
    .filter((p) => p !== '')
    .join('\n');
const review = (over = {}) => ({
  id: 9500,
  user: OWNER,
  state: 'COMMENTED',
  body: body({ head: over.commitId ?? C }),
  commitId: C,
  submittedAt: '2026-11-15T18:00:00Z',
  ...over,
});
const fixRead = (sha, verdict = 'clean', over = {}) => ({
  id: 7100,
  user: OWNER,
  createdAt: '2026-11-15T19:00:00Z',
  body: `Read of the fix diff.\n<!-- fix-read:v1 sha=${sha} verdict=${verdict} -->`,
  ...over,
});
const clean = (patch = {}) => ({ ...fixture('clean-pr'), ...patch });
const dismissedReview = { ...clean().reviews[0], state: 'DISMISSED' };
const fixRound = (patch = {}) => ({ ...fixture('fix-round'), ...patch });
const withPr = (input, pr) => ({ ...input, pr: { ...input.pr, ...pr } });
const why = (input) => {
  const d = decide(input);
  return d.action === 'skip' ? d.why : d.action;
};
const MERGE = { action: 'merge', sha: C };

describe('a clean verified review', () => {
  it('merges a clean review on the exact head', () => {
    assert.deepEqual(decide(clean()), MERGE);
  });

  it('does not merge blocking=1', () => {
    const input = clean({ reviews: [review({ body: body({ blocking: 1 }) })] });
    assert.equal(why(input), 'packreview-findings');
  });

  it('does not merge a perfect marker from another login', () => {
    const input = clean({ reviews: [review({ user: 'someone-else' })] });
    assert.equal(why(input), 'no-verified-review');
  });

  it('does not merge an APPROVED review with the marker', () => {
    const input = clean({ reviews: [review({ state: 'APPROVED' })] });
    assert.equal(why(input), 'no-verified-review');
  });

  it('does not merge when the verdict sha is not the head', () => {
    const input = clean({ reviews: [review({ body: body({ head: C, verdictSha: A }) })] });
    assert.equal(why(input), 'no-verified-review');
  });

  it('does not merge a review that sits on the commit but names another verdict sha', () => {
    const input = clean({
      reviews: [review({ commitId: A, body: body({ head: A, verdictSha: C }) })],
    });
    assert.equal(why(input), 'no-verified-review');
  });

  it('does not merge a marker on an older head', () => {
    // One commit after a review is a fix round, and with no fix read of the head it waits.
    const input = clean({ reviews: [review({ commitId: A, body: body({ head: A }) })] });
    assert.equal(why(input), 'fix-read-missing');
    const twoBack = clean({
      commits: [...clean().commits, { sha: D, parents: [C] }],
      pr: { ...clean().pr, headSha: D },
      checkRuns: [{ ...clean().checkRuns[0], headSha: D }],
      reviews: [review({ commitId: A, body: body({ head: A }) })],
      comments: [fixRead(D)],
    });
    assert.equal(why(twoBack), 'packreview-no-review-on-head');
  });

  it('does not merge with an unresolved thread', () => {
    const input = clean({
      threads: { complete: true, nodes: [{ isResolved: true }, { isResolved: false }] },
    });
    assert.equal(why(input), 'thread-open');
  });

  it('does not merge a draft', () => {
    assert.equal(why(withPr(clean(), { draft: true })), 'draft');
  });

  it('does not merge while CI is pending', () => {
    const run = { ...clean().checkRuns[0], status: 'in_progress', conclusion: null };
    assert.equal(why(clean({ checkRuns: [run] })), 'ci-pending');
  });

  it('does not merge when CI failed', () => {
    const run = { ...clean().checkRuns[0], conclusion: 'failure' };
    assert.equal(why(clean({ checkRuns: [run] })), 'ci-not-success');
  });
});

// The fix round after one review: the build's commit B reviewed with findings, the fix C on it.
const oneReview = (patch = {}) =>
  fixRound({
    reviews: [fixRound().reviews[1]],
    commits: [
      { sha: B, parents: [BASE] },
      { sha: C, parents: [B] },
    ],
    ...patch,
  });

describe('the fix round', () => {
  it("merges a fix round after two reviews, the build's and the fix's", () => {
    assert.deepEqual(decide(fixRound()), MERGE);
  });

  it("merges a fix round after one review, the build's", () => {
    assert.deepEqual(decide(oneReview()), MERGE);
  });

  it('merges a fix round after one review on a PR of more commits', () => {
    assert.deepEqual(decide(fixRound({ reviews: [fixRound().reviews[1]] })), MERGE);
  });

  it('does not merge a fix round two commits after the newest review', () => {
    const input = fixRound({
      pr: { ...fixRound().pr, headSha: D },
      checkRuns: [{ ...fixRound().checkRuns[0], headSha: D }],
      commits: [...fixRound().commits, { sha: D, parents: [C] }],
      comments: [fixRead(D)],
    });
    assert.equal(why(input), 'packreview-no-review-on-head');
  });

  it('does not merge a fix round with no review at all', () => {
    assert.equal(why(oneReview({ reviews: [] })), 'no-verified-review');
    assert.equal(why(fixRound({ reviews: [] })), 'no-verified-review');
  });

  it('does not take a review that is not verified as the one review', () => {
    const spoof = { ...fixRound().reviews[1], user: 'someone-else' };
    assert.equal(why(oneReview({ reviews: [spoof] })), 'no-verified-review');
    const approved = { ...fixRound().reviews[1], state: 'APPROVED' };
    assert.equal(why(oneReview({ reviews: [approved] })), 'no-verified-review');
  });

  it('does not merge when the newest review is on a commit outside the PR', () => {
    const outside = (submittedAt) =>
      review({ id: 9099, commitId: D, body: body({ head: D, blocking: 1 }), submittedAt });
    const newer = outside('2026-11-15T17:00:00Z');
    assert.equal(why(oneReview({ reviews: [newer] })), 'packreview-no-review-on-head');
    const input = oneReview({ reviews: [fixRound().reviews[1], newer] });
    assert.equal(why(input), 'packreview-no-review-on-head');
    // An older review of a commit outside the PR neither counts nor blocks.
    const older = outside('2026-11-15T13:00:00Z');
    assert.deepEqual(decide(oneReview({ reviews: [older, fixRound().reviews[1]] })), MERGE);
  });

  it('reads two reviews of the same commit as that one review', () => {
    const second = { ...fixRound().reviews[1], id: 9103, submittedAt: '2026-11-15T17:00:00Z' };
    assert.deepEqual(decide(oneReview({ reviews: [fixRound().reviews[1], second] })), MERGE);
  });

  it('skips a fix round when the reviewed parent is missing from the PR commit list', () => {
    const input = oneReview({
      commits: [{ sha: C, parents: [D] }],
      reviews: [review({ commitId: D, body: body({ head: D, blocking: 1 }) })],
      comments: [fixRead(C)],
    });
    assert.equal(why(input), 'packreview-no-review-on-head');
  });

  it('still blocks a review with findings on the head, after one review or two', () => {
    const onHead = review({ id: 9104, body: body({ blocking: 1 }) });
    const one = oneReview({ reviews: [fixRound().reviews[1], onHead] });
    assert.equal(why(one), 'packreview-findings');
    const two = fixRound({ reviews: [...fixRound().reviews, onHead] });
    assert.equal(why(two), 'packreview-findings');
  });

  it('still merges a clean review on the head, after one review or two', () => {
    const onHead = review({ id: 9104 });
    const one = oneReview({ reviews: [fixRound().reviews[1], onHead], comments: [] });
    assert.deepEqual(decide(one), MERGE);
    const two = fixRound({ reviews: [...fixRound().reviews, onHead], comments: [] });
    assert.deepEqual(decide(two), MERGE);
  });

  it('does not merge a fix-read marker with verdict=dirty', () => {
    assert.equal(why(fixRound({ comments: [fixRead(C, 'dirty')] })), 'fix-read-not-clean');
  });

  it('needs a clean read strictly after the review', () => {
    const time = oneReview().reviews[0].submittedAt;
    for (const createdAt of ['2026-11-15T15:59:59Z', time]) {
      const comments = [fixRead(C, 'clean', { createdAt })];
      assert.equal(why(oneReview({ comments })), 'fix-read-before-review', createdAt);
    }
  });

  it('accepts a later clean read beside one that predates the review', () => {
    const older = fixRead(C, 'clean', { createdAt: '2026-11-15T15:00:00Z' });
    assert.equal(why(oneReview({ comments: [older] })), 'fix-read-before-review');
    const later = fixRead(C, 'clean', { id: older.id + 1 });
    assert.deepEqual(decide(oneReview({ comments: [later, older] })), MERGE);
  });

  it('skips a clean read with an unreadable creation time', () => {
    const comments = [fixRead(C, 'clean', { createdAt: 'not a time' })];
    assert.equal(why(oneReview({ comments })), 'fix-read-unreadable');
  });

  it('needs a new fix read when the parent gets another verified review', () => {
    const first = oneReview().reviews[0];
    const second = { ...first, id: first.id + 1, submittedAt: '2026-11-15T20:00:00Z' };
    const comments = [fixRead(C)];
    assert.deepEqual(decide(oneReview({ reviews: [first], comments })), MERGE);
    assert.equal(why(oneReview({ reviews: [first, second], comments })), 'fix-read-before-review');
  });

  const cleanMarker = `<!-- fix-read:v1 sha=${C} verdict=clean -->`;
  it('reads a marker on a CRLF line and ignores Unicode separators inside inline code', () => {
    for (const sep of ['\u2028', '\u2029']) {
      const inline = fixRead(C, 'clean', { body: `Run \`${sep}${cleanMarker}${sep}\` next` });
      assert.equal(why(oneReview({ comments: [inline] })), 'fix-read-missing');
      const bare = { ...inline, body: ['Read complete.', cleanMarker, inline.body].join('\r\n') };
      assert.deepEqual(decide(oneReview({ comments: [bare] })), MERGE);
    }
  });

  it('distinguishes a backtick fence with a language from a line starting with inline code', () => {
    const fenced = fixRead(C, 'clean', { body: ['```js', cleanMarker].join('\n') });
    assert.equal(why(oneReview({ comments: [fenced] })), 'fix-read-fenced');
    const inline = fixRead(C, 'clean', {
      body: ['```pnpm lint``` passed', cleanMarker].join('\n'),
    });
    assert.deepEqual(decide(oneReview({ comments: [inline] })), MERGE);
  });

  for (const [name, fence] of Object.entries({ backtick: '```', tilde: '~~~' })) {
    it(`reports a clean marker inside a ${name} fence`, () => {
      const comment = fixRead(C, 'clean', {
        body: ['Example:', fence, cleanMarker, fence].join('\n'),
      });
      assert.equal(why(oneReview({ comments: [comment] })), 'fix-read-fenced');
    });
  }

  it('reports a clean marker outside a fence in the same comment as fenced', () => {
    const block = ['   ```text', 'example', '   ```'];
    for (const lines of [
      [cleanMarker, ...block],
      [...block, cleanMarker],
    ]) {
      const comment = fixRead(C, 'clean', { body: lines.join('\n') });
      assert.equal(why(oneReview({ comments: [comment] })), 'fix-read-fenced');
    }
  });

  it('reports a missing fix read when the only fenced clean marker names another sha', () => {
    const comment = fixRead(B, 'clean', { body: ['~~~', fixRead(B).body, '~~~'].join('\n') });
    assert.deepEqual(fixReadMarkers([comment], OWNER), [
      { sha: B, verdict: 'clean', id: comment.id, createdAt: comment.createdAt, fenced: true },
    ]);
    assert.equal(why(oneReview({ comments: [comment] })), 'fix-read-missing');
  });

  it('merges when a separate comment has a bare clean marker for the same head', () => {
    const fenced = fixRead(C, 'clean', { body: ['~~~', cleanMarker, '~~~'].join('\n') });
    const bare = fixRead(C, 'clean', { id: 7101, body: cleanMarker });
    assert.equal(why(oneReview({ comments: [fenced] })), 'fix-read-fenced');
    assert.deepEqual(decide(oneReview({ comments: [fenced, bare] })), MERGE);
  });

  it('blocks a fenced not-clean marker even with a separate clean marker', () => {
    const comment = fixRead(C, 'not-clean', {
      body: ['~~~', `<!-- fix-read:v1 sha=${C} verdict=not-clean -->`, '~~~'].join('\n'),
    });
    const bare = fixRead(C, 'clean', { id: 7101, body: cleanMarker });
    assert.equal(why(oneReview({ comments: [comment, bare] })), 'fix-read-not-clean');
  });

  it('merges a clean fix read with session prose and inline code', () => {
    const comment = fixRead(C, 'clean', {
      body: [
        'Read of the round 2 fix diff (abc1234): clean.',
        cleanMarker,
        '',
        'Local CI is green on `packages/db`.\n',
      ].join('\n'),
    });
    assert.deepEqual(decide(oneReview({ comments: [comment] })), MERGE);
  });

  it('does not merge a fix-read marker for another sha', () => {
    assert.equal(why(fixRound({ comments: [fixRead(B)] })), 'fix-read-missing');
  });

  it('does not merge a fix-read marker from another author', () => {
    assert.equal(
      why(fixRound({ comments: [fixRead(C, 'clean', { user: 'someone-else' })] })),
      'fix-read-missing',
    );
  });

  it('does not merge a fix-read marker from the Actions bot', () => {
    const bot = fixRead(C, 'clean', { user: 'github-actions[bot]' });
    assert.equal(why(fixRound({ comments: [bot] })), 'fix-read-missing');
  });

  it('lets a not-clean read win over a newer clean one', () => {
    const input = fixRound({
      comments: [fixRead(C, 'not-clean', { id: 7001 }), fixRead(C, 'clean', { id: 7002 })],
    });
    assert.equal(why(input), 'fix-read-not-clean');
  });

  it('does not read a marker quoted inside a sentence', () => {
    const quoted = fixRead(C, 'clean', {
      body: `The marker is <!-- fix-read:v1 sha=${C} verdict=clean --> once posted.`,
    });
    assert.equal(why(fixRound({ comments: [quoted] })), 'fix-read-missing');
  });

  it('does not merge without any fix-read marker', () => {
    assert.equal(why(fixRound({ comments: [] })), 'fix-read-missing');
  });

  it('does not merge a fix round with an unresolved thread', () => {
    const input = fixRound({ threads: { complete: true, nodes: [{ isResolved: false }] } });
    assert.equal(why(input), 'thread-open');
  });

  it('does not merge when the head is a merge commit', () => {
    const commits = fixRound().commits.map((c) => (c.sha === C ? { ...c, parents: [B, BASE] } : c));
    assert.equal(why(fixRound({ commits })), 'packreview-no-review-on-head');
  });

  it('does not merge when the head parent is not the reviewed commit', () => {
    const commits = fixRound().commits.map((c) => (c.sha === C ? { ...c, parents: [A] } : c));
    assert.equal(why(fixRound({ commits })), 'packreview-no-review-on-head');
  });

  it('does not merge when the newest review is not on the commit before the head', () => {
    const [first, second] = fixRound().reviews;
    const input = fixRound({
      reviews: [{ ...first, submittedAt: '2026-11-15T20:00:00Z' }, second],
    });
    assert.equal(why(input), 'packreview-no-review-on-head');
  });

  it('fails closed when a review time cannot be read', () => {
    const [first, second] = fixRound().reviews;
    const input = fixRound({ reviews: [{ ...first, submittedAt: null }, second] });
    assert.equal(why(input), 'packreview-no-review-on-head');
    const later = fixRound({ reviews: [second, { ...first, submittedAt: 'not a time' }] });
    assert.equal(why(later), 'packreview-no-review-on-head');
  });

  it('fails closed when the comments could not be read in full', () => {
    assert.equal(why(fixRound({ commentsComplete: false })), 'fix-read-unreadable');
  });
});

describe('verified review body shape (spoofs from the real marker format)', () => {
  it('rejects two verdict lines', () => {
    const two = `${body()}\n<!-- packreview:verdict v1 head=${C} blocking=0 nits=0 -->`;
    assert.equal(why(clean({ reviews: [review({ body: two })] })), 'no-verified-review');
  });

  it('rejects a body where the marker is not first', () => {
    for (const lead of [' ', '\n', 'Re-posted:\n', '> ']) {
      const input = clean({ reviews: [review({ body: `${lead}${body()}` })] });
      assert.equal(why(input), 'no-verified-review', JSON.stringify(lead));
    }
  });

  it('rejects a short sha in the verdict line', () => {
    const short = body().replace(`head=${C} blocking`, `head=${C.slice(0, 7)} blocking`);
    assert.equal(why(clean({ reviews: [review({ body: short })] })), 'no-verified-review');
  });

  it('rejects a CRLF body', () => {
    const crlf = body().replaceAll('\n', '\r\n');
    assert.equal(why(clean({ reviews: [review({ body: crlf })] })), 'no-verified-review');
  });

  it('rejects a verdict line that is quoted or has trailing text', () => {
    const verdict = `<!-- packreview:verdict v1 head=${C} blocking=0 nits=0 -->`;
    for (const line of [`> ${verdict}`, `${verdict} ok`, ` ${verdict}`]) {
      const text = ['<!-- packreview:review -->', line].join('\n');
      assert.equal(why(clean({ reviews: [review({ body: text })] })), 'no-verified-review', line);
    }
  });

  it('rejects a body that is not a string', () => {
    assert.equal(why(clean({ reviews: [review({ body: null })] })), 'no-verified-review');
  });

  it('blocks when one of two reviews on the head has findings', () => {
    const input = clean({
      reviews: [review({ id: 1 }), review({ id: 2, body: body({ blocking: 1 }) })],
    });
    assert.equal(why(input), 'packreview-findings');
  });

  it('counts no review at all for an empty or missing owner', () => {
    assert.deepEqual(verifiedReviews([review()], ''), []);
    assert.deepEqual(verifiedReviews([review({ user: '' })], ''), []);
    assert.deepEqual(verifiedReviews([review()], undefined), []);
    assert.deepEqual(fixReadMarkers([fixRead(C)], ''), []);
    assert.deepEqual(fixReadMarkers([fixRead(C, 'clean', { user: '' })], ''), []);
  });
});

describe('the PR itself', () => {
  it('fails closed on an empty or missing owner', () => {
    assert.equal(why(clean({ owner: '' })), 'owner-missing');
    assert.equal(why(clean({ owner: undefined })), 'owner-missing');
    assert.equal(why(undefined), 'owner-missing');
  });

  it('skips an unreadable PR', () => {
    assert.equal(why(clean({ pr: null })), 'pr-unreadable');
  });

  it('skips a PR gather() could not vouch for, and fails closed on a missing flag', () => {
    assert.equal(why(clean({ prConsistent: false })), 'pr-changed-during-read');
    assert.equal(why(clean({ prConsistent: undefined })), 'pr-changed-during-read');
    assert.equal(why(fixRound({ prConsistent: 'true' })), 'pr-changed-during-read');
  });

  it('skips a closed PR', () => {
    assert.equal(why(withPr(clean(), { state: 'closed' })), 'pr-not-open');
  });

  it('treats an unreadable draft flag as a draft', () => {
    assert.equal(why(withPr(clean(), { draft: undefined })), 'draft');
  });

  it('skips an unreadable head sha', () => {
    assert.equal(why(withPr(clean(), { headSha: C.slice(0, 12) })), 'head-unreadable');
  });

  it('skips a PR from another repo', () => {
    assert.equal(why(withPr(clean(), { headRepo: 'someone/example-repo' })), 'cross-repo');
    assert.equal(why(clean({ repo: '' })), 'cross-repo');
  });

  it('skips a PR into a branch other than the default', () => {
    assert.equal(why(withPr(clean(), { baseRef: 'release' })), 'base-not-default-branch');
    assert.equal(why(clean({ defaultBranch: undefined })), 'base-not-default-branch');
    const neither = withPr(clean({ defaultBranch: undefined }), { baseRef: undefined });
    assert.equal(why(neither), 'base-not-default-branch');
  });

  it('skips a PR the owner did not open', () => {
    assert.equal(why(withPr(clean(), { author: 'someone-else' })), 'author-not-owner');
  });
});

describe('CI on the exact head', () => {
  const ci = (over) => ({ ...fixture('clean-pr').checkRuns[0], ...over });

  it('needs a ci run on the head sha', () => {
    assert.equal(why(clean({ checkRuns: [ci({ headSha: A })] })), 'ci-missing');
    assert.equal(why(clean({ checkRuns: [] })), 'ci-missing');
  });

  it('reads only the check named ci', () => {
    assert.equal(why(clean({ checkRuns: [ci({ name: 'ci-extra' })] })), 'ci-missing');
  });

  it('reads only the check GitHub Actions reported', () => {
    assert.equal(why(clean({ checkRuns: [ci({ app: 'some-app' })] })), 'ci-missing');
  });

  it('reads the newest ci run on the head', () => {
    const older = ci({ id: 1, conclusion: 'success' });
    const newer = ci({ id: 2, conclusion: 'failure' });
    assert.equal(why(clean({ checkRuns: [newer, older] })), 'ci-not-success');
    const fixed = [ci({ id: 1, conclusion: 'failure' }), ci({ id: 2, conclusion: 'success' })];
    assert.deepEqual(decide(clean({ checkRuns: fixed })), MERGE);
  });

  it('fails closed when the check runs could not be read in full', () => {
    assert.equal(why(clean({ checkRunsComplete: false })), 'ci-unreadable');
    assert.equal(why(clean({ checkRuns: null })), 'ci-unreadable');
  });
});

describe('lists that could not be read in full', () => {
  it('fails closed on reviews', () => {
    assert.equal(why(clean({ reviewsComplete: false })), 'reviews-unreadable');
  });

  it('requires steady reviews on both the clean head and the fix head', () => {
    for (const input of [clean(), fixRound()]) {
      for (const reviewsSteady of [false, undefined]) {
        assert.equal(why({ ...input, reviewsSteady }), 'reviews-changed-during-read');
      }
    }
  });

  it('fails closed on commits', () => {
    assert.equal(why(clean({ commitsComplete: false })), 'commits-unreadable');
    assert.equal(why(clean({ commits: [] })), 'commits-unreadable');
  });

  it('fails closed on a commit list that does not end at the head', () => {
    assert.equal(why(clean({ commits: [clean().commits[0]] })), 'commits-unreadable');
  });

  it('fails closed on more commits than GitHub lists', () => {
    const commits = Array.from({ length: COMMITS_MAX }, (_, i) => ({
      sha: i.toString(16).padStart(40, '0'),
      parents: [BASE],
    }));
    commits.push({ sha: C, parents: [commits.at(-1).sha] });
    assert.equal(why(clean({ commits })), 'commits-unreadable');
  });

  it('fails closed on threads', () => {
    assert.equal(why(clean({ threads: { complete: false, nodes: [] } })), 'threads-unreadable');
    assert.equal(why(clean({ threads: null })), 'threads-unreadable');
  });

  it('treats a thread with no resolved flag as open', () => {
    assert.equal(why(clean({ threads: { complete: true, nodes: [{}] } })), 'thread-open');
    assert.equal(why(clean({ threads: { complete: true, nodes: [null] } })), 'thread-open');
  });
});

describe('held paths', () => {
  const touching = (filename, extra = {}) =>
    clean({ files: [{ filename: 'src/app/page.tsx' }, { filename, ...extra }] });

  for (const path of [
    '.github/workflows/ci.yml',
    'AGENTS.md',
    'src/AGENTS.md',
    '.agents/skills/build/SKILL.md',
    '.codex/config.toml',
    '.claude/settings.json',
    '.claude/skills/test-driven-development/SKILL.md',
    'scripts/merge-gate/decide.mjs',
    'CLAUDE.md',
    '.packreview.yml',
    'scripts/merge-gate/fixtures/clean-pr.json',
  ]) {
    it(`holds a PR that touches ${path}`, () => {
      assert.deepEqual(decide(touching(path)), { action: 'held', paths: [path] });
    });
  }

  it('holds a rename away from a held path', () => {
    const input = touching('docs/packreview-old.yml', { previousFilename: '.packreview.yml' });
    assert.deepEqual(decide(input), { action: 'held', paths: ['.packreview.yml'] });
  });

  it('holds whatever the case', () => {
    assert.deepEqual(decide(touching('claude.md')), { action: 'held', paths: ['claude.md'] });
  });

  it('does not hold a path that only looks alike', () => {
    for (const path of ['docs/CLAUDE.md', 'scripts/merge-gate-notes.txt', 'github/x.yml']) {
      assert.deepEqual(decide(touching(path)), MERGE, path);
    }
  });

  it('holds when the file list could not be read in full', () => {
    assert.deepEqual(decide(clean({ filesComplete: false })), {
      action: 'held',
      paths: [FILES_UNREADABLE],
    });
    assert.deepEqual(decide(clean({ files: null })), { action: 'held', paths: [FILES_UNREADABLE] });
  });

  it('holds when a file has no readable name', () => {
    assert.deepEqual(decide(clean({ files: [{ filename: '' }] })), {
      action: 'held',
      paths: [FILES_UNREADABLE],
    });
  });

  it('checks ready-ness before the hold', () => {
    assert.equal(why(withPr(touching('CLAUDE.md'), { draft: true })), 'draft');
  });

  it('lists each held path once', () => {
    assert.deepEqual(heldPaths([{ filename: 'CLAUDE.md', previousFilename: 'CLAUDE.md' }]), [
      'CLAUDE.md',
    ]);
  });
});

describe('newest', () => {
  it('breaks a time tie by id', () => {
    const t = '2026-11-15T10:00:00Z';
    assert.equal(
      newest(
        [
          { id: 1, t },
          { id: 3, t },
          { id: 2, t },
        ],
        (r) => r.t,
      ).id,
      3,
    );
  });
});

// The one GraphQL query the fake answers, in order once whitespace is folded. The handlers answer
// from the variables, so a query that hardcodes the repo, the PR or the cursor must fail here.
const THREADS_QUERY_PARTS = [
  'query($owner: String!, $name: String!, $number: Int!, $after: String) {',
  'repository(owner: $owner, name: $name) {',
  'pullRequest(number: $number) {',
  'reviewThreads(first: 100, after: $after) {',
  'totalCount',
  'pageInfo { hasNextPage endCursor }',
  'nodes { isResolved }',
];
function assertThreadsQuery(query) {
  const flat = String(query).replace(/\s+/g, ' ');
  let at = 0;
  for (const part of THREADS_QUERY_PARTS) {
    const i = flat.indexOf(part, at);
    if (i < 0) throw new Error(`threads query does not match at ${part}`);
    at = i + part.length;
  }
}

// A fake GitHub: routes keyed by "METHOD path" (query string kept), plus a GraphQL handler.
function fakeGitHub({ routes = {}, graphql, calls = [] }) {
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const key = `${init.method} ${u.pathname}${u.search}`;
    calls.push({ key, body: init.body ? JSON.parse(init.body) : undefined });
    let value;
    if (u.pathname === '/graphql') {
      const { query, variables } = JSON.parse(init.body);
      assertThreadsQuery(query);
      value = { data: graphql(variables, query) };
    } else if (typeof routes[key] === 'function') value = routes[key](init);
    else if (key in routes) value = routes[key];
    else return { ok: false, status: 404, json: async () => ({}) };
    if (value && value.status && value.status >= 400)
      return { ok: false, status: value.status, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => value };
  };
  return {
    client: makeClient({
      token: 't',
      apiUrl: 'https://api.test',
      graphqlUrl: 'https://api.test/graphql',
      fetchImpl,
    }),
    calls,
  };
}
const page = (path, n = 1) =>
  `${path}${path.includes('?') ? '&' : '?'}per_page=${PER_PAGE}&page=${n}`;

describe('paging', () => {
  it('reads a list to the short page', async () => {
    const path = '/repos/x/y/pulls/1/files';
    const full = Array.from({ length: PER_PAGE }, (_, i) => ({ filename: `f${i}` }));
    const { client } = fakeGitHub({
      routes: { [`GET ${page(path, 1)}`]: full, [`GET ${page(path, 2)}`]: [{ filename: 'last' }] },
    });
    const got = await readAll(client, path);
    assert.equal(got.complete, true);
    assert.equal(got.rows.length, PER_PAGE + 1);
  });

  it('marks a list that never ends as incomplete', async () => {
    const full = Array.from({ length: PER_PAGE }, (_, i) => ({ id: i }));
    const { client, calls } = fakeGitHub({ routes: {} });
    client.rest = async () => full;
    const got = await readAll(client, '/repos/x/y/pulls/1/files');
    assert.equal(got.complete, false);
    assert.equal(got.rows.length, PER_PAGE * MAX_PAGES);
    assert.equal(calls.length, 0);
  });

  it('marks threads that always have a next page as incomplete', async () => {
    let n = 0;
    const { client } = fakeGitHub({
      graphql: () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              totalCount: 100000,
              pageInfo: { hasNextPage: true, endCursor: `c${(n += 1)}` },
              nodes: [{ isResolved: true }],
            },
          },
        },
      }),
    });
    const got = await readThreads(client, 'x/y', 1);
    assert.equal(got.complete, false);
    assert.equal(n, MAX_PAGES);
  });

  it('stops on the page whose cursor repeats and marks the threads incomplete', async () => {
    // The third page hands back the first page's cursor; without the repeat check the read
    // would run on to MAX_PAGES.
    const cursors = ['p1', 'p2', 'p1', 'p4', 'p5'];
    const afters = [];
    const { client } = fakeGitHub({
      graphql: ({ after }) => {
        afters.push(after);
        return {
          repository: {
            pullRequest: {
              reviewThreads: {
                totalCount: 100000,
                pageInfo: { hasNextPage: true, endCursor: cursors[afters.length - 1] ?? 'pN' },
                nodes: [{ isResolved: true }],
              },
            },
          },
        };
      },
    });
    assert.equal((await readThreads(client, 'x/y', 1)).complete, false);
    assert.deepEqual(afters, [null, 'p1', 'p2']);
  });

  it('reads threads across pages to the end', async () => {
    const { client } = fakeGitHub({
      graphql: ({ after }) => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              totalCount: 2,
              pageInfo: { hasNextPage: after === null, endCursor: after === null ? 'p2' : null },
              nodes: [{ isResolved: after !== null }],
            },
          },
        },
      }),
    });
    const got = await readThreads(client, 'x/y', 1);
    assert.deepEqual(got, { complete: true, nodes: [{ isResolved: false }, { isResolved: true }] });
  });

  it('marks threads whose count does not match as incomplete', async () => {
    const { client } = fakeGitHub({
      graphql: () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              totalCount: 3,
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ isResolved: true }],
            },
          },
        },
      }),
    });
    assert.equal((await readThreads(client, 'x/y', 1)).complete, false);
  });

  it('marks check runs short of their count as incomplete', async () => {
    const path = `/repos/x/y/commits/${C}/check-runs?check_name=ci&filter=all`;
    const { client } = fakeGitHub({
      routes: { [`GET ${page(path)}`]: { total_count: 2, check_runs: [{ id: 1 }] } },
    });
    assert.equal((await readCheckRuns(client, 'x/y', C)).complete, false);
  });
});

describe('the event payload', () => {
  it('takes only the PR number from a review event', () => {
    const event = { pull_request: { number: 12 }, review: { body: 'anything' } };
    assert.deepEqual(fromEvent('pull_request_review', event), { number: 12 });
  });

  it('takes only the head sha from a ci run', () => {
    assert.deepEqual(fromEvent('workflow_run', { workflow_run: { head_sha: C } }), { sha: C });
    assert.deepEqual(fromEvent('workflow_run', { workflow_run: { head_sha: 'main' } }), {
      why: 'event-unreadable',
    });
  });

  it('takes only the pr input, as digits, from a hand dispatch', () => {
    const dispatch = (inputs) => fromEvent('workflow_dispatch', { inputs, ref: 'x' });
    assert.deepEqual(dispatch({ pr: '12' }), { number: 12 });
    assert.deepEqual(dispatch({ pr: '1234567890' }), { number: 1234567890 });
    const bad = [
      undefined,
      {},
      { pr: '' },
      { pr: 'abc' },
      { pr: '0' },
      { pr: '-3' },
      { pr: '12abc' },
      { pr: '12 ' },
      { pr: ' 12' },
      { pr: '+12' },
      { pr: '012' },
      { pr: '1e3' },
      { pr: '12.0' },
      { pr: '12345678901' },
      { pr: 12 },
    ];
    for (const inputs of bad)
      assert.deepEqual(dispatch(inputs), { why: 'event-unreadable' }, JSON.stringify(inputs));
    assert.deepEqual(fromEvent('workflow_dispatch', null), { why: 'event-unreadable' });
  });

  it('ignores other events', () => {
    assert.deepEqual(fromEvent('push', {}), { why: 'event-not-handled' });
  });

  it('finds the one open PR in this repo with that head', () => {
    const pr = (number, over = {}) => ({
      number,
      state: 'open',
      head: { sha: C, repo: { full_name: REPO } },
      base: { repo: { full_name: REPO } },
      ...over,
    });
    assert.equal(prsForSha([pr(3), pr(4, { state: 'closed' })], C, REPO), 3);
    assert.equal(
      prsForSha([pr(3, { head: { sha: C, repo: { full_name: 'a/b' } } })], C, REPO),
      null,
    );
    assert.equal(prsForSha([pr(3), pr(5)], C, REPO), null);
    assert.equal(prsForSha([pr(3)], 'short', REPO), null);
  });
});

const githubReview = (v) => ({
  id: v.id,
  user: { login: v.user },
  state: v.state,
  body: v.body,
  commit_id: v.commitId,
  submitted_at: v.submittedAt,
});

// GitHub-shaped answers for one PR, built from the clean fixture. otherThreads gives other PRs in
// the repo their own threads, by number.
function githubFor(input, { merge = { merged: true }, extra = {}, otherThreads = {}, calls } = {}) {
  const n = input.pr.number;
  const r = `/repos/${REPO}`;
  const routes = {
    [`GET ${r}`]: { default_branch: input.defaultBranch },
    [`GET ${r}/pulls/${n}`]: {
      number: n,
      state: input.pr.state,
      draft: input.pr.draft,
      head: { sha: input.pr.headSha, repo: { full_name: input.pr.headRepo } },
      base: { ref: input.pr.baseRef, repo: { full_name: input.pr.baseRepo } },
      user: { login: input.pr.author },
      commits: input.commits.length,
      changed_files: input.files.length,
    },
    [`GET ${page(`${r}/commits/${input.pr.headSha}/check-runs?check_name=ci&filter=all`)}`]: {
      total_count: input.checkRuns.length,
      check_runs: input.checkRuns.map((c) => ({
        id: c.id,
        name: c.name,
        app: { slug: c.app },
        head_sha: c.headSha,
        status: c.status,
        conclusion: c.conclusion,
      })),
    },
    [`GET ${page(`${r}/pulls/${n}/reviews`)}`]: input.reviews.map(githubReview),
    [`GET ${page(`${r}/pulls/${n}/commits`)}`]: input.commits.map((c) => ({
      sha: c.sha,
      parents: c.parents.map((sha) => ({ sha })),
    })),
    [`GET ${page(`${r}/issues/${n}/comments`)}`]: input.comments.map((c) => ({
      id: c.id,
      user: { login: c.user },
      body: c.body,
      created_at: c.createdAt,
    })),
    [`GET ${page(`${r}/pulls/${n}/files`)}`]: input.files.map((f) => ({
      filename: f.filename,
      previous_filename: f.previousFilename,
    })),
    [`PUT ${r}/pulls/${n}/merge`]: merge,
    ...extra,
  };
  // Threads only for a PR this repo has: a query for any other repo or number fails the test.
  const threadsOf = { ...otherThreads, [n]: input.threads.nodes };
  const graphql = ({ owner, name, number }) => {
    const nodes = `${owner}/${name}` === REPO ? threadsOf[number] : undefined;
    if (!Array.isArray(nodes)) throw new Error(`threads asked of ${owner}/${name}#${number}`);
    return {
      repository: {
        pullRequest: {
          reviewThreads: {
            totalCount: nodes.length,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes,
          },
        },
      },
    };
  };
  return fakeGitHub({ routes, graphql, calls });
}
const ENV = { REPO, OWNER, GITHUB_EVENT_NAME: 'pull_request_review' };
async function runGate(input, { env = ENV, event, merge, extra, otherThreads } = {}) {
  const { client, calls } = githubFor(input, { merge, extra, otherThreads });
  const lines = [];
  const code = await run({
    env,
    client,
    readEvent: () => event ?? { pull_request: { number: input.pr.number } },
    log: (line) => lines.push(line),
  });
  return { code, lines, calls, merges: calls.filter((c) => c.key.startsWith('PUT ')) };
}

describe('one gate pass against a fake GitHub', () => {
  for (const row of [null, {}]) {
    it(`skips an unreadable reviews list containing ${JSON.stringify(row)}`, async () => {
      const key = `GET ${page(`/repos/${REPO}/pulls/7/reviews`)}`;
      const extra = { [key]: [githubReview(clean().reviews[0]), row] };
      const { code, lines, merges } = await runGate(clean(), { extra });
      assert.equal(code, 0);
      assert.equal(merges.length, 0);
      assert.deepEqual(lines, ['gate: pr #7 skip: reviews-unreadable']);
    });
  }

  it('squash merges a clean PR at its head', async () => {
    const { code, lines, merges } = await runGate(clean());
    assert.equal(code, 0);
    assert.deepEqual(lines, [`gate: pr #7 merged ${C}`]);
    assert.deepEqual(
      merges.map((m) => m.body),
      [{ merge_method: 'squash', sha: C }],
    );
  });

  it('merges a fix round', async () => {
    const { merges } = await runGate(fixRound());
    assert.equal(merges.length, 1);
  });

  it('merges a fix round after one review', async () => {
    const { code, lines, merges } = await runGate(oneReview());
    assert.equal(code, 0);
    assert.deepEqual(lines, [`gate: pr #8 merged ${C}`]);
    assert.deepEqual(
      merges.map((m) => m.body),
      [{ merge_method: 'squash', sha: C }],
    );
  });

  it('merges a fix round after one review when CI passes on the head', async () => {
    const { client, calls } = githubFor(oneReview());
    const pulls = `/repos/${REPO}/commits/${C}/pulls`;
    const original = client.rest;
    client.rest = async (method, path, b) =>
      path === page(pulls)
        ? [
            {
              number: 8,
              state: 'open',
              head: { sha: C, repo: { full_name: REPO } },
              base: { repo: { full_name: REPO } },
            },
          ]
        : original(method, path, b);
    const lines = [];
    const code = await run({
      env: { ...ENV, GITHUB_EVENT_NAME: 'workflow_run' },
      client,
      readEvent: () => ({ workflow_run: { head_sha: C, pull_requests: [{ number: 999 }] } }),
      log: (line) => lines.push(line),
    });
    assert.equal(code, 0);
    assert.deepEqual(lines, [`gate: pr #8 merged ${C}`]);
    assert.deepEqual(
      calls.filter((c) => c.key.startsWith('PUT ')),
      [{ key: `PUT /repos/${REPO}/pulls/8/merge`, body: { merge_method: 'squash', sha: C } }],
    );
  });

  it('merges the PR a hand dispatch names', async () => {
    const { code, lines } = await runGate(clean(), {
      env: { ...ENV, GITHUB_EVENT_NAME: 'workflow_dispatch' },
      event: { inputs: { pr: '7' } },
    });
    assert.equal(code, 0);
    assert.deepEqual(lines, [`gate: pr #7 merged ${C}`]);
  });

  it('reads the threads of this PR, not another', async () => {
    const input = withPr(clean(), { number: 12 });
    const { lines, merges } = await runGate(input, {
      otherThreads: { 7: [{ isResolved: false }], 13: [{ isResolved: false }] },
    });
    assert.deepEqual(lines, [`gate: pr #12 merged ${C}`]);
    assert.equal(merges.length, 1);
  });

  it('holds a PR on a held path and logs the paths', async () => {
    const input = clean({ files: [{ filename: '.github/workflows/auto-merge.yml' }] });
    const { code, lines, merges } = await runGate(input);
    assert.equal(code, 0);
    assert.equal(merges.length, 0);
    assert.deepEqual(lines, ['gate: pr #7 held: [".github/workflows/auto-merge.yml"]']);
  });

  it('skips with the reason and never logs a body', async () => {
    const input = clean({ reviews: [review({ body: body({ blocking: 2 }) })] });
    const { code, lines, merges } = await runGate(input);
    assert.equal(code, 0);
    assert.equal(merges.length, 0);
    assert.deepEqual(lines, ['gate: pr #7 skip: packreview-findings']);
    assert.ok(!lines.join('\n').includes('packreview:'));
  });

  it('finds the PR from a ci run head sha', async () => {
    const input = clean();
    const { client, calls } = githubFor(input);
    const pulls = `/repos/${REPO}/commits/${C}/pulls`;
    const original = client.rest;
    client.rest = async (method, path, b) =>
      path === page(pulls)
        ? [
            {
              number: 7,
              state: 'open',
              head: { sha: C, repo: { full_name: REPO } },
              base: { repo: { full_name: REPO } },
            },
          ]
        : original(method, path, b);
    const lines = [];
    const code = await run({
      env: { ...ENV, GITHUB_EVENT_NAME: 'workflow_run' },
      client,
      readEvent: () => ({ workflow_run: { head_sha: C, pull_requests: [{ number: 999 }] } }),
      log: (line) => lines.push(line),
    });
    assert.equal(code, 0);
    assert.deepEqual(lines, [`gate: pr #7 merged ${C}`]);
    assert.ok(calls.some((c) => c.key === `PUT /repos/${REPO}/pulls/7/merge`));
  });

  it('skips a ci run whose head no open PR has', async () => {
    const { lines, merges } = await runGate(clean(), {
      env: { ...ENV, GITHUB_EVENT_NAME: 'workflow_run' },
      event: { workflow_run: { head_sha: D } },
      extra: { [`GET ${page(`/repos/${REPO}/commits/${D}/pulls`)}`]: [] },
    });
    assert.equal(merges.length, 0);
    assert.deepEqual(lines, [`gate: skip: no-pr-for-head ${D}`]);
  });

  it('counts commits short of the PR count as unreadable', async () => {
    const input = clean();
    const { client } = githubFor(input);
    const original = client.rest;
    client.rest = async (method, path, b) => {
      const out = await original(method, path, b);
      return path === `/repos/${REPO}/pulls/7` ? { ...out, commits: 3 } : out;
    };
    const lines = [];
    await run({
      env: ENV,
      client,
      readEvent: () => ({ pull_request: { number: 7 } }),
      log: (l) => lines.push(l),
    });
    assert.deepEqual(lines, ['gate: pr #7 skip: commits-unreadable']);
  });

  it('counts files short of the PR count as unreadable and holds', async () => {
    const input = clean();
    const { client } = githubFor(input);
    const original = client.rest;
    client.rest = async (method, path, b) => {
      const out = await original(method, path, b);
      return path === `/repos/${REPO}/pulls/7` ? { ...out, changed_files: 9 } : out;
    };
    const lines = [];
    await run({
      env: ENV,
      client,
      readEvent: () => ({ pull_request: { number: 7 } }),
      log: (l) => lines.push(l),
    });
    assert.deepEqual(lines, [`gate: pr #7 held: ${JSON.stringify([FILES_UNREADABLE])}`]);
  });

  it('skips when threads page forever', async () => {
    const input = clean();
    const { client } = githubFor(input);
    let n = 0;
    client.graphql = async () => ({
      repository: {
        pullRequest: {
          reviewThreads: {
            totalCount: 1e6,
            pageInfo: { hasNextPage: true, endCursor: `c${(n += 1)}` },
            nodes: [{ isResolved: true }],
          },
        },
      },
    });
    const lines = [];
    await run({
      env: ENV,
      client,
      readEvent: () => ({ pull_request: { number: 7 } }),
      log: (l) => lines.push(l),
    });
    assert.deepEqual(lines, ['gate: pr #7 skip: threads-unreadable']);
  });

  it('exits 1 when GitHub refuses the merge', async () => {
    const { code, lines } = await runGate(clean(), { merge: { merged: false } });
    assert.equal(code, 1);
    assert.deepEqual(lines, [`gate: pr #7 merge refused at ${C}`]);
  });

  it('throws on a GitHub error status', async () => {
    await assert.rejects(runGate(clean(), { merge: { status: 409 } }), GitHubError);
  });

  it('skips with no owner or repo in the environment', async () => {
    assert.deepEqual((await runGate(clean(), { env: { ...ENV, OWNER: '' } })).lines, [
      'gate: skip: owner-missing',
    ]);
    assert.deepEqual((await runGate(clean(), { env: { ...ENV, REPO: 'nope' } })).lines, [
      'gate: skip: repo-unreadable',
    ]);
  });
});

// A GitHub that answers as `before` for the gate's first read and as `after` from its second read
// on: the PR changed while the gate was deciding.
async function runGateChanging(before, after) {
  const calls = [];
  const first = githubFor(before, { calls }).client;
  const second = githubFor(after, { calls }).client;
  let reads = 0;
  let now = first;
  const client = {
    rest: async (method, path, b) => {
      if (method === 'GET' && path === `/repos/${REPO}` && (reads += 1) === 2) now = second;
      return now.rest(method, path, b);
    },
    graphql: (query, variables) => now.graphql(query, variables),
  };
  const lines = [];
  const code = await run({
    env: ENV,
    client,
    readEvent: () => ({ pull_request: { number: before.pr.number } }),
    log: (l) => lines.push(l),
  });
  return { code, lines, reads, merges: calls.filter((c) => c.key.startsWith('PUT ')) };
}

describe('a PR that changes while the gate reads it', () => {
  it('reads twice and merges once when nothing changed', async () => {
    const { code, lines, reads, merges } = await runGateChanging(clean(), clean());
    assert.equal(code, 0);
    assert.equal(reads, 2);
    assert.deepEqual(lines, [`gate: pr #7 merged ${C}`]);
    assert.deepEqual(
      merges.map((m) => m.body),
      [{ merge_method: 'squash', sha: C }],
    );
  });

  const ci = fixture('clean-pr').checkRuns[0];
  const changes = {
    'the base retargeted to another branch': withPr(clean(), { baseRef: 'release' }),
    'a thread reopened': clean({
      threads: { complete: true, nodes: [{ isResolved: true }, { isResolved: false }] },
    }),
    'a ci rerun gone red': clean({
      checkRuns: [ci, { ...ci, id: ci.id + 1, conclusion: 'failure' }],
    }),
    'the review dismissed': clean({ reviews: [dismissedReview] }),
    'a new head pushed and reviewed clean': clean({
      pr: { ...clean().pr, headSha: D },
      checkRuns: [{ ...ci, headSha: D }],
      commits: [...clean().commits, { sha: D, parents: [C] }],
      reviews: [review({ commitId: D, body: body({ head: D }) })],
    }),
  };
  for (const [name, after] of Object.entries(changes)) {
    it(`does not merge on ${name}`, async () => {
      assert.notDeepEqual(decide(after), MERGE);
      const { code, lines, reads, merges } = await runGateChanging(clean(), after);
      assert.equal(code, 0);
      assert.equal(reads, 2);
      assert.equal(merges.length, 0);
      assert.deepEqual(lines, ['gate: pr #7 skip: changed-during-read']);
    });
  }

  it('skips a fix round when a blocking review arrives between reads', async () => {
    const before = oneReview();
    const after = oneReview({
      reviews: [fixRound().reviews[1], review({ id: 9104, body: body({ blocking: 1 }) })],
    });
    assert.deepEqual(decide(before), MERGE);
    assert.equal(why(after), 'packreview-findings');
    const { code, lines, reads, merges } = await runGateChanging(before, after);
    assert.equal(code, 0);
    assert.equal(reads, 2);
    assert.equal(merges.length, 0);
    assert.deepEqual(lines, ['gate: pr #8 skip: changed-during-read']);
  });

  it('does not merge a fix round whose fix-read comment was deleted', async () => {
    const { lines, merges } = await runGateChanging(fixRound(), fixRound({ comments: [] }));
    assert.equal(merges.length, 0);
    assert.deepEqual(lines, ['gate: pr #8 skip: changed-during-read']);
  });
});

// A GitHub that answers as `before` up to and including the gate's `nth` call to `key` ("METHOD
// path", or "POST /graphql" for the threads) and as `after` from the next call on: the PR changed
// while that one request was in flight.
async function runGateChangingAt(before, after, key, nth) {
  const calls = [];
  const first = githubFor(before, { calls }).client;
  const second = githubFor(after, { calls }).client;
  let seen = 0;
  let now = first;
  const answer = async (k, ask) => {
    const out = await ask(now);
    if (k === key && (seen += 1) === nth) now = second;
    return out;
  };
  const client = {
    rest: (method, path, b) => answer(`${method} ${path}`, (c) => c.rest(method, path, b)),
    graphql: (query, variables) => answer('POST /graphql', (c) => c.graphql(query, variables)),
  };
  const lines = [];
  const code = await run({
    env: ENV,
    client,
    readEvent: () => ({ pull_request: { number: before.pr.number } }),
    log: (l) => lines.push(l),
  });
  return { code, lines, seen, merges: calls.filter((c) => c.key.startsWith('PUT ')) };
}

describe('a PR that changes during the second read', () => {
  const ci = fixture('clean-pr').checkRuns[0];
  const r = `/repos/${REPO}`;
  const at = (n) => ({
    pr: `GET ${r}/pulls/${n}`,
    ci: `GET ${page(`${r}/commits/${C}/check-runs?check_name=ci&filter=all`)}`,
    threads: 'POST /graphql',
    commits: `GET ${page(`${r}/pulls/${n}/commits`)}`,
    files: `GET ${page(`${r}/pulls/${n}/files`)}`,
    reviews: `GET ${page(`${r}/pulls/${n}/reviews`)}`,
    moreReviews: `GET ${page(`${r}/pulls/${n}/reviews`, 2)}`,
  });

  it('merges once when nothing changed', async () => {
    const { lines, seen, merges } = await runGateChangingAt(clean(), clean(), at(7).threads, 2);
    assert.equal(seen, 2);
    assert.deepEqual(lines, [`gate: pr #7 merged ${C}`]);
    assert.deepEqual(
      merges.map((m) => m.body),
      [{ merge_method: 'squash', sha: C }],
    );
  });

  const retargeted = withPr(clean(), { baseRef: 'release' });
  const dismissed = clean({ reviews: [dismissedReview] });
  const findings = oneReview({
    reviews: [fixRound().reviews[1], review({ id: 9104, body: body({ blocking: 1 }) })],
  });
  const parent = review({ commitId: A, body: body({ head: A, blocking: 1 }) });
  const reviewed = clean({ reviews: [parent, ...clean().reviews], comments: [fixRead(C)] });
  const reviewChanges = [
    ['a blocking review arrives on the fix head', oneReview(), findings],
    [
      'the clean review is dismissed',
      reviewed,
      { ...reviewed, reviews: [parent, dismissedReview] },
    ],
  ];
  for (const [change, before, after] of reviewChanges) {
    it(`skips when ${change} during the second read of comments and threads`, async () => {
      const n = before.pr.number;
      const key = at(n).reviews;
      assert.deepEqual(decide(before), MERGE);
      const { code, lines, seen, merges } = await runGateChangingAt(before, after, key, 3);
      assert.equal(code, 0);
      assert.equal(seen, 4);
      assert.equal(merges.length, 0);
      assert.deepEqual(lines, [`gate: pr #${n} skip: changed-during-read`]);
    });
  }

  it('reads reviews a fourth time after the threads and before the final PR read', async () => {
    const { calls, merges } = await runGate(clean());
    const { reviews, threads, pr } = at(7);
    const order = calls.map((c) => c.key).filter((key) => [reviews, threads, pr].includes(key));
    assert.deepEqual(order, [pr, reviews, threads, reviews, pr, pr, reviews, threads, reviews, pr]);
    assert.equal(merges.length, 1);
  });

  const fullPage = Array.from({ length: PER_PAGE }, (_, id) => review({ id, user: 'other' }));
  const cleanPage = [githubReview(clean().reviews[0])];
  it('skips when the final review list has an unreadable second page', async () => {
    let reads = 0;
    const extra = { [at(7).moreReviews]: () => (++reads === 4 ? null : []) };
    const reviews = [clean().reviews[0], ...fullPage.slice(1)];
    const { code, lines, merges } = await runGate(clean({ reviews }), { extra });
    assert.equal(code, 0);
    assert.equal(reads, 4);
    assert.equal(merges.length, 0);
    assert.deepEqual(lines, ['gate: pr #7 skip: changed-during-read']);
  });

  it('merges once when the verified clean review is on page two', async () => {
    const key = at(7).moreReviews;
    const { calls, lines, merges } = await runGate(clean({ reviews: fullPage }), {
      extra: { [key]: cleanPage },
    });
    assert.equal(merges.length, 1);
    assert.deepEqual(lines, [`gate: pr #7 merged ${C}`]);
    assert.equal(calls.filter((c) => c.key === key).length, 4);
  });

  it('skips when the only blocking review is on page two', async () => {
    const key = at(7).moreReviews;
    const blocking = githubReview(review({ body: body({ blocking: 1 }) }));
    const { calls, lines, merges } = await runGate(clean({ reviews: fullPage }), {
      extra: { [key]: [...cleanPage, blocking] },
    });
    assert.equal(merges.length, 0);
    assert.deepEqual(lines, ['gate: pr #7 skip: packreview-findings']);
    assert.equal(calls.filter((c) => c.key === key).length, 2);
  });

  const red = clean({ checkRuns: [ci, { ...ci, id: ci.id + 1, conclusion: 'failure' }] });
  const cases = [
    ['the base retargeted during the ci read', clean(), retargeted, at(7).ci],
    ['the base retargeted during the threads read', clean(), retargeted, at(7).threads],
    ['the review dismissed during the commits read', clean(), dismissed, at(7).commits],
    ['the review dismissed during the files read', clean(), dismissed, at(7).files],
    ['ci gone red during the files read', clean(), red, at(7).files],
    [
      'the fix-read comment deleted during the files read',
      fixRound(),
      fixRound({ comments: [] }),
      at(8).files,
    ],
  ];
  for (const [name, before, after, key] of cases) {
    it(`does not merge on ${name}`, async () => {
      assert.notDeepEqual(decide(after), MERGE);
      const { code, lines, seen, merges } = await runGateChangingAt(before, after, key, 2);
      assert.equal(code, 0);
      assert.equal(seen, 2);
      assert.equal(merges.length, 0);
      assert.deepEqual(lines, [`gate: pr #${before.pr.number} skip: changed-during-read`]);
    });
  }
});

describe('the PR read before and after its lists', () => {
  // gather() against a GitHub whose second answer for the PR is edited: the PR changed while its
  // lists were read.
  async function gatherEdited(edit) {
    const { client } = githubFor(clean());
    const original = client.rest;
    let reads = 0;
    client.rest = async (method, path, b) => {
      const out = await original(method, path, b);
      return path === `/repos/${REPO}/pulls/7` && (reads += 1) === 2 ? edit(out) : out;
    };
    return { got: await gather(client, REPO, OWNER, 7), reads };
  }

  it('vouches for a PR that reads the same both times', async () => {
    const { got, reads } = await gatherEdited((raw) => raw);
    assert.equal(reads, 2);
    assert.equal(got.prConsistent, true);
    assert.deepEqual(decide(got), MERGE);
  });

  it('reports whether the reviews match across both reads', async () => {
    const key = `GET ${page(`/repos/${REPO}/pulls/7/reviews`)}`;
    for (const steady of [true, false]) {
      const first = clean().reviews[0];
      const second = steady ? first : dismissedReview;
      const pages = [[githubReview(first)], [githubReview(second)]];
      const { client } = githubFor(clean(), { extra: { [key]: () => pages.shift() } });
      const facts = await gather(client, REPO, OWNER, 7);
      assert.equal(facts.reviewsSteady, steady);
    }
  });

  const other = { full_name: 'someone/example-repo' };
  const edits = {
    'head sha': (raw) => ({ ...raw, head: { ...raw.head, sha: D } }),
    'head repo': (raw) => ({ ...raw, head: { ...raw.head, repo: other } }),
    'base ref': (raw) => ({ ...raw, base: { ...raw.base, ref: 'release' } }),
    'base repo': (raw) => ({ ...raw, base: { ...raw.base, repo: other } }),
    state: (raw) => ({ ...raw, state: 'closed' }),
    'draft flag': (raw) => ({ ...raw, draft: true }),
    'commit count': (raw) => ({ ...raw, commits: raw.commits + 1 }),
    'file count': (raw) => ({ ...raw, changed_files: raw.changed_files + 1 }),
  };
  for (const [name, edit] of Object.entries(edits)) {
    it(`does not vouch for a PR whose ${name} changed between its reads`, async () => {
      const { got } = await gatherEdited(edit);
      assert.equal(got.prConsistent, false);
      assert.equal(decide(got).action, 'skip');
    });
  }

  it('does not vouch for a PR whose last read came back empty', async () => {
    const { got } = await gatherEdited(() => null);
    assert.equal(got.prConsistent, false);
    assert.equal(why(got), 'pr-unreadable');
  });

  it('reports the last read and checks the commit and file counts against it', async () => {
    const { got } = await gatherEdited((raw) => ({
      ...raw,
      base: { ...raw.base, ref: 'release' },
      commits: 3,
      changed_files: 9,
    }));
    assert.equal(got.pr.baseRef, 'release');
    assert.equal(got.commitsComplete, false);
    assert.equal(got.filesComplete, false);
  });
});

describe('the workflows the gate depends on', () => {
  const text = (name) =>
    readFileSync(new URL(`../../.github/workflow-templates/${name}`, import.meta.url), 'utf8');
  const gate = text('auto-merge.yml');
  const ci = text('ci.yml');

  it('gives the workflow no token rights and the gate job only what it needs', () => {
    assert.match(gate, /^permissions: \{\}$/m);
    assert.match(gate, /^ {6}contents: write\b/m);
    assert.match(gate, /^ {6}pull-requests: write\b/m);
  });

  it("runs main's copy of the gate without credentials left on disk", () => {
    assert.match(gate, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/);
    assert.match(gate, /persist-credentials: false/);
    assert.match(gate, /run: node scripts\/merge-gate\/gate\.mjs$/m);
  });

  it('keeps the review body inside the job if, nowhere else', () => {
    const lines = gate.split('\n');
    const start = lines.findIndex((l) => /^ {4}if: /.test(l));
    const end = lines.findIndex((l, i) => i > start && /^ {4}\S/.test(l));
    const uses = lines.flatMap((l, i) => (/review\.body|event\.review/.test(l) ? [i] : []));
    assert.ok(start > 0 && uses.length > 0);
    for (const i of uses) assert.ok(i > start && i < end, `line ${i + 1}: ${lines[i]}`);
  });

  it('puts no expression in any run line', () => {
    for (const [name, yml] of [
      ['auto-merge.yml', gate],
      ['ci.yml', ci],
    ]) {
      let inRun = false;
      for (const line of yml.split('\n')) {
        if (/^\s+(- )?run: /.test(line)) inRun = true;
        else if (/^\s+(- )?[a-z-]+:/.test(line) || /^\s+- /.test(line)) inRun = false;
        if (inRun) assert.ok(!line.includes('${{'), `${name}: ${line}`);
      }
    }
  });

  it('lets only the owner run the gate by hand, naming one PR', () => {
    assert.match(gate, /^ {2}workflow_dispatch:\n {4}inputs:\n {6}pr:\n/m);
    assert.match(
      gate,
      /\|\| \(github\.event_name == 'workflow_dispatch'\n\s+&& github\.actor == github\.repository_owner\)/,
    );
  });

  it('names the CI workflow and job ci, as the gate and branch protection read them', () => {
    assert.match(ci, /^name: ci$/m);
    assert.match(ci, /^ {2}ci:\n {4}name: ci$/m);
    assert.match(gate, /workflows: \[ci\]/);
  });
});
