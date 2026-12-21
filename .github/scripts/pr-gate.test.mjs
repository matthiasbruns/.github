import assert from "node:assert/strict";
import { test } from "node:test";
import prGate, { classifyRuns } from "./pr-gate.mjs";

const baseCtx = {
  repo: { owner: "org", repo: "repo" },
  workflow: "pr-gate",
  payload: { pull_request: { head: { sha: "abc" } } },
};

function run(responses, extra = {}) {
  const failures = [], sleeps = [], calls = [];
  let i = 0;
  const github = {
    request: async (route, params) => {
      calls.push({ route, params });
      return responses[Math.min(i++, responses.length - 1)]();
    },
  };
  const core = { info: () => {}, setFailed: (m) => failures.push(m) };
  return prGate({
    github, context: baseCtx, core,
    initialDelayMs: 30_000, initialWaitMs: 15_000, maxWaitMs: 60_000, maxPolls: 5,
    sleep: async (ms) => sleeps.push(ms),
    ...extra,
  }).then(() => ({ failures, sleeps, calls }));
}

test("classifyRuns keeps latest run per workflow and ignores self", () => {
  assert.deepStrictEqual(
    classifyRuns([
      { id: 1, name: "pr-gate", status: "in_progress", conclusion: null, created_at: "2026-12-21T10:00:00Z" },
      { id: 2, name: "CI", status: "completed", conclusion: "failure", created_at: "2026-12-21T10:00:00Z" },
      { id: 3, name: "CI", status: "completed", conclusion: "success", created_at: "2026-12-21T10:05:00Z" },
      { id: 4, name: "Lint", status: "completed", conclusion: "skipped", created_at: "2026-12-21T10:00:00Z" },
      { id: 5, name: "E2E", status: "queued", conclusion: null, created_at: "2026-12-21T10:00:00Z" },
      { id: 6, name: "Sec", status: "completed", conclusion: "cancelled", created_at: "2026-12-21T10:00:00Z" },
    ], "pr-gate"),
    { pending: ["E2E"], failed: ["Sec"] },
  );
});

test("uses ETag 304 and exponential backoff until workflows pass", async () => {
  const { failures, sleeps, calls } = await run([
    () => ({ headers: { etag: 'W/"1"' }, data: { workflow_runs: [{ id: 1, name: "CI", status: "in_progress", created_at: "2026-12-21T10:00:00Z" }] } }),
    () => { throw Object.assign(new Error("Not Modified"), { status: 304 }); },
    () => ({ headers: { etag: 'W/"2"' }, data: { workflow_runs: [{ id: 1, name: "CI", status: "completed", conclusion: "success", created_at: "2026-12-21T10:00:00Z" }] } }),
  ]);
  assert.deepStrictEqual(failures, []);
  assert.deepStrictEqual(sleeps, [30_000, 15_000, 30_000]);
  assert.deepStrictEqual(calls[1].params.headers, { "if-none-match": 'W/"1"' });
});

test("fails fast on failed workflow or rate limit", async () => {
  const f1 = await run([
    () => ({ headers: {}, data: { workflow_runs: [{ id: 1, name: "CI", status: "completed", conclusion: "failure", created_at: "2026-12-21T10:00:00Z" }] } }),
  ]);
  assert.match(f1.failures[0], /Failed workflows:\n  CI/);

  const f2 = await run([() => { throw Object.assign(new Error("rate limit"), { status: 403 }); }]);
  assert.match(f2.failures[0], /403/);
  assert.strictEqual(f2.calls.length, 1);
});

test("times out after maxPolls", async () => {
  const { failures, sleeps, calls } = await run(
    [() => ({ headers: {}, data: { workflow_runs: [{ id: 1, name: "CI", status: "in_progress", created_at: "2026-12-21T10:00:00Z" }] } })],
    { maxPolls: 3 },
  );
  assert.strictEqual(calls.length, 3);
  assert.deepStrictEqual(sleeps, [30_000, 15_000, 30_000]);
  assert.match(failures[0], /Timed out after 3 polls/);
});
