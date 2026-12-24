
/**
 * 5WA Threat Intelligence Engine - Main Entry Point
 *
 * Modes:
 *   BACKFILL: Collect, deduplicate and insert without LLM.
 *   DAILY: Collect, deduplicate, enrich new incidents with LLM and insert.
 */

import 'dotenv/config';

import { createLogger } from './utils/logger.js';
import { collectFromRSS } from './collectors/rss-collector.js';
import { collectFromGoogleNews } from './collectors/google-news-collector.js';
import { collectFromReddit } from './collectors/reddit-collector.js';
import { collectFromLoppList } from './collectors/lopp-list-collector.js';
import { parseIncidents } from './parsers/incident-parser.js';
import { testConnection } from './database/supabase-client.js';

import {
  batchInsertIncidents,
  getIncidentCount,
  deduplicateInMemory,
  filterNewIncidents,
  filterSemanticDuplicates,
} from './database/operations.js';

import { enrichWithLLM } from './llm/classifier.js';
import {
  getLLMConfigWarnings,
  isLLMConfigured,
  loadLLMConfig,
} from './llm/config.js';

const logger = createLogger('main');

type CollectionMode = 'BACKFILL' | 'DAILY';

interface CollectionStats {
  rssArticles: number;
  googleNewsArticles: number;
  redditPosts: number;
  loppEntries: number;
  totalRaw: number;
  totalParsed: number;
  inserted: number;
  skipped: number;
  errors: number;
  durationMs: number;
}

function getCollectionMode(): CollectionMode {
  const mode = (process.env.COLLECTION_MODE || 'DAILY')
    .trim()
    .toUpperCase();

  if (mode !== 'BACKFILL' && mode !== 'DAILY') {
    throw new Error(
      `Invalid COLLECTION_MODE: ${mode}. Use BACKFILL or DAILY.`
    );
  }

  return mode;
}

async function runPipeline(): Promise<CollectionStats> {
  const startTime = Date.now();
  const mode = getCollectionMode();

  const stats: CollectionStats = {
    rssArticles: 0,
    googleNewsArticles: 0,
    redditPosts: 0,
    loppEntries: 0,
    totalRaw: 0,
    totalParsed: 0,
    inserted: 0,
    skipped: 0,
    errors: 0,
    durationMs: 0,
  };

  logger.info('Collection mode selected', { mode });

  // Step 1: Test database connection
  logger.info('Step 1: Testing database connection...');

  const isConnected = await testConnection();

  if (!isConnected) {
    throw new Error(
      'Failed to connect to Supabase. Check SUPABASE_URL and SUPABASE_KEY.'
    );
  }

  const countBefore = await getIncidentCount();

  if (countBefore < 0) {
    throw new Error(
      'Unable to retrieve Supabase incident count. Stopping pipeline.'
    );
  }

  logger.info('Database connected', {
    existingRecords: countBefore,
  });

  // Step 2: Collect from all sources
  logger.info('Step 2: Collecting from all sources...');

  const [
    rssArticles,
    googleNewsArticles,
    redditPosts,
    loppEntries,
  ] = await Promise.all([
    collectFromRSS().catch((err: Error) => {
      logger.error('RSS collection failed', { error: err.message });
      return [];
    }),

    collectFromGoogleNews().catch((err: Error) => {
      logger.error('Google News collection failed', { error: err.message });
      return [];
    }),

    collectFromReddit().catch((err: Error) => {
      logger.error('Reddit collection failed', { error: err.message });
      return [];
    }),

    collectFromLoppList().catch((err: Error) => {
      logger.error('Lopp list collection failed', { error: err.message });
      return [];
    }),
  ]);

  stats.rssArticles = rssArticles.length;
  stats.googleNewsArticles = googleNewsArticles.length;
  stats.redditPosts = redditPosts.length;
  stats.loppEntries = loppEntries.length;

  stats.totalRaw =
    rssArticles.length +
    googleNewsArticles.length +
    redditPosts.length +
    loppEntries.length;

  logger.info('Collection complete', {
    rss: stats.rssArticles,
    googleNews: stats.googleNewsArticles,
    reddit: stats.redditPosts,
    lopp: stats.loppEntries,
    total: stats.totalRaw,
  });

  if (stats.totalRaw === 0) {
    logger.warn('No raw data collected. Pipeline ending early.');
    stats.durationMs = Date.now() - startTime;
    return stats;
  }

  // Step 3: Parse raw data
  logger.info('Step 3: Parsing raw data...');

  const allRawInputs = [
    ...rssArticles,
    ...googleNewsArticles,
    ...redditPosts,
    ...loppEntries,
  ];

  let incidents = parseIncidents(allRawInputs);

  stats.totalParsed = incidents.length;

  logger.info('Parsing complete', {
    parsed: stats.totalParsed,
  });

  if (incidents.length === 0) {
    logger.warn('No incidents parsed. Pipeline ending early.');
    stats.durationMs = Date.now() - startTime;
    return stats;
  }

  // Step 4: Deduplicate BEFORE LLM
  logger.info('Step 4: Deduplicating before LLM...');

  const originalCount = incidents.length;

  // Layer 1: In-memory cross-source dedup
  incidents = deduplicateInMemory(incidents);

  const afterMemoryCount = incidents.length;

  // Layer 2: Exact URL dedup against Supabase
  incidents = await filterNewIncidents(incidents);

  const afterUrlCount = incidents.length;

  // Layer 3: Semantic dedup against recent Supabase records
  incidents = await filterSemanticDuplicates(incidents);

  const afterSemanticCount = incidents.length;

  stats.skipped += originalCount - afterSemanticCount;

  logger.info('Deduplication summary', {
    original: originalCount,
    afterMemoryDedup: afterMemoryCount,
    afterUrlDedup: afterUrlCount,
    afterSemanticDedup: afterSemanticCount,
    skipped: stats.skipped,
  });

  if (incidents.length === 0) {
    logger.info('No new incidents after deduplication.');

    const countAfter = await getIncidentCount();

    if (countAfter < 0) {
      throw new Error('Unable to retrieve final Supabase incident count.');
    }

    stats.durationMs = Date.now() - startTime;

    logger.info('Pipeline complete', {
      ...stats,
      dbCountBefore: countBefore,
      dbCountAfter: countAfter,
      mode,
    });

    return stats;
  }

  // Step 5: LLM enrichment (DAILY only)
  if (mode === 'BACKFILL') {
    logger.info(
      'BACKFILL mode: LLM enrichment skipped. No LLM API calls will be made.',
      { newIncidents: incidents.length }
    );
  } else {
    const llmConfig = loadLLMConfig();

    for (const warning of getLLMConfigWarnings(llmConfig)) {
      logger.warn('LLM configuration warning', { warning });
    }

    if (isLLMConfigured(llmConfig)) {
      logger.info('DAILY mode: Enriching new incidents with LLM...', {
        providerMode: llmConfig.providerMode,
        groqModel: llmConfig.groqModel,
        minConfidence: llmConfig.minConfidence,
      });

      try {
        incidents = await enrichWithLLM(
          incidents,
          undefined,
          { minConfidence: llmConfig.minConfidence }
        );
      } catch (error) {
        logger.warn(
          'LLM enrichment failed; continuing with heuristic data.',
          {
            error: error instanceof Error
              ? error.message
              : String(error),
          }
        );
      }
    } else {
      logger.info('LLM enrichment skipped: no provider configured.');
    }
  }

  // Step 6: Insert already-deduplicated incidents
  logger.info('Step 6: Inserting new incidents into Supabase...', {
    mode,
    count: incidents.length,
  });

  const insertResult = await batchInsertIncidents(
    incidents,
    { skipDedup: true }
  );

  stats.inserted = insertResult.inserted;
  stats.skipped += insertResult.skipped;
  stats.errors = insertResult.errors;

  const countAfter = await getIncidentCount();

  if (countAfter < 0) {
    throw new Error('Unable to retrieve final Supabase incident count.');
  }

  stats.durationMs = Date.now() - startTime;

  logger.info('Pipeline complete', {
    ...stats,
    mode,
    dbCountBefore: countBefore,
    dbCountAfter: countAfter,
    newRecords: countAfter - countBefore,
  });

  return stats;
}

// Entry Point
async function main(): Promise<void> {
  logger.info('========================================');
  logger.info('5WA Threat Intelligence Engine Starting');
  logger.info('========================================');

  try {
    const stats = await runPipeline();

    logger.info('Pipeline Summary', {
      sources: {
        rss: stats.rssArticles,
        googleNews: stats.googleNewsArticles,
        reddit: stats.redditPosts,
        lopp: stats.loppEntries,
      },
      results: {
        totalRaw: stats.totalRaw,
        totalParsed: stats.totalParsed,
        inserted: stats.inserted,
        skipped: stats.skipped,
        errors: stats.errors,
      },
      duration: `${(stats.durationMs / 1000).toFixed(1)}s`,
    });

    if (stats.totalRaw > 0 && stats.inserted === 0 && stats.errors > 0) {
      logger.error('Pipeline completed with errors. No data was stored.');
      process.exit(1);
    }

    process.exit(0);
  } catch (error) {
    logger.error('Pipeline failed with fatal error', {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });

    process.exit(1);
  }
}

main();
