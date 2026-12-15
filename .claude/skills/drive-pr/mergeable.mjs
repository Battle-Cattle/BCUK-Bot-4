// mergeable: the one-line verdict status.mjs ends with, so "ready to merge" is a single condition
// rather than something worked out from the facts each time (#1410). Pure: selftest.mjs runs it on
// summaries.

const NEEDS_ACCEPTANCE = new Set(['Moderate', 'High', 'Critical']);

/**
 * Names the CodeRabbit request to post next, from the latest Merge Risk (#1414).
 * @param risk the latest Merge Risk `{ level, sha }`, or null when there is none yet
 * @returns the comment to post: a full review after Moderate or higher, otherwise a plain review
 */
export function nextCodeRabbitRequest(risk) {
  return risk && NEEDS_ACCEPTANCE.has(risk.level) ? '@coderabbitai full review' : '@coderabbitai review';
}

/**
 * Lists why CodeRabbit's review or Merge Risk doesn't yet cover the PR's head.
 * @param s the summary `summarize` returns
 * @param accepted whether the owner has explicitly accepted a Moderate or higher Merge Risk, or review-body findings
 * @returns the reasons, empty when CodeRabbit is satisfied (or skipped the PR by path filters)
 */
function codeRabbitReasons(s, accepted) {
  const { risk, limited, waitSpent, next, cleanAtHead, skipped } = s.coderabbit;
  if (skipped) return [];
  const out = [];
  const reviewAtHead = s.review && !s.review.stale;
  if (!reviewAtHead && !cleanAtHead) out.push(`CodeRabbit's review is ${s.review ? `for ${s.review.sha?.slice(0, 7) ?? 'an unknown commit'}` : 'missing'}, not the head ${s.head.slice(0, 7)}`);
  if (!risk) out.push("CodeRabbit's Merge Risk is missing");
  else if (risk.stale) out.push(`CodeRabbit's Merge Risk covers ${risk.sha}, not the head ${s.head.slice(0, 7)}`);
  if (out.length && limited) out[out.length - 1] += waitSpent ? ` (the rate limit's stated wait has passed: post ${next} now)` : ' (CodeRabbit is rate-limited: schedule the send_later wake-up now)';
  if (risk && !risk.stale && NEEDS_ACCEPTANCE.has(risk.level) && !accepted) out.push(`Merge Risk is ${risk.level}: resolve it or get the owner's explicit acceptance (then pass --accepted-risk)`);
  const bodyOnly = reviewAtHead ? s.review.findings.filter((g) => !g.inThread).reduce((n, g) => n + g.count, 0) : 0;
  if (bodyOnly && !accepted) out.push(`${bodyOnly} CodeRabbit review-body finding${bodyOnly === 1 ? '' : 's'} with no thread (fix them, or have the owner accept them and pass --accepted-risk)`);
  return out;
}

/**
 * Decides whether the PR may be called ready to merge.
 * @param s the summary `summarize` returns
 * @param options `acceptedRisk`: the owner has explicitly accepted a Moderate or higher Merge Risk
 * @returns `Mergeable: yes`, or `Mergeable: no — <reasons>`
 */
export function mergeVerdict(s, { acceptedRisk = false } = {}) {
  const failing = s.checks.filter((c) => !['success', 'skipped', 'neutral'].includes(c.state));
  const reasons = [];
  for (const [part, why] of Object.entries(s.unavailable ?? {})) reasons.push(`${part} unavailable (${why})`);
  if (!s.unavailable?.checks && s.checks.length === 0) reasons.push('no check runs reported yet');
  if (failing.length) reasons.push(`checks not green (${failing.map((c) => `${c.name} ${c.state}`).join(', ')})`);
  if (s.threads.length) reasons.push(`${s.threads.length} unresolved review thread${s.threads.length === 1 ? '' : 's'}`);
  reasons.push(...codeRabbitReasons(s, acceptedRisk));
  if (!s.unavailable?.comments && !s.qlty.sha) reasons.push('no Qlty report yet');
  else if (s.qlty.stale) reasons.push(`the Qlty report is for ${s.qlty.sha.slice(0, 7)}, not the head`);
  return reasons.length ? `Mergeable: no — ${reasons.join('; ')}` : 'Mergeable: yes';
}
