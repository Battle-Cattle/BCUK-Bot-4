// mergeable: the one-line verdict status.mjs ends with, so "ready to merge" is a single condition
// rather than something worked out from the facts each time (#1410). Pure: selftest.mjs runs it on
// summaries.

const NEEDS_ACCEPTANCE = new Set(['Moderate', 'High', 'Critical']);

/**
 * Says whether a risk level blocks the PR until it is resolved or accepted.
 * @param level the Merge Risk or Security architecture risk level
 * @returns true for Moderate or higher
 */
export function needsAcceptance(level) {
  return NEEDS_ACCEPTANCE.has(level);
}

/**
 * Names the CodeRabbit request to post once a rate limit that stopped a review has passed, from the severity of the findings in its latest review
 * body or on its Change Stack page: a plain review when they are all Minor or lower, a full review when any is higher. Earlier
 * findings the walkthrough carries forward don't choose it (#1555), nor do the risk levels.
 * @param review the latest review `{ stale, aboveMinor, unreadable }`, or undefined when there is none
 * @param walkthrough `cleanAtHead`: a later review of the head found nothing, so an older review's findings no longer count;
 * `pageAboveMinor`: the Change Stack page holds a new finding above Minor, or couldn't be read while a rating needs it
 * @returns the comment to post; a review body that could not be read asks for a full review
 */
export function nextCodeRabbitRequest(review, { cleanAtHead = false, pageAboveMinor = false } = {}) {
  const superseded = cleanAtHead && review?.stale;
  const inReview = !superseded && Boolean(review?.aboveMinor || review?.unreadable);
  return inReview || pageAboveMinor ? '@coderabbitai full review' : '@coderabbitai review';
}

/**
 * Lists why CodeRabbit's Security architecture risk blocks the PR (#1494). It follows the same rule as
 * Merge Risk: Moderate or higher must be fixed or explicitly accepted. A walkthrough with no such line
 * adds no reason.
 * @param archRisk the `archRisk` of a summary's `coderabbit` part: `{ level, sha, stale, partial }`, or null
 * @param head the PR's head sha
 * @param accepted whether the owner has explicitly accepted a Moderate or higher risk
 * @returns the reasons, empty when the risk is below Moderate or accepted
 */
function architectureReasons(archRisk, head, accepted) {
  if (!archRisk || !NEEDS_ACCEPTANCE.has(archRisk.level)) return [];
  if (archRisk.stale) return [`CodeRabbit's Security architecture risk is ${archRisk.level} for ${archRisk.sha}, not the head ${head.slice(0, 7)}: wait for the review of the head, or request one if a rate limit stopped it`];
  return accepted ? [] : [`Security architecture risk is ${archRisk.level}: resolve it or get the owner's explicit acceptance (then pass --accepted-risk=${head.slice(0, 7)})`];
}

/**
 * Lists why the findings in CodeRabbit's review body block the PR.
 * @param review the `review` of a summary: `{ stale, findings, unreadable }`
 * @param accepted whether the owner has explicitly accepted review-body findings
 * @returns the reasons: findings with no thread, or a body this tooling could not read
 */
function reviewBodyReasons(review, accepted) {
  if (!review || review.stale || accepted) return [];
  const out = [];
  if (review.unreadable) out.push('CodeRabbit review body could not be read (its layout has probably changed; raise an issue so parsers.mjs learns it): read it by hand, fix its findings or have the owner accept them and pass --accepted-risk=<head sha>');
  const bodyOnly = review.findings.filter((g) => !g.inThread).reduce((n, g) => n + g.count, 0);
  if (bodyOnly) out.push(`${bodyOnly} CodeRabbit review-body finding${bodyOnly === 1 ? '' : 's'} with no thread (fix them, or have the owner accept them and pass --accepted-risk=<head sha>)`);
  return out;
}

/**
 * Lists why CodeRabbit's review or Merge Risk doesn't yet cover the PR's head.
 * @param s the summary `summarize` returns
 * @param accepted whether the owner has explicitly accepted a Moderate or higher Merge Risk or Security architecture risk, or review-body findings
 * @param acceptedCarried whether the owner has explicitly accepted the carried-forward Architecture findings
 * @returns the reasons, empty when CodeRabbit is satisfied (or skipped the PR by path filters)
 */
function codeRabbitReasons(s, accepted, acceptedCarried) {
  const { risk, archRisk, limited, waitSpent, next, cleanAtHead, carried, skipped } = s.coderabbit;
  if (skipped) return [];
  const out = [];
  const reviewAtHead = s.review && !s.review.stale;
  if (!reviewAtHead && !cleanAtHead) out.push(`CodeRabbit's review is ${s.review ? `for ${s.review.sha?.slice(0, 7) ?? 'an unknown commit'}` : 'missing'}, not the head ${s.head.slice(0, 7)}`);
  if (!risk) out.push("CodeRabbit's Merge Risk is missing");
  else if (risk.stale) out.push(`CodeRabbit's Merge Risk covers ${risk.sha}, not the head ${s.head.slice(0, 7)}`);
  if (out.length && limited) out[out.length - 1] += waitSpent ? ` (the rate limit's stated wait has passed: post ${next} now)` : ' (CodeRabbit is rate-limited: schedule the send_later wake-up now)';
  if (risk && !risk.stale && NEEDS_ACCEPTANCE.has(risk.level) && !accepted) out.push(`Merge Risk is ${risk.level}: resolve it or get the owner's explicit acceptance (then pass --accepted-risk=${s.head.slice(0, 7)})`);
  if (carried && !reviewAtHead && !acceptedCarried) out.push("earlier Architecture findings still apply (fix them, or have the owner accept them and pass --accepted-carried)");
  out.push(...architectureReasons(archRisk, s.head, accepted), ...reviewBodyReasons(s.review, accepted));
  return out;
}

/**
 * Decides whether the PR may be called ready to merge.
 * @param s the summary `summarize` returns
 * @param options `acceptedRisk`: the commit at which the owner explicitly accepted a Moderate or higher Merge Risk or Security architecture risk, or body findings (it counts only while that is the head);
 * `acceptedCarried`: the owner has explicitly accepted the carried-forward Architecture findings themselves
 * @returns `Mergeable: yes`, or `Mergeable: no — <reasons>`
 */
export function mergeVerdict(s, { acceptedRisk, acceptedCarried = false } = {}) {
  const accepted = Boolean(acceptedRisk) && s.head.startsWith(acceptedRisk);
  const failing = s.checks.filter((c) => !['success', 'skipped', 'neutral'].includes(c.state));
  const reasons = [];
  for (const [part, why] of Object.entries(s.unavailable ?? {})) reasons.push(`${part} unavailable (${why})`);
  if (!s.unavailable?.checks && s.checks.length === 0) reasons.push('no check runs reported yet');
  if (failing.length) reasons.push(`checks not green (${failing.map((c) => `${c.name} ${c.state}`).join(', ')})`);
  if (s.threads.length) reasons.push(`${s.threads.length} unresolved review thread${s.threads.length === 1 ? '' : 's'}`);
  reasons.push(...codeRabbitReasons(s, accepted, acceptedCarried));
  if (!s.unavailable?.comments && !s.qlty.sha) reasons.push('no Qlty report yet');
  else if (s.qlty.stale) reasons.push(`the Qlty report is for ${s.qlty.sha.slice(0, 7)}, not the head`);
  return reasons.length ? `Mergeable: no — ${reasons.join('; ')}` : 'Mergeable: yes';
}
