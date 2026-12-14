/**
 * ============================================================================
 * TOKEN MANAGER - Handles OAuth token retrieval and caching
 * ============================================================================
 *
 * Responsibilities:
 * - Fetch OAuth access tokens from Supabase locations table
 * - Implement in-memory caching with TTL (default 5 minutes)
 * - Validate tokens exist and are non-empty
 * - Handle token fetch errors gracefully
 *
 * IMPORTANT (2026-08-03, OPERATIONS-10933): this server used to read
 * `locations.access_token` raw and assume "the existing api-server
 * infrastructure" kept it fresh. It doesn't — since the GHL SDK auth
 * migration (late Jun 2026), `refresh-tokens` is companies-only and no
 * longer touches location rows at all (see contractor-scale-os
 * skills/highlevel-mcp/SKILL.md and tasks/THREADS.md TH-022/TH-024 for the
 * full incident, OPERATIONS-10930). That column is only ever fresh if some
 * other consumer happened to refresh it recently — for most locations it is
 * months stale. This is the same bug class, in a separate repo that the
 * original fix never reached (this Worker isn't part of the
 * contractor-scale-os monorepo). Fixed here the same way: refresh inline via
 * GHL's own oauth/token endpoint when the stored token is near/past expiry,
 * using the location's refresh_token, and persist the new pair back.
 */

import { getSupabaseClient } from './supabase';
import type { HighLevelEnv, CachedToken, LocationData } from './types';

// In-memory token cache
const tokenCache = new Map<string, CachedToken>();

// Default cache TTL: 5 minutes
const DEFAULT_TOKEN_CACHE_TTL = 5 * 60 * 1000;

const GHL_OAUTH_TOKEN_URL = 'https://services.leadconnectorhq.com/oauth/token';
const GHL_TOKEN_REFRESH_BUFFER_SEC = 300;

function parseExpiresAt(raw: number | string | null): number | null {
	if (raw == null) return null;
	if (typeof raw === 'number') return Number.isFinite(raw) ? Math.floor(raw) : null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	if (/^\d+$/.test(trimmed)) {
		const n = Number(trimmed);
		return Number.isFinite(n) ? n : null;
	}
	const ms = Date.parse(trimmed);
	return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

function needsRefresh(expiresAtSec: number | null): boolean {
	if (expiresAtSec == null) return true;
	const now = Math.floor(Date.now() / 1000);
	return now >= expiresAtSec - GHL_TOKEN_REFRESH_BUFFER_SEC;
}

/**
 * Exchanges a location's refresh_token for a fresh access_token via GHL's
 * oauth/token endpoint. Mirrors contractor-scale-os's
 * packages/integrations/ghl/legacy-location-token.ts so both places behave
 * identically against the same GHL app credentials.
 */
async function exchangeRefreshToken(
	refreshToken: string,
	env: HighLevelEnv
): Promise<{ access_token: string; refresh_token: string; expires_at: number }> {
	if (!env.GHL_CLIENT_ID || !env.GHL_CLIENT_SECRET) {
		throw new Error(
			'GHL_CLIENT_ID / GHL_CLIENT_SECRET are not configured on this Worker — cannot refresh a stale token. ' +
				'Set them via `wrangler secret put`.'
		);
	}

	const body = new URLSearchParams({
		client_id: env.GHL_CLIENT_ID,
		client_secret: env.GHL_CLIENT_SECRET,
		grant_type: 'refresh_token',
		refresh_token: refreshToken,
	});

	const res = await fetch(GHL_OAUTH_TOKEN_URL, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/x-www-form-urlencoded',
			Accept: 'application/json',
		},
		body,
	});

	const text = await res.text();
	let data: Record<string, unknown> = {};
	try {
		data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
	} catch {
		throw new Error(`GHL oauth/token: non-JSON response (${res.status})`);
	}

	if (!res.ok) {
		const desc = String(data.error_description ?? data.error ?? text).slice(0, 500);
		throw new Error(`GHL token refresh failed: ${res.status} ${desc}`);
	}

	const access = data.access_token;
	if (typeof access !== 'string' || !access.trim()) {
		throw new Error('GHL token refresh: missing access_token in response');
	}

	const newRefresh =
		typeof data.refresh_token === 'string' && data.refresh_token.trim() ? data.refresh_token : refreshToken;
	const expiresIn = typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) ? data.expires_in : 3600;

	return {
		access_token: access.trim(),
		refresh_token: newRefresh,
		expires_at: Math.floor(Date.now() / 1000) + expiresIn,
	};
}

/**
 * Gets the token cache TTL from environment or uses default
 */
function getTokenCacheTTL(env: HighLevelEnv): number {
	if (env.TOKEN_CACHE_TTL) {
		const ttl = parseInt(env.TOKEN_CACHE_TTL, 10);
		if (!isNaN(ttl) && ttl > 0) {
			return ttl;
		}
	}
	return DEFAULT_TOKEN_CACHE_TTL;
}

/**
 * Retrieves an access token for a given location ID
 * Uses caching to minimize Supabase queries
 *
 * @param locationId - The HighLevel location ID
 * @param env - Environment variables
 * @returns Token data including access token and metadata
 * @throws Error if token not found or invalid
 */
export async function getAccessToken(
	locationId: string,
	env: HighLevelEnv
): Promise<{
	accessToken: string;
	companyId: string | null;
	locationName: string | null;
}> {
	// CACHE DISABLED - Always fetch from Supabase
	console.log(`Token cache disabled - fetching from Supabase for location: ${locationId}`);

	// Fetch from Supabase
	const supabase = getSupabaseClient(env);

	const { data, error } = await supabase
		.from('locations')
		.select('location_id, access_token, refresh_token, expires_at, oauth_status, company_id, location_name')
		.eq('location_id', locationId)
		.single();

	if (error) {
		console.error(`Supabase error fetching token for ${locationId}:`, error.message);

		if (error.code === 'PGRST116') {
			// No rows found
			throw new Error(
				`Location "${locationId}" not found in the database.\n\n` +
					'This could mean:\n' +
					'  1. The location ID is incorrect\n' +
					'  2. The HighLevel account has not been connected yet\n' +
					'  3. The OAuth integration needs to be set up\n\n' +
					'Please verify the location ID or use a client name instead.'
			);
		}

		throw new Error(`Unable to retrieve access token for location "${locationId}". Database error: ${error.message}`);
	}

	const location = data as LocationData;
	const locationLabel = location.location_name ? ` (${location.location_name})` : '';

	if (location.oauth_status && location.oauth_status !== 'valid') {
		throw new Error(
			`Location "${locationId}"${locationLabel} has oauth_status="${location.oauth_status}" — this is a real ` +
				'OAuth problem (not a stale-column false alarm), and cannot be minted around. Reconnect this ' +
				'client through the HighLevel OAuth flow.'
		);
	}

	const storedToken = location.access_token ? location.access_token.trim() : '';
	const expiresAtSec = parseExpiresAt(location.expires_at);
	const refreshToken = location.refresh_token ? location.refresh_token.trim() : '';

	// Stored token still fresh enough to use as-is — cheapest path, no extra GHL call.
	if (storedToken && !needsRefresh(expiresAtSec)) {
		console.log(`Access token for location ${locationId} is fresh (expires in ${Math.max(0, (expiresAtSec ?? 0) - Math.floor(Date.now() / 1000))}s), using stored value`);
		return {
			accessToken: storedToken,
			companyId: location.company_id,
			locationName: location.location_name,
		};
	}

	// Stored token is stale/expired/missing — this is the common case for most locations
	// (see the header comment). Mint a fresh one instead of failing closed.
	if (!refreshToken) {
		throw new Error(
			`The access token for location "${locationId}"${locationLabel} is stale and there is no refresh_token ` +
				'to mint a new one. This is a genuine re-auth requirement — reconnect this client through the ' +
				'HighLevel OAuth flow.'
		);
	}

	console.log(`Access token for location ${locationId} is stale — refreshing via GHL oauth/token`);
	const refreshed = await exchangeRefreshToken(refreshToken, env);

	const { error: updateError } = await supabase
		.from('locations')
		.update({
			access_token: refreshed.access_token,
			refresh_token: refreshed.refresh_token,
			expires_at: refreshed.expires_at,
		})
		.eq('location_id', locationId);

	if (updateError) {
		// Non-fatal: we still have a good token for this call, just couldn't persist it.
		console.error(`Failed to persist refreshed token for ${locationId}:`, updateError.message);
	}

	console.log(`Refreshed access token for location ${locationId}`);

	return {
		accessToken: refreshed.access_token,
		companyId: location.company_id,
		locationName: location.location_name,
	};
}

/**
 * Clears the token cache for a specific location or all locations
 * Useful for testing or forcing a refresh
 *
 * @param locationId - Optional location ID to clear, clears all if not provided
 */
export function clearTokenCache(locationId?: string): void {
	if (locationId) {
		tokenCache.delete(locationId);
		console.log(`Token cache cleared for location: ${locationId}`);
	} else {
		tokenCache.clear();
		console.log('Token cache cleared completely');
	}
}

/**
 * Gets cache statistics for monitoring
 */
export function getTokenCacheStats(): {
	size: number;
	entries: Array<{ locationId: string; expiresIn: number }>;
} {
	const now = Date.now();
	const entries: Array<{ locationId: string; expiresIn: number }> = [];

	tokenCache.forEach((value, key) => {
		entries.push({
			locationId: key,
			expiresIn: Math.max(0, Math.round((value.expiresAt - now) / 1000)),
		});
	});

	return {
		size: tokenCache.size,
		entries,
	};
}
