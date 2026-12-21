const PASS = new Set(["success", "skipped", "neutral"]);

export function classifyRuns(runs, selfWorkflow) {
  const latest = new Map();
  for (const r of runs) {
    if (!r.name || r.name === selfWorkflow) continue;
    const prev = latest.get(r.name);
    if (!prev || r.created_at > prev.created_at || (r.created_at === prev.created_at && r.id > prev.id)) {
      latest.set(r.name, r);
    }
  }
  const pending = [], failed = [];
  for (const [name, r] of latest) {
    if (r.status !== "completed") pending.push(name);
    else if (!PASS.has(r.conclusion)) failed.push(name);
  }
  return { pending: pending.sort(), failed: failed.sort() };
}

export default async function prGate({
  github, context, core,
  initialDelayMs = 30_000,
  initialWaitMs = 15_000,
  maxWaitMs = 60_000,
  maxPolls = 30,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const sha = context.payload.merge_group?.head_sha || context.payload.pull_request?.head?.sha;
  if (!sha) return core.setFailed("Could not determine head SHA from event payload.");

  if (initialDelayMs > 0) await sleep(initialDelayMs);

  let etag = "";
  let waitMs = initialWaitMs;

  for (let poll = 1; poll <= maxPolls; poll++) {
    try {
      const res = await github.request("GET /repos/{owner}/{repo}/actions/runs", {
        ...context.repo,
        head_sha: sha,
        per_page: 100,
        headers: etag ? { "if-none-match": etag } : {},
      });
      etag = res.headers?.etag || etag;

      const { pending, failed } = classifyRuns(res.data.workflow_runs ?? [], context.workflow);
      if (failed.length) return core.setFailed(`Failed workflows:\n  ${failed.join("\n  ")}`);
      if (!pending.length) return core.info("All workflows passed");
      core.info(`Poll ${poll}/${maxPolls}: waiting ${waitMs / 1000}s for ${pending.join(", ")}`);
    } catch (err) {
      if (err?.status === 304) {
        core.info(`Poll ${poll}/${maxPolls}: unchanged (304), waiting ${waitMs / 1000}s`);
      } else {
        return core.setFailed(`GitHub API error (${err?.status ?? "unknown"}): ${err?.message ?? err}`);
      }
    }

    if (poll < maxPolls) {
      await sleep(waitMs);
      waitMs = Math.min(waitMs * 2, maxWaitMs);
    }
  }

  core.setFailed(`Timed out after ${maxPolls} polls; re-run pr-gate once pending workflows finish.`);
}
