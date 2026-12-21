import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Extract the inlined `script: |` block directly from .github/workflows/pr-gate.yml
// so unit tests always exercise the exact workflow code.
const workflowPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../workflows/pr-gate.yml");
const workflow = fs.readFileSync(workflowPath, "utf8");
const match = workflow.match(/^[ \t]*script:\s*\|\n((?:[ \t]+.*\n|\n)*)/m);
if (!match) throw new Error("Could not find inlined `script: |` block in pr-gate.yml");
const script = match[1];

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const runInlined = new AsyncFunction("github", "context", "core", "setTimeout", script);

const baseCtx = {
  repo: { owner: "org", repo: "repo" },
  workflow: "pr-gate",
  payload: { pull_request: { head: { sha: "abc" } } },
};

async function runGate(responses, ctx = baseCtx) {
  const failures = [], sleeps = [], calls = [];
  let i = 0;
  const github = {
    request: async (route, params) => {
      calls.push({ route, params });
      return responses[Math.min(i++, responses.length - 1)]();
    },
  };
  const core = { info: () => {}, setFailed: (m) => failures.push(m) };
  const fakeSetTimeout = (fn, ms) => {
    sleeps.push(ms);
    fn();
  };
  await runInlined(github, ctx, core, fakeSetTimeout);
  return { failures, sleeps, calls };
}

test("keeps latest run per workflow, ignores self, and passes on success/skipped/neutral", async () => {
  const { failures, calls } = await runGate([
    () => ({
      headers: { etag: 'W/"1"' },
      data: {
        workflow_runs: [
          { id: 1, name: "pr-gate", status: "in_progress", conclusion: null, created_at: "2026-12-21T10:00:00Z" },
          { id: 2, name: "CI", status: "completed", conclusion: "failure", created_at: "2026-12-21T10:00:00Z" },
          { id: 3, name: "CI", status: "completed", conclusion: "success", created_at: "2026-12-21T10:05:00Z" },
          { id: 4, name: "Lint", status: "completed", conclusion: "skipped", created_at: "2026-12-21T10:00:00Z" },
          { id: 5, name: "Docs", status: "completed", conclusion: "neutral", created_at: "2026-12-21T10:00:00Z" },
        ],
      },
    }),
  ]);
  assert.deepStrictEqual(failures, []);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].route, "GET /repos/{owner}/{repo}/actions/runs");
});

test("uses ETag 304 and exponential backoff (15s -> 30s -> 60s) until workflows pass", async () => {
  const { failures, sleeps, calls } = await runGate([
    () => ({ headers: { etag: 'W/"1"' }, data: { workflow_runs: [{ id: 1, name: "CI", status: "in_progress", created_at: "2026-12-21T10:00:00Z" }] } }),
    () => { throw Object.assign(new Error("Not Modified"), { status: 304 }); },
    () => { throw Object.assign(new Error("Not Modified"), { status: 304 }); },
    () => ({ headers: { etag: 'W/"2"' }, data: { workflow_runs: [{ id: 1, name: "CI", status: "completed", conclusion: "success", created_at: "2026-12-21T10:00:00Z" }] } }),
  ]);
  assert.deepStrictEqual(failures, []);
  assert.deepStrictEqual(sleeps, [30_000, 15_000, 30_000, 60_000]);
  assert.deepStrictEqual(calls[1].params.headers, { "if-none-match": 'W/"1"' });
  assert.deepStrictEqual(calls[3].params.headers, { "if-none-match": 'W/"1"' });
});

test("fails fast on failed workflow or rate limit", async () => {
  const f1 = await runGate([
    () => ({ headers: {}, data: { workflow_runs: [{ id: 1, name: "CI", status: "completed", conclusion: "failure", created_at: "2026-12-21T10:00:00Z" }] } }),
  ]);
  assert.match(f1.failures[0], /Failed workflows:\n  CI/);

  const f2 = await runGate([() => { throw Object.assign(new Error("rate limit"), { status: 403 }); }]);
  assert.match(f2.failures[0], /403/);
  assert.strictEqual(f2.calls.length, 1);
});

test("times out after 30 polls with backoff capped at 60s", async () => {
  const { failures, sleeps, calls } = await runGate([
    () => ({ headers: {}, data: { workflow_runs: [{ id: 1, name: "CI", status: "in_progress", created_at: "2026-12-21T10:00:00Z" }] } }),
  ]);
  assert.strictEqual(calls.length, 30);
  assert.strictEqual(sleeps[0], 30_000);
  assert.strictEqual(sleeps[1], 15_000);
  assert.strictEqual(sleeps[2], 30_000);
  assert.strictEqual(sleeps[3], 60_000);
  assert.strictEqual(sleeps.at(-1), 60_000);
  assert.match(failures[0], /Timed out after 30 polls/);
});
