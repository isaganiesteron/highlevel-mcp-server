/**
 * ============================================================================
 * HIGHLEVEL API CLIENT - Handles all HighLevel REST API interactions
 * ============================================================================
 *
 * Responsibilities:
 * - Construct HTTP requests to HighLevel REST API
 * - Add authentication headers
 * - Handle API responses and errors
 * - Format responses for MCP protocol
 * - Handle rate limiting gracefully
 */

import { resolveLocationId } from './client-resolver';
import { getAccessToken } from './token-manager';
import { formatResponse } from './response-formatter';
import type { HighLevelEnv, ClientContext, HighLevelRequestOptions, ToolResult, BaseToolInput } from './types';

// Default HighLevel API base URL
const DEFAULT_HIGHLEVEL_API_BASE = 'https://services.leadconnectorhq.com';

// HighLevel API version header
const HIGHLEVEL_API_VERSION = '2021-07-28';

/**
 * Gets the HighLevel API base URL from environment or uses default
 */
function getApiBaseUrl(env: HighLevelEnv): string {
	return env.HIGHLEVEL_API_BASE || DEFAULT_HIGHLEVEL_API_BASE;
}

/**
 * Resolves client context (locationId + access token) from tool input
 *
 * @param input - Tool input containing clientName or locationId
 * @param env - Environment variables
 * @returns Client context with resolved IDs and token
 */
export async function resolveClientContext(input: BaseToolInput, env: HighLevelEnv): Promise<ClientContext> {
	// First resolve the location ID
	const locationId = await resolveLocationId(
		{
			clientName: input.clientName,
			locationId: input.locationId,
		},
		env
	);

	// Then get the access token for that location
	const tokenData = await getAccessToken(locationId, env);

	return {
		locationId,
		accessToken: tokenData.accessToken,
		companyId: tokenData.companyId,
		locationName: tokenData.locationName,
	};
}

/**
 * Makes an authenticated request to the HighLevel API
 *
 * @param context - Client context with access token
 * @param options - Request options (method, endpoint, body, query params)
 * @param env - Environment variables
 * @returns Parsed JSON response from HighLevel
 * @throws Error with user-friendly message on failure
 */
export async function makeHighLevelRequest<T = unknown>(context: ClientContext, options: HighLevelRequestOptions, env: HighLevelEnv): Promise<T> {
	const baseUrl = getApiBaseUrl(env);
	let url = `${baseUrl}${options.endpoint}`;

	// Add query parameters if provided
	if (options.queryParams) {
		const params = new URLSearchParams();
		for (const [key, value] of Object.entries(options.queryParams)) {
			if (value !== undefined && value !== null) {
				params.append(key, String(value));
			}
		}
		const queryString = params.toString();
		if (queryString) {
			url += `?${queryString}`;
		}
	}

	const headers: Record<string, string> = {
		Authorization: `Bearer ${context.accessToken}`,
		Version: HIGHLEVEL_API_VERSION,
		'Content-Type': 'application/json',
		'Accept': 'application/json',
	};

	const fetchOptions: RequestInit = {
		method: options.method,
		headers,
	};

	// Add body for POST/PUT requests
	if (options.body && (options.method === 'POST' || options.method === 'PUT')) {
		fetchOptions.body = JSON.stringify(options.body);
	}

	console.log(`HighLevel API ${options.method} ${options.endpoint}`);

	const startTime = Date.now();
	let response: Response;

	try {
		response = await fetch(url, fetchOptions);
	} catch (networkError) {
		console.error('Network error calling HighLevel API:', networkError);
		throw new Error('Unable to connect to HighLevel API. Please check your network connection and try again.');
	}

	const duration = Date.now() - startTime;
	console.log(`HighLevel API response: ${response.status} in ${duration}ms`);

	// Handle various HTTP status codes
	if (!response.ok) {
		await handleApiError(response, context.locationId);
	}

	// Parse and return JSON response
	// Some endpoints return 204 No Content
	if (response.status === 204) {
		return {} as T;
	}

	const responseText = await response.text();
	if (!responseText) {
		return {} as T;
	}

	try {
		return JSON.parse(responseText) as T;
	} catch {
		console.error('Failed to parse HighLevel API response.');
		throw new Error('HighLevel API returned an invalid response format.');
	}
}

/**
 * Handles API errors and throws user-friendly error messages
 */
async function handleApiError(response: Response, locationId: string): Promise<never> {
	let errorBody: string;
	try {
		errorBody = await response.text();
	} catch {
		errorBody = '';
	}

	let errorMessage: string;
	let parsedError: { message?: string; error?: string } = {};

	try {
		parsedError = JSON.parse(errorBody);
	} catch {
		// Not JSON, use raw text
	}

	switch (response.status) {
		case 400:
			errorMessage = parsedError.message || parsedError.error || 'Invalid request parameters. Please check your input and try again.';
			break;

		case 401:
			errorMessage = `Access token invalid or expired for location ${locationId}. The token may need to be refreshed. Please contact your administrator.`;
			break;

		case 403:
			errorMessage = `Insufficient permissions for this operation on location ${locationId}. Your OAuth scope may not include this capability.`;
			break;

		case 404:
			errorMessage = parsedError.message || 'The requested resource was not found. Please verify the ID and try again.';
			break;

		case 422:
			errorMessage = parsedError.message || 'The request data is invalid. Please check the provided values.';
			break;

		case 429:
			// Rate limit - try to extract retry-after
			const retryAfter = response.headers.get('Retry-After');
			if (retryAfter) {
				errorMessage = `HighLevel API rate limit exceeded. Please retry after ${retryAfter} seconds.`;
			} else {
				errorMessage = 'HighLevel API rate limit exceeded. Please wait a moment and try again.';
			}
			break;

		case 500:
		case 502:
		case 503:
		case 504:
			errorMessage = 'HighLevel API is temporarily unavailable. Please try again in a few moments.';
			break;

		default:
			errorMessage = parsedError.message || parsedError.error || `HighLevel API error (${response.status}): ${errorBody.substring(0, 200)}`;
	}

	console.error(`HighLevel API error [${response.status}]:`, errorMessage);
	throw new Error(errorMessage);
}

/**
 * Creates a successful MCP tool result with formatted, human-readable data
 *
 * @param data - The data to include in the response
 * @param endpoint - Optional API endpoint for context-aware formatting
 * @returns Formatted MCP tool result
 */
export function createSuccessResult(data: unknown, endpoint?: string): ToolResult {
	// Use the response formatter if endpoint is provided
	const formattedText = endpoint ? formatResponse(endpoint, data) : formatResponseFallback(data);

	return {
		content: [
			{
				type: 'text',
				text: formattedText,
			},
		],
	};
}

/**
 * Fallback formatter when no endpoint is provided (for utility tools, etc.)
 */
function formatResponseFallback(data: unknown): string {
	if (data === null || data === undefined) {
		return 'Operation completed successfully.';
	}

	if (typeof data === 'string') {
		return data;
	}

	if (typeof data === 'object') {
		const obj = data as Record<string, unknown>;

		// Handle common patterns
		if ('message' in obj && typeof obj.message === 'string') {
			return obj.message;
		}

		if ('success' in obj) {
			return obj.success ? 'Operation completed successfully.' : 'Operation failed.';
		}

		// For objects with a clear structure, provide a summary
		const keys = Object.keys(obj);
		if (keys.length === 0) {
			return 'Operation completed successfully.';
		}

		// Build a readable summary
		const lines: string[] = [];
		for (const key of keys) {
			const value = obj[key];
			if (Array.isArray(value)) {
				lines.push(`${key}: ${value.length} item(s)`);
			} else if (typeof value === 'object' && value !== null) {
				lines.push(`${key}: [object]`);
			} else if (value !== null && value !== undefined) {
				lines.push(`${key}: ${value}`);
			}
		}
		return lines.join('\n');
	}

	return String(data);
}

/**
 * Creates an error MCP tool result
 *
 * @param message - Error message to display
 * @returns Formatted MCP tool result with error flag
 */
export function createErrorResult(message: string): ToolResult {
	return {
		content: [
			{
				type: 'text',
				text: `Error: ${message}`,
			},
		],
		isError: true,
	};
}

/**
 * Pagination configuration for different pagination types
 */
interface PaginationConfig {
	type: 'skip' | 'offset';
	limitParam: string;
	offsetParam: string;
	defaultLimit: number;
	maxLimit: number;
	dataKey?: string; // Key in response that contains the array (e.g., 'contacts', 'opportunities')
}

/**
 * Fetches all pages automatically with rate limiting
 * 
 * @param context - Client context with access token
 * @param baseOptions - Base request options (will be cloned for each page)
 * @param env - Environment variables
 * @param paginationConfig - Pagination configuration
 * @returns Combined response with all items from all pages
 */
export async function fetchAllPages<T extends { meta?: { total?: number; nextPage?: number | null } }>(
	context: ClientContext,
	baseOptions: HighLevelRequestOptions,
	env: HighLevelEnv,
	paginationConfig: PaginationConfig
): Promise<{ data: unknown[]; meta: { total?: number; fetched: number; pages: number } }> {
	const RATE_LIMIT_DELAY_MS = 150; // 150ms delay = ~400 req/min, well below 100 req/min limit
	const maxPages = 1000; // Safety limit
	
	const allItems: unknown[] = [];
	let paginationOffset = 0;
	let hasMore = true;
	let totalItems: number | undefined;
	let pageCount = 0;
	
	try {
		while (hasMore && pageCount < maxPages) {
			// Add delay between requests (except first request)
			if (pageCount > 0) {
				await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_DELAY_MS));
			}
			
			try {
				// Clone base options and add pagination params
				const pageOptions: HighLevelRequestOptions = {
					...baseOptions,
					queryParams: {
						...baseOptions.queryParams,
						[paginationConfig.limitParam]: paginationConfig.defaultLimit,
						[paginationConfig.offsetParam]: paginationOffset,
					},
				};
				
				// Fetch current page
				const pageResponse = await makeHighLevelRequest<T>(context, pageOptions, env);
				
				// Extract items from this page
				let pageItems: unknown[] = [];
				if (paginationConfig.dataKey && pageResponse && typeof pageResponse === 'object') {
					const responseObj = pageResponse as Record<string, unknown>;
					pageItems = (responseObj[paginationConfig.dataKey] as unknown[]) || [];
				} else if (Array.isArray(pageResponse)) {
					pageItems = pageResponse;
				} else if (pageResponse && typeof pageResponse === 'object') {
					// Try common array keys
					const responseObj = pageResponse as Record<string, unknown>;
					for (const key of ['data', 'items', 'results', 'list']) {
						if (Array.isArray(responseObj[key])) {
							pageItems = responseObj[key] as unknown[];
							break;
						}
					}
				}
				
				allItems.push(...pageItems);
				
				// Update total if available
				if (pageResponse.meta?.total !== undefined) {
					totalItems = pageResponse.meta.total;
				}
				
				// Check if there are more pages
				const nextPage = pageResponse.meta?.nextPage;
				hasMore = (nextPage !== undefined && nextPage !== null) || 
					(pageItems.length === paginationConfig.defaultLimit && 
					 (totalItems === undefined || allItems.length < totalItems));
				
				if (hasMore) {
					paginationOffset += paginationConfig.defaultLimit;
					pageCount++;
				}
			} catch (error) {
				// Handle rate limit errors
				if (error instanceof Error && error.message.includes('rate limit')) {
					if (allItems.length > 0) {
						console.warn(`Rate limit hit. Returning ${allItems.length} items fetched so far.`);
						return {
							data: allItems,
							meta: {
								total: totalItems,
								fetched: allItems.length,
								pages: pageCount + 1,
							},
						};
					}
				}
				throw error;
			}
		}
	} catch (error) {
		// If we have some items, return them
		if (allItems.length > 0) {
			throw new Error(
				`Error while fetching all pages: ${error instanceof Error ? error.message : 'Unknown error'}. ` +
				`Successfully fetched ${allItems.length} item(s) before the error occurred.`
			);
		}
		throw error;
	}
	
	if (pageCount >= maxPages) {
		console.warn(`Reached maximum page limit (${maxPages}). There may be more items available.`);
	}
	
	return {
		data: allItems,
		meta: {
			total: totalItems,
			fetched: allItems.length,
			pages: pageCount + 1,
		},
	};
}

/**
 * Helper function for tool handlers to execute HighLevel API calls
 * Wraps the entire flow: resolve client → get token → make request → format result
 *
 * @param input - Tool input with clientName/locationId
 * @param options - HighLevel API request options
 * @param env - Environment variables
 * @returns MCP tool result with human-readable formatted response
 */
export async function executeHighLevelTool(input: BaseToolInput, options: HighLevelRequestOptions, env: HighLevelEnv): Promise<ToolResult> {
	try {
		// Resolve client context (locationId + token)
		const context = await resolveClientContext(input, env);

		// Make the API request
		const response = await makeHighLevelRequest(context, options, env);

		// Return success result with formatted response
		return createSuccessResult(response, options.endpoint);
	} catch (error) {
		// Return error result with human-readable message
		const message = error instanceof Error ? error.message : 'An unexpected error occurred. Please try again.';
		return createErrorResult(message);
	}
}
