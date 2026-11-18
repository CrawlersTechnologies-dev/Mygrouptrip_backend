import { JWT } from 'google-auth-library';

export interface GscQueryPerformance {
  query: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export interface GscPagePerformance {
  page: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export interface GscSearchResult {
  configured: boolean;
  message?: string;
  error?: string;
  totals?: {
    clicks: number;
    impressions: number;
    ctr: number;
    averagePosition: number;
  };
  queries?: GscQueryPerformance[];
  pages?: GscPagePerformance[];
  opportunityKeywords?: GscQueryPerformance[];
}

/**
 * Service to retrieve aggregated search performance metrics from Google Search Console API.
 * Uses server-side service account credentials. NEVER exposes private keys to frontend.
 */
export async function getSearchConsoleAnalytics(startDate?: string, endDate?: string): Promise<GscSearchResult> {
  const serviceAccountEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const privateKey = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY?.replace(/\\n/g, '\n');
  const siteUrl = process.env.GOOGLE_SEARCH_CONSOLE_SITE_URL || 'https://www.mygrouptrip.in';

  if (!serviceAccountEmail || !privateKey) {
    return {
      configured: false,
      message: 'Google Search Console is not configured. Add GOOGLE_SERVICE_ACCOUNT_EMAIL and GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY to backend environment variables.',
      totals: { clicks: 0, impressions: 0, ctr: 0, averagePosition: 0 },
      queries: [],
      pages: [],
      opportunityKeywords: [],
    };
  }

  try {
    const authClient = new JWT({
      email: serviceAccountEmail,
      key: privateKey,
      scopes: ['https://www.googleapis.com/auth/webmasters.readonly'],
    });

    const tokens = await authClient.authorize();
    const accessToken = tokens.access_token;

    if (!accessToken) {
      throw new Error('Failed to acquire OAuth access token for Search Console');
    }

    const end = endDate || new Date().toISOString().split('T')[0];
    const start = startDate || new Date(Date.now() - 28 * 86400000).toISOString().split('T')[0];

    // Query 1: Top Search Queries
    const queryPayload = {
      startDate: start,
      endDate: end,
      dimensions: ['query'],
      rowLimit: 100,
    };

    const queryRes = await fetch(
      `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(queryPayload),
      }
    );

    if (!queryRes.ok) {
      const errText = await queryRes.text();
      return {
        configured: true,
        error: `Search Console API error: ${queryRes.status} — ${errText}`,
        totals: { clicks: 0, impressions: 0, ctr: 0, averagePosition: 0 },
        queries: [],
        pages: [],
        opportunityKeywords: [],
      };
    }

    const queryData = (await queryRes.json()) as {
      rows?: Array<{ keys: string[]; clicks: number; impressions: number; ctr: number; position: number }>;
    };

    const queries: GscQueryPerformance[] = (queryData.rows || []).map((row) => ({
      query: row.keys[0] || '',
      clicks: row.clicks || 0,
      impressions: row.impressions || 0,
      ctr: Number((row.ctr * 100).toFixed(2)),
      position: Number((row.position || 0).toFixed(1)),
    }));

    // Query 2: Top Landing Pages
    const pagePayload = {
      startDate: start,
      endDate: end,
      dimensions: ['page'],
      rowLimit: 50,
    };

    const pageRes = await fetch(
      `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(pagePayload),
      }
    );

    const pageData = pageRes.ok
      ? ((await pageRes.json()) as {
        rows?: Array<{ keys: string[]; clicks: number; impressions: number; ctr: number; position: number }>;
      })
      : { rows: [] };

    const pages: GscPagePerformance[] = (pageData.rows || []).map((row) => ({
      page: row.keys[0] || '',
      clicks: row.clicks || 0,
      impressions: row.impressions || 0,
      ctr: Number((row.ctr * 100).toFixed(2)),
      position: Number((row.position || 0).toFixed(1)),
    }));

    // Totals & Opportunity Keywords
    const totalClicks = queries.reduce((acc, q) => acc + q.clicks, 0);
    const totalImpressions = queries.reduce((acc, q) => acc + q.impressions, 0);
    const avgCtr = totalImpressions > 0 ? Number(((totalClicks / totalImpressions) * 100).toFixed(2)) : 0;
    const avgPosition =
      queries.length > 0
        ? Number((queries.reduce((acc, q) => acc + q.position, 0) / queries.length).toFixed(1))
        : 0;

    // Opportunity Keywords: High impressions, average position 8-25, CTR < 5%
    const opportunityKeywords = queries.filter(
      (q) => q.impressions >= 50 && q.position >= 5 && q.ctr <= 6
    );

    return {
      configured: true,
      totals: {
        clicks: totalClicks,
        impressions: totalImpressions,
        ctr: avgCtr,
        averagePosition: avgPosition,
      },
      queries,
      pages,
      opportunityKeywords,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      configured: true,
      error: `Failed to fetch Search Console data: ${message}`,
      totals: { clicks: 0, impressions: 0, ctr: 0, averagePosition: 0 },
      queries: [],
      pages: [],
      opportunityKeywords: [],
    };
  }
}
