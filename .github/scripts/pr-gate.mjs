// @ts-check

const PASS_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);

/**
 * Group workflow runs by workflow name, keep the latest run per workflow
 * (by created_at, then numeric id), exclude the gate workflow itself, and
 * bucket each workflow into pending, failed, or passed.
 *
 * @param {Array<{name?: string | null, status?: string | null, conclusion?: string | null, created_at?: string, id: number}>} workflowRuns
 * @param {string} selfWorkflow
 * @returns {{ pending: string[], failed: string[], passed: string[] }}
 */
export function classifyRuns(workflowRuns, selfWorkflow) {
  /** @type {Map<string, (typeof workflowRuns)[number]>} */
  const latestByName = new Map();

  for (const run of workflowRuns) {
    const name = run.name ?? "";
    if (!name || name === selfWorkflow) continue;

    const prev = latestByName.get(name);
    if (
      !prev ||
      (run.created_at ?? "") > (prev.created_at ?? "") ||
      ((run.created_at ?? "") === (prev.created_at ?? "") && run.id > prev.id)
    ) {
      latestByName.set(name, run);
    }
  }

  /** @type {string[]} */
  const pending = [];
  /** @type {string[]} */
  const failed = [];
  /** @type {string[]} */
  const passed = [];

  for (const [name, run] of latestByName) {
    if (run.status !== "completed") {
      pending.push(name);
    } else if (PASS_CONCLUSIONS.has(run.conclusion ?? "")) {
      passed.push(name);
    } else {
      failed.push(name);
    }
  }

  pending.sort();
  failed.sort();
  passed.sort();
  return { pending, failed, passed };
}

/**
 * Compute the next backoff interval, doubling up to maxMs.
 *
 * @param {number} currentMs
 * @param {number} maxMs
 * @returns {number}
 */
export function nextIntervalMs(currentMs, maxMs) {
  return Math.min(currentMs * 2, maxMs);
}

/**
 * github-script entry point: poll workflow runs for the PR/merge-group head SHA
 * using conditional ETag requests, exponential backoff, and a hard poll limit.
 *
 * @param {object} deps
 * @param {{ request: Function }} deps.github
 * @param {{ repo: { owner: string, repo: string }, workflow: string, payload: any }} deps.context
 * @param {{ info: (msg: string) => void, warning: (msg: string) => void, setFailed: (msg: string) => void }} deps.core
 * @param {object} [deps.options]
 * @param {number} [deps.options.initialDelayMs]
 * @param {number} [deps.options.initialIntervalMs]
 * @param {number} [deps.options.maxIntervalMs]
 * @param {number} [deps.options.maxPolls]
 * @param {(ms: number) => Promise<void>} [deps.options.sleep]
 */
export default async function prGate({ github, context, core, options = {} }) {
  const {
    initialDelayMs = 30_000,
    initialIntervalMs = 15_000,
    maxIntervalMs = 60_000,
    maxPolls = 30,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = options;

  const sha =
    context.payload.merge_group?.head_sha ||
    context.payload.pull_request?.head?.sha;
  if (!sha) {
    core.setFailed("Could not determine head SHA from event payload.");
    return;
  }

  const { owner, repo } = context.repo;
  const selfWorkflow = context.workflow;

  if (initialDelayMs > 0) {
    await sleep(initialDelayMs);
  }

  let etag = "";
  let intervalMs = initialIntervalMs;
  /** @type {string[]} */
  let lastPending = [];

  for (let poll = 1; poll <= maxPolls; poll++) {
    try {
      const response = await github.request(
        "GET /repos/{owner}/{repo}/actions/runs",
        {
          owner,
          repo,
          head_sha: sha,
          per_page: 100,
          headers: etag ? { "if-none-match": etag } : {},
        },
      );

      if (response.headers?.etag) {
        etag = response.headers.etag;
      }

      const { pending, failed } = classifyRuns(
        response.data.workflow_runs ?? [],
        selfWorkflow,
      );

      if (failed.length > 0) {
        core.setFailed(
          `Failed workflows:\n${failed.map((n) => `  ${n}`).join("\n")}`,
        );
        return;
      }

      if (pending.length === 0) {
        core.info("All workflows passed");
        return;
      }

      lastPending = pending;
      core.info(
        `Poll ${poll}/${maxPolls}: waiting ${intervalMs / 1000}s for:\n` +
          pending.map((n) => `  ${n}`).join("\n"),
      );
    } catch (/** @type {any} */ err) {
      const status = err?.status;
      if (status === 304) {
        core.info(
          `Poll ${poll}/${maxPolls}: unchanged (304 Not Modified), waiting ${intervalMs / 1000}s`,
        );
      } else if (status === 403 || status === 429) {
        core.setFailed(
          `GitHub API rate limit exceeded (HTTP ${status}); re-run pr-gate once quota resets.`,
        );
        return;
      } else if (status >= 500 && status < 600) {
        core.warning(
          `Poll ${poll}/${maxPolls}: transient GitHub API error (HTTP ${status}), retrying in ${intervalMs / 1000}s`,
        );
      } else {
        core.setFailed(
          `GitHub API request failed${status ? ` (HTTP ${status})` : ""}: ${err?.message ?? err}`,
        );
        return;
      }
    }

    if (poll < maxPolls) {
      await sleep(intervalMs);
      intervalMs = nextIntervalMs(intervalMs, maxIntervalMs);
    }
  }

  const suffix =
    lastPending.length > 0
      ? ` Still pending:\n${lastPending.map((n) => `  ${n}`).join("\n")}`
      : "";
  core.setFailed(
    `Timed out after ${maxPolls} polls; re-run pr-gate once pending workflows finish.${suffix}`,
  );
}
