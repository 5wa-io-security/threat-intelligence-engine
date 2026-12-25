/**
 * Supabase client initialization and connection management.
 */

import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('supabase-client');

let client: SupabaseClient | null = null;

/**
 * Wrap fetch to capture gateway diagnostics without logging query strings,
 * credentials, request bodies, or incident data.
 */
const diagnosticFetch: typeof fetch = async (input, init) => {
  const startedAt = Date.now();
  const requestUrl = input instanceof Request ? input.url : String(input);
  const requestMethod = init?.method ?? (input instanceof Request ? input.method : 'GET');
  const pathname = (() => {
    try {
      return new URL(requestUrl).pathname;
    } catch {
      return 'unknown';
    }
  })();

  try {
    const response = await fetch(input, init);
    const durationMs = Date.now() - startedAt;

    if (!response.ok) {
      logger.warn('Supabase HTTP request returned an error response', {
        method: requestMethod,
        path: pathname,
        status: response.status,
        statusText: response.statusText,
        durationMs,
        cfRay: response.headers.get('cf-ray'),
        requestId: response.headers.get('x-request-id'),
        gatewayVersion: response.headers.get('sb-gateway-version'),
      });
    }

    return response;
  } catch (error) {
    logger.error('Supabase HTTP request failed before receiving a response', {
      method: requestMethod,
      path: pathname,
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
      errorName: error instanceof Error ? error.name : undefined,
    });
    throw error;
  }
};

let client: SupabaseClient | null = null;

/**
 * Get or create the Supabase client singleton.
 * Validates that required environment variables are present.
 */
export function getSupabaseClient(): SupabaseClient {
  if (client) return client;

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    const missing = [];
    if (!supabaseUrl) missing.push('SUPABASE_URL');
    if (!supabaseKey) missing.push('SUPABASE_KEY');
    throw new Error(
      `Missing required environment variables: ${missing.join(', ')}. ` +
      'Please set them in your .env file or GitHub Actions secrets.'
    );
  }

  // Log only the project origin; never log API keys or query parameters.
  logger.info('Initializing Supabase client', {
    host: (() => {
      try {
        return new URL(supabaseUrl).host;
      } catch {
        return 'configured';
      }
    })(),
  });

  client = createClient(supabaseUrl, supabaseKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
    global: {
      fetch: diagnosticFetch,
    },
  });

  return client;
}

/**
 * Test the Supabase connection by performing a simple query.
 */
export async function testConnection(): Promise<boolean> {
  try {
    const supabase = getSupabaseClient();
    const { error } = await supabase
      .from('threat_incidents')
      .select('id')
      .limit(1);

    if (error) {
      logger.error('Supabase connection test failed', { error: error.message });
      return false;
    }

    logger.info('Supabase connection test successful');
    return true;
  } catch (err) {
    logger.error('Supabase connection test threw an exception', {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}
