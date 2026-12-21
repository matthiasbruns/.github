// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import prGate, { classifyRuns, nextIntervalMs } from "./pr-gate.mjs";

test("classifyRuns picks latest run per workflow by created_at then id and ignores self", () => {
  const result = classifyRuns(
    [
      { id: 1, name: "pr-gate", status: "in_progress", conclusion: null, created_at: "2026-12-21T10:00:00Z" },
      { id: 2, name: "CI", status: "completed", conclusion: "failure", created_at: "2026-12-21T10:00:00Z" },
      { id: 3, name: "CI", status: "completed", conclusion: "success", created_at: "2026-12-21T10:05:00Z" },
      { id: 4, name: "Lint", status: "completed", conclusion: "failure", created_at: "2026-12-21T10:01:00Z" },
      { id: 5, name: "Lint", status: "completed", conclusion: "skipped", created_at: "2026-12-21T10:01:00Z" },
      { id: 6, name: "Docs", status: "completed", conclusion: "neutral", created_at: "2026-12-21T10:00:00Z" },
      { id: 7, name: "E2E", status: "queued", conclusion: null, created_at: "2026-12-21T10:00:00Z" },
      { id: 8, name: "Security", status: "completed", conclusion: "cancelled", created_at: "2026-12-21T10:00:00Z" },
    ],
    "pr-gate",
  );

  assert.deepStrictEqual(result, {
    passed: ["CI", "Docs", "Lint"],
    pending: ["E2E"],
    failed: ["Security"],
  });
});

test("nextIntervalMs doubles and caps at maxMs", () => {
  assert.strictEqual(nextIntervalMs(15_000, 60_000), 30_000);
  assert.strictEqual(nextIntervalMs(30_000, 60_000), 60_000);
  assert.strictEqual(nextIntervalMs(60_000, 60_000), 60_000);
});

/**
 * Helper to create test doubles for prGate.
 *
 * @param {Array<() => any>} responses
 * @param {object} [overrides]
 */
function makeHarness(responses, overrides = {}) {
  /** @type {string[]} */
  const infos = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {string[]} */
  const failures = [];
  /** @type {number[]} */
  const sleeps = [];
  /** @type {Array<{route: string, params: any}>} */
  const calls = [];

  let i = 0;
  const github = {
    request: async (/** @type {string} */ route, /** @type {any} */ params) => {
      calls.push({ route, params });
      const handler = responses[Math.min(i++, responses.length - 1)];
      return handler();
    },
  };
  const core = {
    info: (/** @type {string} */ msg) => infos.push(msg),
    warning: (/** @type {string} */ msg) => warnings.push(msg),
    setFailed: (/** @type {string} */ msg) => failures.push(msg),
  };
  const context = {
    repo: { owner: "open-component-model", repo: "open-component-model" },
    workflow: "pr-gate",
    payload: { pull_request: { head: { sha: "abc123" } } },
    ...overrides.context,
  };
  const options = {
    initialDelayMs: 30_000,
    initialIntervalMs: 15_000,
    maxIntervalMs: 60_000,
    maxPolls: 5,
    sleep: async (/** @type {number} */ ms) => {
      sleeps.push(ms);
    },
    ...overrides.options,
  };

  return { github, core, context, options, infos, warnings, failures, sleeps, calls };
}

test("passes immediately when all workflows succeed", async () => {
  const h = makeHarness([
    () => ({
      headers: { etag: 'W/"1"' },
      data: {
        workflow_runs: [
          { id: 1, name: "CI", status: "completed", conclusion: "success", created_at: "2026-12-21T10:00:00Z" },
        ],
      },
    }),
  ]);

  await prGate(h);

  assert.deepStrictEqual(h.failures, []);
  assert.deepStrictEqual(h.sleeps, [30_000]);
  assert.strictEqual(h.calls.length, 1);
  assert.strictEqual(h.calls[0].route, "GET /repos/{owner}/{repo}/actions/runs");
  assert.deepStrictEqual(h.calls[0].params.headers, {});
});

test("uses ETag conditional requests and exponential backoff until workflows pass", async () => {
  const h = makeHarness([
    () => ({
      headers: { etag: 'W/"v1"' },
      data: {
        workflow_runs: [
          { id: 1, name: "CI", status: "in_progress", conclusion: null, created_at: "2026-12-21T10:00:00Z" },
        ],
      },
    }),
    () => {
      throw Object.assign(new Error("Not Modified"), { status: 304 });
    },
    () => {
      throw Object.assign(new Error("Not Modified"), { status: 304 });
    },
    () => ({
      headers: { etag: 'W/"v2"' },
      data: {
        workflow_runs: [
          { id: 1, name: "CI", status: "completed", conclusion: "success", created_at: "2026-12-21T10:00:00Z" },
        ],
      },
    }),
  ]);

  await prGate(h);

  assert.deepStrictEqual(h.failures, []);
  assert.strictEqual(h.calls.length, 4);
  assert.deepStrictEqual(h.calls[0].params.headers, {});
  assert.deepStrictEqual(h.calls[1].params.headers, { "if-none-match": 'W/"v1"' });
  assert.deepStrictEqual(h.calls[2].params.headers, { "if-none-match": 'W/"v1"' });
  assert.deepStrictEqual(h.calls[3].params.headers, { "if-none-match": 'W/"v1"' });
  assert.deepStrictEqual(h.sleeps, [30_000, 15_000, 30_000, 60_000]);
});

test("fails immediately on first failed workflow", async () => {
  const h = makeHarness([
    () => ({
      headers: { etag: 'W/"1"' },
      data: {
        workflow_runs: [
          { id: 1, name: "CI", status: "completed", conclusion: "failure", created_at: "2026-12-21T10:00:00Z" },
          { id: 2, name: "E2E", status: "in_progress", conclusion: null, created_at: "2026-12-21T10:00:00Z" },
        ],
      },
    }),
  ]);

  await prGate(h);

  assert.strictEqual(h.failures.length, 1);
  assert.match(h.failures[0], /Failed workflows:\n  CI/);
  assert.strictEqual(h.calls.length, 1);
});

test("fails fast on 403/429 rate limit without burning remaining polls", async () => {
  const h = makeHarness([
    () => {
      throw Object.assign(new Error("API rate limit exceeded"), { status: 403 });
    },
  ]);

  await prGate(h);

  assert.strictEqual(h.failures.length, 1);
  assert.match(h.failures[0], /rate limit exceeded \(HTTP 403\)/);
  assert.strictEqual(h.calls.length, 1);
});

test("retries transient 5xx errors and succeeds once API recovers", async () => {
  const h = makeHarness([
    () => {
      throw Object.assign(new Error("Bad Gateway"), { status: 502 });
    },
    () => ({
      headers: { etag: 'W/"ok"' },
      data: {
        workflow_runs: [
          { id: 1, name: "CI", status: "completed", conclusion: "success", created_at: "2026-12-21T10:00:00Z" },
        ],
      },
    }),
  ]);

  await prGate(h);

  assert.deepStrictEqual(h.failures, []);
  assert.strictEqual(h.warnings.length, 1);
  assert.match(h.warnings[0], /HTTP 502/);
  assert.strictEqual(h.calls.length, 2);
});

test("times out cleanly after maxPolls with pending workflow names", async () => {
  const h = makeHarness(
    [
      () => ({
        headers: { etag: 'W/"p"' },
        data: {
          workflow_runs: [
            { id: 1, name: "CI", status: "in_progress", conclusion: null, created_at: "2026-12-21T10:00:00Z" },
          ],
        },
      }),
    ],
    { options: { maxPolls: 3 } },
  );

  await prGate(h);

  assert.strictEqual(h.calls.length, 3);
  assert.deepStrictEqual(h.sleeps, [30_000, 15_000, 30_000]);
  assert.strictEqual(h.failures.length, 1);
  assert.match(h.failures[0], /Timed out after 3 polls.*Still pending:\n  CI/s);
});

test("reads head_sha from merge_group events", async () => {
  const h = makeHarness(
    [() => ({ headers: {}, data: { workflow_runs: [] } })],
    { context: { payload: { merge_group: { head_sha: "merge-sha-999" } } } },
  );

  await prGate(h);

  assert.deepStrictEqual(h.failures, []);
  assert.strictEqual(h.calls[0].params.head_sha, "merge-sha-999");
});
