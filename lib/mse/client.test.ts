import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { __testing, fetchMseHtml, MseRefusedError } from "./client";

/**
 * On 20 December 2026 the exchange began answering 403 for every company's
 * trading table, and each sync went on to ask for all fifty regardless.
 */

const realFetch = globalThis.fetch;
let asked: string[] = [];
let respond: (path: string) => number = () => 200;

beforeEach(() => {
  asked = [];
  respond = () => 200;
  __testing.reset();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    asked.push(path);
    return new Response("<html></html>", { status: respond(path) });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const table = (code: number) => `/securities/${code}/tab/tradeinfo`;

test("after three refusals the page is not asked for again", async () => {
  respond = () => 403;
  for (const code of [90, 522, 550, 510, 568]) {
    await assert.rejects(fetchMseHtml(table(code)), MseRefusedError);
  }
  assert.equal(asked.length, __testing.REFUSALS_BEFORE_PAUSE);
});

test("a refused table does not stop the directory being read", async () => {
  respond = (path) => (path.endsWith("/tradeinfo") ? 403 : 200);
  for (const code of [90, 522, 550]) await assert.rejects(fetchMseHtml(table(code)));
  await fetchMseHtml("/securities");
  await fetchMseHtml("/securities/90");
  assert.deepEqual(asked.slice(-2), ["/securities", "/securities/90"]);
});

test("one refusal among answers is not a pattern", async () => {
  for (const code of [1, 2, 3, 4, 5, 6]) {
    respond = () => (code % 2 ? 403 : 200);
    await fetchMseHtml(table(code)).catch(() => {});
  }
  assert.equal(asked.length, 6);
});

test("a page that is merely broken is still worth asking for", async () => {
  respond = () => 500;
  for (const code of [1, 2, 3, 4, 5]) {
    await assert.rejects(fetchMseHtml(table(code)), (err) => !(err instanceof MseRefusedError));
  }
  assert.equal(asked.length, 5);
});
