import { getDocumentSize, v } from "convex/values";

import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import type { ActionCtx } from "./_generated/server";

import { hashArticleContent } from "../lib/content-hash.mjs";
import { normalizeFeedGroupName } from "../lib/feed-group-name.mjs";
import { canonicalizeUrl } from "../lib/html.mjs";
import { clearLegacyArticleBodyFields, getArticleBodyDocument } from "./articleContent";
import { buildArticleQueryFields, emptyStoredStats } from "./readerStats";

const normalizeFeedGroup = (value: { feedGroup?: string; feedFolder?: string; folder?: string }) =>
  normalizeFeedGroupName(value.feedGroup || value.feedFolder || value.folder || "Uncategorized");

const MAX_DOCUMENT_BYTES = 1024 * 1024;
const statsValidator = v.object({
  all: v.number(),
  feedGroups: v.record(v.string(), v.number()),
  manual: v.number(),
  saved: v.number()
});

export const importFeeds = internalAction({
  args: {
    feeds: v.array(
      v.object({
        feedGroup: v.optional(v.string()),
        feedUrl: v.string(),
        folder: v.optional(v.string()),
        iconUrl: v.optional(v.string()),
        isActive: v.boolean(),
        siteUrl: v.optional(v.string()),
        title: v.string()
      })
    )
  },
  returns: v.object({ imported: v.number(), queued: v.number() }),
  handler: async (ctx, args) => {
    const imported = [];

    for (const feed of args.feeds) {
      const saved = await ctx.runMutation(internal.feeds.upsertResolvedFeed, {
        feedGroup: normalizeFeedGroup(feed),
        feedUrl: feed.feedUrl,
        iconUrl: feed.iconUrl,
        isActive: feed.isActive,
        siteUrl: feed.siteUrl,
        title: feed.title
      });
      if (!saved) {
        continue;
      }

      imported.push(saved._id);
      await ctx.scheduler.runAfter(0, internal.sync.runFeed, { feedId: saved._id });
    }

    return {
      imported: imported.length,
      queued: imported.length
    };
  }
});

export const backfillFeedGroups = internalAction({
  args: {},
  returns: v.object({
    migratedArticles: v.number(),
    migratedFeeds: v.number(),
    unpatchableArticles: v.number()
  }),
  handler: async (ctx) => {
    const allFeeds = await ctx.runQuery(internal.migration.listFeeds, {});

    let migratedFeeds = 0;
    for (const feed of allFeeds) {
      const feedGroup = normalizeFeedGroup(feed);
      await ctx.runMutation(internal.migration.patchFeedDocument, {
        feedGroup,
        feedId: feed._id
      });
      migratedFeeds += 1;
    }

    let migratedArticles = 0;
    let unpatchableArticles = 0;
    for await (const articleIds of articleIdPages(ctx)) {
      for (const articleId of articleIds) {
        const article = await ctx.runMutation(internal.migration.backfillArticle, { articleId });
        if (article?.indexed) {
          migratedArticles += 1;
        } else if (article) {
          unpatchableArticles += 1;
        }
      }
    }

    return {
      migratedArticles,
      migratedFeeds,
      unpatchableArticles
    };
  }
});

export const listFeeds = internalQuery({
  args: {},
  handler: async (ctx) => ctx.db.query("feeds").collect()
});

export const listArticleIds = internalQuery({
  args: {},
  handler: async (ctx) => (await ctx.db.query("articles").collect()).map((article) => article._id)
});

export const listArticleIdPage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: v.object({
    articleIds: v.array(v.id("articles")),
    continueCursor: v.string(),
    isDone: v.boolean()
  }),
  handler: async (ctx, { cursor }) => {
    // Legacy articles can still contain a full body, so keep each page small.
    const { page, continueCursor, isDone } = await ctx.db.query("articles").paginate({
      cursor,
      numItems: 5
    });
    return { articleIds: page.map((article) => article._id), continueCursor, isDone };
  }
});

async function* articleIdPages(ctx: ActionCtx): AsyncGenerator<Id<"articles">[]> {
  let cursor: string | null = null;
  while (true) {
    const page: { articleIds: Id<"articles">[]; continueCursor: string; isDone: boolean } =
      await ctx.runQuery(internal.migration.listArticleIdPage, { cursor });
    yield page.articleIds;
    if (page.isDone) {
      return;
    }
    cursor = page.continueCursor;
  }
}

export const getArticleDocument = internalQuery({
  args: {
    articleId: v.id("articles")
  },
  handler: async (ctx, args) => ctx.db.get(args.articleId)
});

export const backfillQueryFieldsAndStats = internalAction({
  args: {},
  returns: v.object({ dailyDates: v.number(), migratedArticles: v.number(), stats: statsValidator }),
  handler: async (ctx) => {
    const allFeeds: Doc<"feeds">[] = await ctx.runQuery(internal.migration.listFeeds, {});
    const feedGroupById = new Map(allFeeds.map((feed) => [feed._id, normalizeFeedGroup(feed)]));
    const articleIds = await ctx.runQuery(internal.migration.listArticleIds, {});

    const stats = {
      all: 0,
      feedGroups: {} as Record<string, number>,
      manual: 0,
      saved: 0
    };
    const dailyFeedCounts = {} as Record<string, number>;

    for (const articleId of articleIds) {
      const article = await ctx.runQuery(internal.migration.getArticleDocument, { articleId });
      if (!article) {
        continue;
      }

      const sourceType = article.sourceType || "feed";
      const resolvedFeedGroup = article.feedId ? feedGroupById.get(article.feedId) : undefined;
      const feedGroup = sourceType === "manual"
        ? ""
        : (
            (resolvedFeedGroup && resolvedFeedGroup !== "Uncategorized" ? resolvedFeedGroup : "") ||
            article.feedGroup ||
            article.feedFolder ||
            resolvedFeedGroup ||
            "Uncategorized"
          );
      const queryFields = buildArticleQueryFields({
        feedTitle: article.feedTitle,
        publishedAt: article.publishedAt,
        sourceType
      });

      await ctx.runMutation(internal.migration.patchArticleQueryFields, {
        articleId,
        feedGroup,
        isYoutube: queryFields.isYoutube,
        publishedDigestDate: queryFields.publishedDigestDate,
        sourceType
      });

      if (!article.deletedAt) {
        stats.all += 1;
        if (article.isSaved) {
          stats.saved += 1;
        }
        if (sourceType === "manual") {
          stats.manual += 1;
        } else if (feedGroup) {
          stats.feedGroups[feedGroup] = (stats.feedGroups[feedGroup] || 0) + 1;
          dailyFeedCounts[queryFields.publishedDigestDate] =
            (dailyFeedCounts[queryFields.publishedDigestDate] || 0) + 1;
        }
      }
    }

    await ctx.runMutation(internal.reader.replaceStats, {
      dailyFeedCounts,
      stats
    });

    return {
      dailyDates: Object.keys(dailyFeedCounts).length,
      migratedArticles: articleIds.length,
      stats
    };
  }
});

export const patchFeedDocument = internalMutation({
  args: {
    feedGroup: v.string(),
    feedId: v.id("feeds")
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.feedId, {
      feedGroup: args.feedGroup,
      folder: undefined
    });
  }
});

export const patchArticleQueryFields = internalMutation({
  args: {
    articleId: v.id("articles"),
    feedGroup: v.string(),
    isYoutube: v.boolean(),
    publishedDigestDate: v.string(),
    sourceType: v.union(v.literal("feed"), v.literal("manual"))
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.articleId, {
      feedGroup: args.feedGroup,
      feedFolder: undefined,
      isYoutube: args.isYoutube,
      publishedDigestDate: args.publishedDigestDate,
      sourceType: args.sourceType
    });
  }
});

export const backfillArticle = internalMutation({
  args: { articleId: v.id("articles") },
  returns: v.union(v.null(), v.object({
    feedGroup: v.string(),
    indexed: v.boolean(),
    isSaved: v.boolean(),
    publishedDigestDate: v.string(),
    sourceType: v.union(v.literal("feed"), v.literal("manual"))
  })),
  handler: async (ctx, { articleId }) => {
    const article = await ctx.db.get(articleId);
    if (!article || article.deletedAt !== undefined) {
      return null;
    }

    const { sourceType = "feed" } = article;
    const feed = sourceType === "feed" && article.feedId ? await ctx.db.get(article.feedId) : null;
    const resolvedFeedGroup = feed ? normalizeFeedGroup(feed) : "";
    const feedGroup = sourceType === "manual"
      ? ""
      : (
          (resolvedFeedGroup !== "Uncategorized" && resolvedFeedGroup) ||
          article.feedGroup ||
          article.feedFolder ||
          "Uncategorized"
        );
    const queryFields = buildArticleQueryFields({ ...article, sourceType });
    const canonicalUrl = article.canonicalUrl || canonicalizeUrl(article.url);
    const body = await getArticleBodyDocument(ctx, articleId);
    // A partial migration can leave useful inline content alongside a split body.
    const bodyHtml = body?.bodyHtml || article.bodyHtml || "";
    const summaryHtml = body?.summaryHtml || article.summaryHtml || "";
    const useLegacyBody = !body?.bodyHtml && Boolean(article.bodyHtml);
    const bodySource = (useLegacyBody && article.bodySource) || body?.bodySource || article.bodySource || "feed";
    const hasContent = Boolean(bodyHtml || summaryHtml);
    const bodyChanged = hasContent && (body?.bodyHtml !== bodyHtml || body?.summaryHtml !== summaryHtml);
    const content = { bodyHtml, bodySource, summaryHtml };
    const queryPatch = { feedGroup, ...queryFields, sourceType };
    const metadata = { feedGroup, indexed: true, isSaved: article.isSaved, publishedDigestDate: queryFields.publishedDigestDate, sourceType };

    if (bodyChanged) {
      const nextBody = { ...body, articleId, ...content };
      if (getDocumentSize(nextBody) > MAX_DOCUMENT_BYTES) {
        // The read path still serves the inline fallback when the combined body cannot fit.
        console.warn(`Reader backfill kept inline fields for oversized article ${articleId}`);
        const { feedFolder: _feedFolder, ...nextArticle } = { ...article, ...queryPatch };
        if (getDocumentSize(nextArticle) <= MAX_DOCUMENT_BYTES) {
          await ctx.db.patch(articleId, { ...queryPatch, feedFolder: undefined });
          return metadata;
        }
        return { ...metadata, indexed: false };
      }
      if (body) {
        await ctx.db.patch(body._id, content);
      } else {
        await ctx.db.insert("articleBodies", { articleId, ...content });
      }
    }

    const contentHash = hasContent && (bodyChanged || !article.contentHash)
      ? hashArticleContent({ ...article, canonicalUrl, bodyHtml, summaryHtml })
      : article.contentHash;

    await ctx.db.patch(articleId, {
      ...clearLegacyArticleBodyFields,
      canonicalUrl,
      contentHash,
      feedFolder: undefined,
      ...queryPatch
    });

    return metadata;
  }
});

export const backfillBodiesAndStats = internalAction({
  args: {},
  returns: v.object({
    migratedArticles: v.number(),
    stats: v.union(statsValidator, v.null()),
    unpatchableArticles: v.number()
  }),
  handler: async (ctx) => {
    const stats = emptyStoredStats();
    const dailyFeedCounts: Record<string, number> = {};
    let unpatchableArticles = 0;

    for await (const articleIds of articleIdPages(ctx)) {
      for (const articleId of articleIds) {
        const article = await ctx.runMutation(internal.migration.backfillArticle, { articleId });
        if (!article) {
          continue;
        }
        if (!article.indexed) {
          unpatchableArticles += 1;
          continue;
        }
        const { feedGroup, isSaved, publishedDigestDate, sourceType } = article;
        stats.all += 1;
        if (isSaved) {
          stats.saved += 1;
        }
        if (sourceType === "manual") {
          stats.manual += 1;
        } else {
          stats.feedGroups[feedGroup] = (stats.feedGroups[feedGroup] || 0) + 1;
          dailyFeedCounts[publishedDigestDate] = (dailyFeedCounts[publishedDigestDate] || 0) + 1;
        }
      }
    }

    const rebuiltStats = unpatchableArticles === 0 ? stats : null;
    if (rebuiltStats) {
      await ctx.runMutation(internal.reader.replaceStats, { dailyFeedCounts, stats: rebuiltStats });
    }

    return {
      migratedArticles: stats.all,
      stats: rebuiltStats,
      unpatchableArticles
    };
  }
});
