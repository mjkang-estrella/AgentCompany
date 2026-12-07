import assert from "node:assert/strict";
import test from "node:test";

import { convexTest } from "convex-test";
import { getDocumentSize } from "convex/values";

import { api, internal } from "../convex/_generated/api.js";
import * as migration from "../convex/migration.ts";
import schema from "../convex/schema.ts";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/migration.ts": () => import("../convex/migration.ts"),
  "../convex/reader.ts": () => import("../convex/reader.ts")
};

const maxDocumentBytes = 1024 * 1024;
const savedContent = {
  bodyHtml: "<p>Original article body.</p>",
  bodySource: "fetched",
  summaryHtml: "<p>Original summary.</p>"
};
const oversizedContent = {
  bodyHtml: `<p>${"a".repeat(600 * 1024)}</p>`,
  bodySource: "fetched",
  summaryHtml: `<p>${"b".repeat(500 * 1024)}</p>`
};

async function seedArticle(t, legacy = {}, splitBody) {
  return t.run(async ({ db }) => {
    const articleId = await db.insert("articles", {
      externalId: "fixture",
      feedTitle: "Fixture feed",
      isRead: false,
      isSaved: false,
      previewText: "Fixture preview",
      publishedAt: Date.UTC(2026, 2, 15, 12),
      readTimeMinutes: 1,
      title: "Fixture article",
      url: "https://example.test/article",
      ...legacy
    });
    if (splitBody) {
      await db.insert("articleBodies", { articleId, ...splitBody });
    }
    return articleId;
  });
}

function assertContent(article, expected, message) {
  assert.ok(article.bodyHtml === expected.bodyHtml, `${message}: bodyHtml changed`);
  assert.ok(article.summaryHtml === expected.summaryHtml, `${message}: summaryHtml changed`);
  assert.equal(article.bodySource, expected.bodySource, `${message}: bodySource changed`);
}

async function seedOversizedArticle(t, legacy = {}) {
  const articleId = await seedArticle(t, {
    bodyHtml: oversizedContent.bodyHtml,
    bodySource: oversizedContent.bodySource,
    feedFolder: "Archive",
    ...legacy
  }, { ...oversizedContent, bodyHtml: "" });
  const splitBody = await t.query(internal.reader.getArticleBody, { articleId });
  assert.ok(getDocumentSize(splitBody) <= maxDocumentBytes);
  assert.ok(getDocumentSize({ ...splitBody, ...oversizedContent }) > maxDocumentBytes);
  return articleId;
}

async function fillArticleToSizeLimit(t, articleId) {
  return t.run(async ({ db }) => {
    const article = await db.get(articleId);
    const bytesAvailable = maxDocumentBytes - getDocumentSize({ ...article, previewText: "" });
    await db.patch(articleId, { previewText: "x".repeat(bytesAvailable) });
    const fullArticle = await db.get(articleId);
    assert.equal(getDocumentSize(fullArticle), maxDocumentBytes);
    return fullArticle;
  });
}

for (const backfill of ["backfillFeedGroups", "backfillBodiesAndStats"]) {
  test(`${backfill} preserves legacy and split content across retries`, async () => {
    const t = convexTest(schema, modules);
    const legacyOnly = await seedArticle(t, savedContent);
    const splitOnly = await seedArticle(t, { bodyHtml: "", summaryHtml: "" }, savedContent);
    const partial = await seedArticle(t, {
      bodyHtml: savedContent.bodyHtml,
      bodySource: savedContent.bodySource
    }, {
      bodyHtml: "",
      bodySource: "feed",
      summaryHtml: savedContent.summaryHtml
    });

    for (const run of ["first run", "retry"]) {
      await t.action(internal.migration[backfill], {});
      for (const [label, articleId] of [
        ["split-only article", splitOnly],
        ["legacy-only article", legacyOnly],
        ["partially migrated article", partial]
      ]) {
        assertContent(
          await t.query(api.reader.getArticle, { articleId }),
          savedContent,
          `${label} after ${run}`
        );
        const article = await t.query(internal.migration.getArticleDocument, { articleId });
        assert.equal(article.bodyHtml, undefined);
        assert.equal(article.summaryHtml, undefined);
        assert.equal(article.bodySource, undefined);
      }
    }
  });

  test(`${backfill} keeps oversized content readable and continues the backfill`, async () => {
    const t = convexTest(schema, modules);
    const articleId = await seedOversizedArticle(t);
    const before = await t.query(internal.reader.getArticleBody, { articleId });
    const laterArticleId = await seedArticle(t, savedContent);

    const result = await t.action(internal.migration[backfill], {});

    const detail = await t.query(api.reader.getArticle, { articleId });
    assertContent(detail, oversizedContent, "oversized article");
    const article = await t.query(internal.migration.getArticleDocument, { articleId });
    assert.ok(article.bodyHtml === oversizedContent.bodyHtml, "oversized body should stay inline");
    assert.equal(article.feedFolder, undefined);
    assert.equal(article.feedGroup, "Archive");
    assert.deepEqual(await t.query(internal.reader.getArticleBody, { articleId }), before);
    assert.equal(result.migratedArticles, 2);
    assert.equal(result.unpatchableArticles, 0);
    assertContent(
      await t.query(internal.reader.getArticleBody, { articleId: laterArticleId }),
      savedContent,
      "later article"
    );
  });
}

test("backfillBodiesAndStats preserves existing counts when oversized metadata cannot fit", async () => {
  const t = convexTest(schema, modules);
  const articleId = await seedOversizedArticle(t, { summaryHtml: "<p>Legacy summary.</p>" });
  const original = await fillArticleToSizeLimit(t, articleId);
  const existingStats = { all: 8, feedGroups: { Archive: 8 }, manual: 0, saved: 0 };
  await t.mutation(internal.reader.replaceStats, {
    dailyFeedCounts: { "2026-03-01": 8 },
    stats: existingStats
  });
  const readStats = () => t.run(async ({ db }) => ({
    daily: await db.query("readerDailyStats").collect(),
    total: await db.query("readerStats").collect()
  }));
  const before = await readStats();

  const result = await t.action(internal.migration.backfillBodiesAndStats, {});

  assert.equal(result.unpatchableArticles, 1, "backfill should report oversized metadata as unpatchable");
  assert.equal(result.migratedArticles, 0);
  assert.equal(result.stats, null);
  assert.deepEqual(
    await t.query(internal.migration.getArticleDocument, { articleId }),
    original,
    "skipped article should retain its inline fields and metadata"
  );
  assertContent(await t.query(api.reader.getArticle, { articleId }), oversizedContent, "skipped article");
  assert.deepEqual(await readStats(), before);
});

test("backfillBodiesAndStats rolls back a body write if the article update exceeds the size limit", async () => {
  const t = convexTest(schema, modules);
  const articleId = await seedArticle(t, {
    bodyHtml: "<p>Legacy body.</p>",
    bodySource: "fetched"
  }, { ...savedContent, bodyHtml: "" });
  const original = await fillArticleToSizeLimit(t, articleId);
  const before = await t.query(internal.reader.getArticleBody, { articleId });

  await assert.rejects(t.action(internal.migration.backfillBodiesAndStats, {}), /Value is too large/);

  const body = await t.query(internal.reader.getArticleBody, { articleId });
  assert.deepEqual(body, before, "failed article update should roll back the split body write");
  assert.deepEqual(await t.query(internal.migration.getArticleDocument, { articleId }), original);
});

test("legacy migration actions remain internal to Convex", () => {
  const actionNames = [
    "importFeeds",
    "backfillFeedGroups",
    "backfillQueryFieldsAndStats",
    "backfillBodiesAndStats"
  ];
  const exposedActions = actionNames.filter((name) =>
    migration[name].isPublic || !migration[name].isInternal
  );
  assert.deepEqual(exposedActions, [], "legacy actions should require deployment operator access");
});
