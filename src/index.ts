/**
 * ============================================================================
 * HIGHLEVEL MULTI-ACCOUNT MCP SERVER
 * ============================================================================
 * Enables AI agents to interact with all 32 HighLevel CRM sub-accounts
 * through a unified interface using existing OAuth tokens from Supabase.
 */

import {
	type HighLevelEnv,
	type ToolResult,
	executeHighLevelTool,
	resolveClientContext,
	makeHighLevelRequest,
	createSuccessResult,
	createErrorResult,
	getTokenCacheStats,
	getClientCacheStats,
	fetchAllPages,
} from './lib';

/**
 * ============================================================================
 * CUSTOMIZATION SECTION - Update these values for your MCP server
 * ============================================================================
 */
const CONFIG = {
	serverName: 'highlevel-multi-account-mcp',
	serverVersion: '1.0.2',
	serverDescription: 'HighLevel CRM Multi-Account MCP Server',
	protocolVersion: '2025-03-26', // previously '2024-11-05'
	keepAliveInterval: 30000, // 30 seconds
	// API Key Authentication
	requireApiKey: true, // Set to false to disable API key requirement
	apiKeyHeader: 'X-API-Key' as 'X-API-Key' | 'Authorization', // Header name to check for API key (alternative: 'Authorization')
} as const;

/**
 * ============================================================================
 * TOOL DEFINITIONS - HighLevel CRM API Tools
 * ============================================================================
 * Each tool accepts either clientName or locationId to identify the account.
 * Tools follow the naming convention: category_action-name
 */

interface Tool {
	name: string;
	description: string;
	inputSchema: {
		type: string;
		properties: Record<string, unknown>;
		required: string[];
	};
	handler: (args: Record<string, unknown>, env: HighLevelEnv) => Promise<ToolResult>;
}

// Common input properties for client identification
const CLIENT_IDENTIFIER_PROPERTIES = {
	clientName: {
		type: 'string',
		description: 'Client business name (e.g., "ABC Remodeling"). Looks up the location ID from master_clients table.',
	},
	locationId: {
		type: 'string',
		description: 'HighLevel location ID (e.g., "LN27DIXpeAMiwdjXhDZw"). Use this if you know the exact location ID.',
	},
};

// Helper note for tool descriptions
const CLIENT_ID_NOTE = 'Requires either clientName OR locationId to identify the HighLevel account.';

/**
 * ============================================================================
 * CONTACTS TOOLS (10 tools)
 * ============================================================================
 */

const contactsTools: Tool[] = [
	{
		name: 'contacts_get-contact',
		description: `Fetch contact details by ID. ${CLIENT_ID_NOTE}`,
		inputSchema: {
			type: 'object',
			properties: {
				...CLIENT_IDENTIFIER_PROPERTIES,
				contactId: {
					type: 'string',
					description: 'The contact ID to fetch',
				},
			},
			required: ['contactId'],
		},
		handler: async (args, env) => {
			const contactId = args.contactId as string;
			return executeHighLevelTool(
				{ clientName: args.clientName as string, locationId: args.locationId as string },
				{ method: 'GET', endpoint: `/contacts/${contactId}` },
				env
			);
		},
	},
	{
		name: 'contacts_get-contacts',
		description: `List contacts for a location with optional filtering. Automatically fetches ALL contacts across all pages - no limit needed. ${CLIENT_ID_NOTE}`,
		inputSchema: {
			type: 'object',
			properties: {
				...CLIENT_IDENTIFIER_PROPERTIES,
				query: {
					type: 'string',
					description: 'Search query to filter contacts by name, email, or phone',
				},
			},
			required: [],
		},
		handler: async (args, env) => {
			const context = await resolveClientContext({ clientName: args.clientName as string, locationId: args.locationId as string }, env);
			
			// HighLevel API max is 100 per request - we use this for optimal pagination
			// All pages are automatically fetched, so you get unlimited results
			const limit = 100;
			
			// Rate limit: 150ms delay between requests to stay well within HighLevel's ~100 req/min limit
			// This gives us ~400 requests per minute, well below the typical 100 req/min limit
			const RATE_LIMIT_DELAY_MS = 150;
			
			// Fetch all pages automatically using cursor-based pagination
			// HighLevel API doesn't support 'skip' parameter - uses cursor-based pagination
			const allContacts: unknown[] = [];
			let startAfter: string | undefined = undefined;
			let hasMore = true;
			let totalContacts: number | undefined;
			let pageCount = 0;
			const maxPages = 1000; // Safety limit to prevent infinite loops
			
			try {
				while (hasMore && pageCount < maxPages) {
					// Add delay between requests (except first request) to respect rate limits
					if (pageCount > 0) {
						await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_DELAY_MS));
					}
					
					try {
						// Build query params - HighLevel API doesn't accept 'skip'
						const queryParams: Record<string, string | number | undefined> = {
							locationId: context.locationId,
							limit: limit,
						};
						
						// Add cursor for pagination if we have one (only for subsequent pages)
						if (startAfter) {
							queryParams.startAfter = startAfter;
						}
						
						// Add search query if provided
						if (args.query) {
							queryParams.query = args.query as string;
						}
						
						// Fetch current page
						const pageResponse = await makeHighLevelRequest<{ 
							contacts?: unknown[]; 
							meta?: { 
								total?: number; 
								nextPage?: number | null;
								startAfter?: string;
								startAfterId?: string;
							};
							startAfter?: string;
							startAfterId?: string;
						}>(
							context,
							{
								method: 'GET',
								endpoint: '/contacts/',
								queryParams: queryParams,
							},
							env
						);
						
						// Extract contacts from this page
						const pageContacts = (pageResponse.contacts || []) as unknown[];
						allContacts.push(...pageContacts);
						
						// Update total if available
						if (pageResponse.meta?.total !== undefined) {
							totalContacts = pageResponse.meta.total;
						}
						
						// If we got 0 contacts, we're done
						if (pageContacts.length === 0) {
							hasMore = false;
							break;
						}
						
						// Check if we've fetched all contacts (if total is known)
						if (totalContacts !== undefined && allContacts.length >= totalContacts) {
							hasMore = false;
							break;
						}
						
						// If we got fewer contacts than the limit, we're on the last page
						if (pageContacts.length < limit) {
							hasMore = false;
							break;
						}
						
						// Get cursor for next page - check multiple possible locations in response
						const nextCursor = pageResponse.meta?.startAfter || 
							pageResponse.meta?.startAfterId || 
							pageResponse.startAfter || 
							pageResponse.startAfterId;
						
						// Check if there are more pages
						if (nextCursor) {
							// We have a cursor - use it for next page
							startAfter = nextCursor;
							hasMore = true;
							pageCount++;
						} else {
							// No explicit cursor - try using the last contact's ID as cursor
							const lastContact = pageContacts[pageContacts.length - 1] as { id?: string; _id?: string };
							const lastContactId = lastContact.id || lastContact._id;
							
							if (lastContactId) {
								// Check if this is the same cursor we used before (prevent infinite loop)
								if (startAfter === lastContactId) {
									// We're getting the same page - stop
									hasMore = false;
									break;
								}
								startAfter = lastContactId;
								hasMore = true;
								pageCount++;
							} else {
								// Can't paginate without cursor or contact ID
								hasMore = false;
								break;
							}
						}
					} catch (error) {
						// Handle rate limit errors specifically
						if (error instanceof Error && error.message.includes('rate limit')) {
							// If we have some contacts, return what we have with a warning
							if (allContacts.length > 0) {
								console.warn(`Rate limit hit while fetching contacts. Returning ${allContacts.length} contacts fetched so far.`);
								return createSuccessResult(
									{
										contacts: allContacts,
										meta: {
											total: totalContacts,
											fetched: allContacts.length,
											pages: pageCount + 1,
											partial: true,
										},
									},
									'/contacts/'
								);
							}
						}
						// Re-throw other errors
						throw error;
					}
				}
			} catch (error) {
				// If we have some contacts, return them with an error message
				if (allContacts.length > 0) {
					return createErrorResult(
						`Error while fetching all contacts: ${error instanceof Error ? error.message : 'Unknown error'}. Successfully fetched ${allContacts.length} contact(s) before the error occurred.`
					);
				}
				// Otherwise, return the error
				return createErrorResult(error instanceof Error ? error.message : 'Failed to fetch contacts.');
			}
			
			// If we hit the safety limit, warn the user
			if (pageCount >= maxPages) {
				console.warn(`Reached maximum page limit (${maxPages}). There may be more contacts available.`);
			}
			
			// Combine all contacts into a single response
			const combinedResponse = {
				contacts: allContacts,
				meta: {
					total: totalContacts,
					fetched: allContacts.length,
					pages: pageCount + 1,
				},
			};
			
			// Format and return the combined response
			return createSuccessResult(combinedResponse, '/contacts/');
		},
	},
	// DISABLED: Write operation - uncomment to enable
	// {
	// 	name: 'contacts_create-contact',
	// 	description: `Create a new contact. ${CLIENT_ID_NOTE}`,
	// 	inputSchema: {
	// 		type: 'object',
	// 		properties: {
	// 			...CLIENT_IDENTIFIER_PROPERTIES,
	// 			firstName: { type: 'string', description: 'Contact first name' },
	// 			lastName: { type: 'string', description: 'Contact last name' },
	// 			email: { type: 'string', description: 'Contact email address' },
	// 			phone: { type: 'string', description: 'Contact phone number' },
	// 			tags: {
	// 				type: 'array',
	// 				items: { type: 'string' },
	// 				description: 'Tags to add to the contact',
	// 			},
	// 			source: { type: 'string', description: 'Lead source' },
	// 			customFields: {
	// 				type: 'array',
	// 				items: {
	// 					type: 'object',
	// 					properties: {
	// 						id: { type: 'string' },
	// 						value: { type: 'string' },
	// 					},
	// 				},
	// 				description: 'Custom field values',
	// 			},
	// 		},
	// 		required: [],
	// 	},
	// 	handler: async (args, env) => {
	// 		const context = await resolveClientContext({ clientName: args.clientName as string, locationId: args.locationId as string }, env);
	// 		const body: Record<string, unknown> = {
	// 			locationId: context.locationId,
	// 		};
	// 		if (args.firstName) body.firstName = args.firstName;
	// 		if (args.lastName) body.lastName = args.lastName;
	// 		if (args.email) body.email = args.email;
	// 		if (args.phone) body.phone = args.phone;
	// 		if (args.tags) body.tags = args.tags;
	// 		if (args.source) body.source = args.source;
	// 		if (args.customFields) body.customFields = args.customFields;

	// 		return executeHighLevelTool({ locationId: context.locationId }, { method: 'POST', endpoint: '/contacts/', body }, env);
	// 	},
	// },
	// DISABLED: Write operation - uncomment to enable
	// {
	// 	name: 'contacts_update-contact',
	// 	description: `Update an existing contact. ${CLIENT_ID_NOTE}`,
	// 	inputSchema: {
	// 		type: 'object',
	// 		properties: {
	// 			...CLIENT_IDENTIFIER_PROPERTIES,
	// 			contactId: { type: 'string', description: 'The contact ID to update' },
	// 			firstName: { type: 'string', description: 'Contact first name' },
	// 			lastName: { type: 'string', description: 'Contact last name' },
	// 			email: { type: 'string', description: 'Contact email address' },
	// 			phone: { type: 'string', description: 'Contact phone number' },
	// 			tags: {
	// 				type: 'array',
	// 				items: { type: 'string' },
	// 				description: 'Tags to set on the contact',
	// 			},
	// 			customFields: {
	// 				type: 'array',
	// 				items: {
	// 					type: 'object',
	// 					properties: {
	// 						id: { type: 'string' },
	// 						value: { type: 'string' },
	// 					},
	// 				},
	// 				description: 'Custom field values',
	// 			},
	// 		},
	// 		required: ['contactId'],
	// 	},
	// 	handler: async (args, env) => {
	// 		const contactId = args.contactId as string;
	// 		const body: Record<string, unknown> = {};
	// 		if (args.firstName) body.firstName = args.firstName;
	// 		if (args.lastName) body.lastName = args.lastName;
	// 		if (args.email) body.email = args.email;
	// 		if (args.phone) body.phone = args.phone;
	// 		if (args.tags) body.tags = args.tags;
	// 		if (args.customFields) body.customFields = args.customFields;

	// 		return executeHighLevelTool(
	// 			{ clientName: args.clientName as string, locationId: args.locationId as string },
	// 			{ method: 'PUT', endpoint: `/contacts/${contactId}`, body },
	// 			env
	// 		);
	// 	},
	// },
	// DISABLED: Write operation - uncomment to enable
	// {
	// 	name: 'contacts_upsert-contact',
	// 	description: `Create or update a contact (upsert by email/phone). ${CLIENT_ID_NOTE}`,
	// 	inputSchema: {
	// 		type: 'object',
	// 		properties: {
	// 			...CLIENT_IDENTIFIER_PROPERTIES,
	// 			firstName: { type: 'string', description: 'Contact first name' },
	// 			lastName: { type: 'string', description: 'Contact last name' },
	// 			email: { type: 'string', description: 'Contact email address (used for matching)' },
	// 			phone: { type: 'string', description: 'Contact phone number (used for matching)' },
	// 			tags: {
	// 				type: 'array',
	// 				items: { type: 'string' },
	// 				description: 'Tags to add to the contact',
	// 			},
	// 			source: { type: 'string', description: 'Lead source' },
	// 		},
	// 		required: [],
	// 	},
	// 	handler: async (args, env) => {
	// 		const context = await resolveClientContext({ clientName: args.clientName as string, locationId: args.locationId as string }, env);
	// 		const body: Record<string, unknown> = {
	// 			locationId: context.locationId,
	// 		};
	// 		if (args.firstName) body.firstName = args.firstName;
	// 		if (args.lastName) body.lastName = args.lastName;
	// 		if (args.email) body.email = args.email;
	// 		if (args.phone) body.phone = args.phone;
	// 		if (args.tags) body.tags = args.tags;
	// 		if (args.source) body.source = args.source;

	// 		return executeHighLevelTool({ locationId: context.locationId }, { method: 'POST', endpoint: '/contacts/upsert', body }, env);
	// 	},
	// },
	// DISABLED: Write operation - uncomment to enable
	// {
	// 	name: 'contacts_add-tags',
	// 	description: `Add tags to a contact. ${CLIENT_ID_NOTE}`,
	// 	inputSchema: {
	// 		type: 'object',
	// 		properties: {
	// 			...CLIENT_IDENTIFIER_PROPERTIES,
	// 			contactId: { type: 'string', description: 'The contact ID' },
	// 			tags: {
	// 				type: 'array',
	// 				items: { type: 'string' },
	// 				description: 'Tags to add',
	// 			},
	// 		},
	// 		required: ['contactId', 'tags'],
	// 	},
	// 	handler: async (args, env) => {
	// 		const contactId = args.contactId as string;
	// 		return executeHighLevelTool(
	// 			{ clientName: args.clientName as string, locationId: args.locationId as string },
	// 			{ method: 'POST', endpoint: `/contacts/${contactId}/tags`, body: { tags: args.tags } },
	// 			env
	// 		);
	// 	},
	// },
	// DISABLED: Write operation - uncomment to enable
	// {
	// 	name: 'contacts_remove-tags',
	// 	description: `Remove tags from a contact. ${CLIENT_ID_NOTE}`,
	// 	inputSchema: {
	// 		type: 'object',
	// 		properties: {
	// 			...CLIENT_IDENTIFIER_PROPERTIES,
	// 			contactId: { type: 'string', description: 'The contact ID' },
	// 			tags: {
	// 				type: 'array',
	// 				items: { type: 'string' },
	// 				description: 'Tags to remove',
	// 			},
	// 		},
	// 		required: ['contactId', 'tags'],
	// 	},
	// 	handler: async (args, env) => {
	// 		const contactId = args.contactId as string;
	// 		return executeHighLevelTool(
	// 			{ clientName: args.clientName as string, locationId: args.locationId as string },
	// 			{ method: 'DELETE', endpoint: `/contacts/${contactId}/tags`, body: { tags: args.tags } },
	// 			env
	// 		);
	// 	},
	// },
	{
		name: 'contacts_get-all-tasks',
		description: `Get tasks for a contact. ${CLIENT_ID_NOTE}`,
		inputSchema: {
			type: 'object',
			properties: {
				...CLIENT_IDENTIFIER_PROPERTIES,
				contactId: { type: 'string', description: 'The contact ID' },
			},
			required: ['contactId'],
		},
		handler: async (args, env) => {
			const contactId = args.contactId as string;
			return executeHighLevelTool(
				{ clientName: args.clientName as string, locationId: args.locationId as string },
				{ method: 'GET', endpoint: `/contacts/${contactId}/tasks` },
				env
			);
		},
	},
];

/**
 * ============================================================================
 * CALENDARS TOOLS (4 tools)
 * ============================================================================
 */

async function handleGetCalendars(args: Record<string, unknown>, env: HighLevelEnv): Promise<ToolResult> {
	const context = await resolveClientContext({ clientName: args.clientName as string, locationId: args.locationId as string }, env);
	const queryParams: Record<string, string | boolean | undefined> = {
		locationId: context.locationId,
		groupId: args.groupId as string | undefined,
	};
	if (args.showDrafted !== undefined) {
		queryParams.showDrafted = args.showDrafted as boolean;
	}

	return executeHighLevelTool(
		{ locationId: context.locationId },
		{
			method: 'GET',
			endpoint: '/calendars/',
			queryParams,
		},
		env
	);
}

const getCalendarsInputSchema = {
	type: 'object',
	properties: {
		...CLIENT_IDENTIFIER_PROPERTIES,
		groupId: { type: 'string', description: 'Optional group ID to filter calendars' },
		showDrafted: {
			type: 'boolean',
			description: 'Include drafted/inactive calendars (default: false)',
		},
	},
	required: [] as string[],
};

const calendarsTools: Tool[] = [
	{
		name: 'calendars_get-calendars',
		description: `List all calendars for a location. Returns calendar IDs needed by calendars_get-calendar-events. ${CLIENT_ID_NOTE}`,
		inputSchema: getCalendarsInputSchema,
		handler: handleGetCalendars,
	},
	{
		name: 'get-calendars',
		description: `List all calendars for a HighLevel location. Returns calendar IDs, names, and group IDs. Use before fetching calendar events. ${CLIENT_ID_NOTE}`,
		inputSchema: getCalendarsInputSchema,
		handler: handleGetCalendars,
	},
	{
		name: 'calendars_get-calendar-events',
		description: `Get calendar events for a location within a date range. If calendarId, userId, and groupId are all omitted, automatically discovers all calendars for the location and fetches events from each. ${CLIENT_ID_NOTE}`,
		inputSchema: {
			type: 'object',
			properties: {
				...CLIENT_IDENTIFIER_PROPERTIES,
				startTime: { type: 'string', description: 'Start time in ISO 8601 format (e.g., 2024-01-01T00:00:00Z)' },
				endTime: { type: 'string', description: 'End time in ISO 8601 format' },
				calendarId: { type: 'string', description: 'Optional calendar ID. If omitted (with userId/groupId), events are fetched from all calendars.' },
				userId: { type: 'string', description: 'Optional user ID to filter events' },
				groupId: { type: 'string', description: 'Optional group ID to filter events' },
			},
			required: ['startTime', 'endTime'],
		},
		handler: async (args, env) => {
			const context = await resolveClientContext({ clientName: args.clientName as string, locationId: args.locationId as string }, env);
			const calendarId = args.calendarId as string | undefined;
			const userId = args.userId as string | undefined;
			const groupId = args.groupId as string | undefined;
			const startTime = args.startTime as string;
			const endTime = args.endTime as string;

			if (calendarId || userId || groupId) {
				const queryParams: Record<string, string | undefined> = {
					locationId: context.locationId,
					startTime,
					endTime,
				};

				if (calendarId) queryParams.calendarId = calendarId;
				if (userId) queryParams.userId = userId;
				if (groupId) queryParams.groupId = groupId;

				return executeHighLevelTool(
					{ locationId: context.locationId },
					{
						method: 'GET',
						endpoint: '/calendars/events',
						queryParams,
					},
					env
				);
			}

			// No filter ID provided — discover calendars and fetch events from each
			const RATE_LIMIT_DELAY_MS = 150;
			const calendarsResponse = await makeHighLevelRequest<{ calendars?: { id?: string; name?: string }[] }>(
				context,
				{
					method: 'GET',
					endpoint: '/calendars/',
					queryParams: { locationId: context.locationId },
				},
				env
			);

			const calendars = (calendarsResponse.calendars || []).filter((c) => c.id);
			if (calendars.length === 0) {
				return createErrorResult('No calendars found for this location. Cannot fetch events.');
			}

			const allEvents: unknown[] = [];
			const calendarsQueried: { id: string; name?: string; eventCount: number }[] = [];

			for (let i = 0; i < calendars.length; i++) {
				if (i > 0) {
					await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_DELAY_MS));
				}

				const cal = calendars[i];
				const calId = cal.id!;

				try {
					const pageResponse = await makeHighLevelRequest<{ events?: unknown[] }>(
						context,
						{
							method: 'GET',
							endpoint: '/calendars/events',
							queryParams: {
								locationId: context.locationId,
								startTime,
								endTime,
								calendarId: calId,
							},
						},
						env
					);

					const events = pageResponse.events || [];
					allEvents.push(...events);
					calendarsQueried.push({ id: calId, name: cal.name, eventCount: events.length });
				} catch (error) {
					if (allEvents.length > 0) {
						return createErrorResult(
							`Error fetching events for calendar "${cal.name || calId}": ${error instanceof Error ? error.message : 'Unknown error'}. Successfully fetched ${allEvents.length} event(s) before the error.`
						);
					}
					throw error;
				}
			}

			return createSuccessResult(
				{
					events: allEvents,
					meta: {
						fetched: allEvents.length,
						calendarsQueried,
						autoDiscovered: true,
					},
				},
				'/calendars/events'
			);
		},
	},
	{
		name: 'calendars_get-appointment-notes',
		description: `Get notes for a specific appointment. ${CLIENT_ID_NOTE}`,
		inputSchema: {
			type: 'object',
			properties: {
				...CLIENT_IDENTIFIER_PROPERTIES,
				appointmentId: { type: 'string', description: 'The appointment ID' },
			},
			required: ['appointmentId'],
		},
		handler: async (args, env) => {
			const appointmentId = args.appointmentId as string;
			return executeHighLevelTool(
				{ clientName: args.clientName as string, locationId: args.locationId as string },
				{ method: 'GET', endpoint: `/calendars/appointments/${appointmentId}/notes` },
				env
			);
		},
	},
];

/**
 * ============================================================================
 * CONVERSATIONS TOOLS (3 tools)
 * ============================================================================
 */

const conversationsTools: Tool[] = [
	{
		name: 'conversations_search-conversation',
		description: `Search and filter conversations. Automatically fetches ALL conversations across all pages. ${CLIENT_ID_NOTE}`,
		inputSchema: {
			type: 'object',
			properties: {
				...CLIENT_IDENTIFIER_PROPERTIES,
				contactId: { type: 'string', description: 'Filter by contact ID' },
				assignedTo: { type: 'string', description: 'Filter by assigned user ID' },
				status: {
					type: 'string',
					enum: ['all', 'read', 'unread', 'starred'],
					description: 'Filter by conversation status (default: all)',
				},
			},
			required: [],
		},
		handler: async (args, env) => {
			const context = await resolveClientContext({ clientName: args.clientName as string, locationId: args.locationId as string }, env);
			const limit = 100; // Use max limit for pagination
			const RATE_LIMIT_DELAY_MS = 150;
			const allConversations: unknown[] = [];
			let startAfter: string | undefined = undefined;
			let hasMore = true;
			let totalConversations: number | undefined;
			let pageCount = 0;
			const maxPages = 1000;
			
			try {
				while (hasMore && pageCount < maxPages) {
					if (pageCount > 0) {
						await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_DELAY_MS));
					}
					
					try {
						const queryParams: Record<string, string | number | undefined> = {
							locationId: context.locationId,
							contactId: args.contactId as string,
							assignedTo: args.assignedTo as string,
							status: (args.status as string) || 'all',
							limit: limit,
						};

						if (startAfter) {
							queryParams.startAfter = startAfter;
						}

						const pageResponse = await makeHighLevelRequest<{ 
							conversations?: unknown[]; 
							meta?: { 
								total?: number; 
								nextPage?: number | null;
								startAfter?: string;
								startAfterId?: string;
							} 
						}>(
							context,
							{
								method: 'GET',
								endpoint: '/conversations/search',
								queryParams: queryParams,
							},
							env
						);
						
						const pageConversations = Array.isArray(pageResponse.conversations) ? pageResponse.conversations : [];
						
						if (pageConversations.length === 0) {
							hasMore = false;
							break;
						}

						allConversations.push(...pageConversations);
						
						if (pageResponse.meta?.total !== undefined) {
							totalConversations = pageResponse.meta.total;
						}
						
						if (totalConversations !== undefined && allConversations.length >= totalConversations) {
							hasMore = false;
							break;
						}

						if (pageConversations.length < limit) {
							hasMore = false;
							break;
						}

						const nextCursor = pageResponse.meta?.startAfter || pageResponse.meta?.startAfterId;
						
						if (nextCursor) {
							startAfter = nextCursor;
							hasMore = true;
							pageCount++;
						} else {
							const lastConv = pageConversations[pageConversations.length - 1] as { id?: string; _id?: string };
							const lastConvId = lastConv.id || lastConv._id;
							
							if (lastConvId) {
								if (startAfter === lastConvId) {
									hasMore = false;
									break;
								}
								startAfter = lastConvId;
								hasMore = true;
								pageCount++;
							} else {
								hasMore = false;
								break;
							}
						}
					} catch (error) {
						if (error instanceof Error && error.message.includes('rate limit') && allConversations.length > 0) {
							return createSuccessResult({ conversations: allConversations, meta: { total: totalConversations, fetched: allConversations.length, pages: pageCount + 1 } }, '/conversations/search');
						}
						throw error;
					}
				}
			} catch (error) {
				if (allConversations.length > 0) {
					return createErrorResult(`Error: ${error instanceof Error ? error.message : 'Unknown error'}. Fetched ${allConversations.length} conversation(s) before error.`);
				}
				return createErrorResult(error instanceof Error ? error.message : 'Failed to fetch conversations.');
			}
			
			return createSuccessResult({ conversations: allConversations, meta: { total: totalConversations, fetched: allConversations.length, pages: pageCount + 1 } }, '/conversations/search');
		},
	},
	{
		name: 'conversations_get-messages',
		description: `Get messages from a conversation. Automatically fetches ALL messages across all pages. ${CLIENT_ID_NOTE}`,
		inputSchema: {
			type: 'object',
			properties: {
				...CLIENT_IDENTIFIER_PROPERTIES,
				conversationId: { type: 'string', description: 'The conversation ID' },
			},
			required: ['conversationId'],
		},
		handler: async (args, env) => {
			const conversationId = args.conversationId as string;
			const context = await resolveClientContext({ clientName: args.clientName as string, locationId: args.locationId as string }, env);
			const limit = 100;
			const RATE_LIMIT_DELAY_MS = 150;
			const allMessages: unknown[] = [];
			let lastMessageId: string | undefined = undefined;
			const seenMessageIds = new Set<string>();
			let hasMore = true;
			let pageCount = 0;
			const maxPages = 1000;
			
			try {
				while (hasMore && pageCount < maxPages) {
					if (pageCount > 0) {
						await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_DELAY_MS));
					}
					
					try {
						const queryParams: Record<string, string | number | undefined> = { 
							locationId: context.locationId,
							limit: limit 
						};
						if (lastMessageId) {
							queryParams.lastMessageId = lastMessageId;
						}

						const pageResponse = await makeHighLevelRequest<{ 
							messages?: unknown[] | { messages?: unknown[]; lastMessageId?: string; nextPage?: boolean };
							data?: unknown[];
							meta?: { 
								nextPage?: number | null;
								startAfter?: string;
								startAfterId?: string;
							} 
						}>(
							context,
							{
								method: 'GET',
								endpoint: `/conversations/${conversationId}/messages`,
								queryParams: queryParams,
							},
							env
						);
						
						// Refined message extraction to handle multiple possible structures
						let pageMessages: unknown[] = [];
						if (Array.isArray(pageResponse.messages)) {
							pageMessages = pageResponse.messages;
						} else if (pageResponse.messages && typeof pageResponse.messages === 'object') {
							const nested = (pageResponse.messages as Record<string, unknown>).messages;
							if (Array.isArray(nested)) {
								pageMessages = nested;
							}
						} else if (Array.isArray(pageResponse.data)) {
							pageMessages = pageResponse.data;
						} else if (pageResponse.data && typeof pageResponse.data === 'object') {
							const nested = (pageResponse.data as Record<string, unknown>).messages;
							if (Array.isArray(nested)) {
								pageMessages = nested;
							}
						}
						
						if (pageMessages.length === 0) {
							hasMore = false;
							break;
						}

						for (const message of pageMessages) {
							const item = message as { id?: string; _id?: string };
							const id = item.id || item._id;
							if (id && seenMessageIds.has(id)) throw new Error('HighLevel repeated a message page; complete history cannot be verified.');
							if (id) seenMessageIds.add(id);
						}
						allMessages.push(...pageMessages);
						
						const messagePage = !Array.isArray(pageResponse.messages) ? pageResponse.messages : undefined;
						if (messagePage?.nextPage === false || (messagePage?.nextPage !== true && pageMessages.length < limit)) {
							hasMore = false;
							break;
						}

						const nextCursor = messagePage?.lastMessageId || pageResponse.meta?.startAfter || pageResponse.meta?.startAfterId;
						
						if (nextCursor) {
							lastMessageId = nextCursor;
							hasMore = true;
							pageCount++;
						} else {
							const lastMsg = pageMessages[pageMessages.length - 1] as { id?: string; _id?: string };
							const lastMsgId = lastMsg.id || lastMsg._id;
							
							if (lastMsgId) {
								if (lastMessageId === lastMsgId) {
									hasMore = false;
									break;
								}
								lastMessageId = lastMsgId;
								hasMore = true;
								pageCount++;
							} else {
								hasMore = false;
								break;
							}
						}
					} catch (error) {
						if (error instanceof Error && error.message.includes('rate limit') && allMessages.length > 0) {
							return createSuccessResult({ messages: allMessages, meta: { fetched: allMessages.length, pages: pageCount + 1 } }, `/conversations/${conversationId}/messages`);
						}
						throw error;
					}
				}
				if (hasMore) throw new Error('HighLevel message page limit reached; complete history cannot be verified.');
			} catch (error) {
				if (allMessages.length > 0) {
					return createErrorResult(`Error: ${error instanceof Error ? error.message : 'Unknown error'}. Fetched ${allMessages.length} message(s) before error.`);
				}
				return createErrorResult(error instanceof Error ? error.message : 'Failed to fetch messages.');
			}
			
			return createSuccessResult({ messages: allMessages, meta: { fetched: allMessages.length, pages: pageCount + 1 } }, `/conversations/${conversationId}/messages`);
		},
	},
	// DISABLED: Write operation - uncomment to enable
	// {
	// 	name: 'conversations_send-a-new-message',
	// 	description: `Send a new SMS, Email, or WhatsApp message to a contact. ${CLIENT_ID_NOTE}`,
	// 	inputSchema: {
	// 		type: 'object',
	// 		properties: {
	// 			...CLIENT_IDENTIFIER_PROPERTIES,
	// 			contactId: { type: 'string', description: 'The contact ID to message' },
	// 			type: {
	// 				type: 'string',
	// 				enum: ['SMS', 'Email', 'WhatsApp', 'GMB', 'FB', 'IG'],
	// 				description: 'Message type/channel',
	// 			},
	// 			message: { type: 'string', description: 'Message content (for SMS/WhatsApp)' },
	// 			subject: { type: 'string', description: 'Email subject (for Email type)' },
	// 			html: { type: 'string', description: 'HTML body (for Email type)' },
	// 		},
	// 		required: ['contactId', 'type'],
	// 	},
	// 	handler: async (args, env) => {
	// 		const context = await resolveClientContext({ clientName: args.clientName as string, locationId: args.locationId as string }, env);
	// 		const body: Record<string, unknown> = {
	// 			type: args.type,
	// 			contactId: args.contactId,
	// 		};
	// 		if (args.message) body.message = args.message;
	// 		if (args.subject) body.subject = args.subject;
	// 		if (args.html) body.html = args.html;

	// 		return executeHighLevelTool({ locationId: context.locationId }, { method: 'POST', endpoint: '/conversations/messages', body }, env);
	// 	},
	// },
];

/**
 * ============================================================================
 * OPPORTUNITIES TOOLS (4 tools)
 * ============================================================================
 */

const opportunitiesTools: Tool[] = [
	{
		name: 'opportunities_search-opportunity',
		description: `Search opportunities by criteria. Automatically fetches ALL opportunities across all pages. ${CLIENT_ID_NOTE}`,
		inputSchema: {
			type: 'object',
			properties: {
				...CLIENT_IDENTIFIER_PROPERTIES,
				pipelineId: { type: 'string', description: 'Filter by pipeline ID' },
				stageId: { type: 'string', description: 'Filter by stage ID' },
				status: {
					type: 'string',
					enum: ['open', 'won', 'lost', 'abandoned', 'all'],
					description: 'Filter by opportunity status',
				},
				assignedTo: { type: 'string', description: 'Filter by assigned user ID' },
				contactId: { type: 'string', description: 'Filter by contact ID' },
				query: { type: 'string', description: 'Search query' },
			},
			required: [],
		},
		handler: async (args, env) => {
			const context = await resolveClientContext({ clientName: args.clientName as string, locationId: args.locationId as string }, env);
			const limit = 100;
			const RATE_LIMIT_DELAY_MS = 150;
			const allOpportunities: unknown[] = [];
			let startAfter: string | undefined = undefined;
			let hasMore = true;
			let totalOpportunities: number | undefined;
			let pageCount = 0;
			const maxPages = 1000;
			
			try {
				while (hasMore && pageCount < maxPages) {
					if (pageCount > 0) {
						await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_DELAY_MS));
					}
					
					try {
						const queryParams: Record<string, string | number | undefined> = {
							location_id: context.locationId,
							pipeline_id: args.pipelineId as string,
							stage_id: args.stageId as string,
							status: args.status as string,
							assigned_to: args.assignedTo as string,
							contact_id: args.contactId as string,
							q: args.query as string,
							limit: limit,
						};

						if (startAfter) {
							queryParams.startAfter = startAfter;
						}

						const pageResponse = await makeHighLevelRequest<{ 
							opportunities?: unknown[]; 
							meta?: { 
								total?: number; 
								nextPage?: number | null;
								startAfter?: string;
								startAfterId?: string;
							} 
						}>(
							context,
							{
								method: 'GET',
								endpoint: '/opportunities/search',
								queryParams: queryParams,
							},
							env
						);
						
						const pageOpportunities = Array.isArray(pageResponse.opportunities) ? pageResponse.opportunities : [];
						
						if (pageOpportunities.length === 0) {
							hasMore = false;
							break;
						}

						allOpportunities.push(...pageOpportunities);
						
						if (pageResponse.meta?.total !== undefined) {
							totalOpportunities = pageResponse.meta.total;
						}
						
						if (totalOpportunities !== undefined && allOpportunities.length >= totalOpportunities) {
							hasMore = false;
							break;
						}

						if (pageOpportunities.length < limit) {
							hasMore = false;
							break;
						}

						const nextCursor = pageResponse.meta?.startAfter || pageResponse.meta?.startAfterId;
						
						if (nextCursor) {
							startAfter = nextCursor;
							hasMore = true;
							pageCount++;
						} else {
							const lastOpp = pageOpportunities[pageOpportunities.length - 1] as { id?: string; _id?: string };
							const lastOppId = lastOpp.id || lastOpp._id;
							
							if (lastOppId) {
								if (startAfter === lastOppId) {
									hasMore = false;
									break;
								}
								startAfter = lastOppId;
								hasMore = true;
								pageCount++;
							} else {
								hasMore = false;
								break;
							}
						}
					} catch (error) {
						if (error instanceof Error && error.message.includes('rate limit') && allOpportunities.length > 0) {
							return createSuccessResult({ opportunities: allOpportunities, meta: { total: totalOpportunities, fetched: allOpportunities.length, pages: pageCount + 1 } }, '/opportunities/search');
						}
						throw error;
					}
				}
			} catch (error) {
				if (allOpportunities.length > 0) {
					return createErrorResult(`Error: ${error instanceof Error ? error.message : 'Unknown error'}. Fetched ${allOpportunities.length} opportunity(ies) before error.`);
				}
				return createErrorResult(error instanceof Error ? error.message : 'Failed to fetch opportunities.');
			}
			
			return createSuccessResult({ opportunities: allOpportunities, meta: { total: totalOpportunities, fetched: allOpportunities.length, pages: pageCount + 1 } }, '/opportunities/search');
		},
	},
	{
		name: 'opportunities_get-opportunity',
		description: `Get opportunity details by ID. ${CLIENT_ID_NOTE}`,
		inputSchema: {
			type: 'object',
			properties: {
				...CLIENT_IDENTIFIER_PROPERTIES,
				opportunityId: { type: 'string', description: 'The opportunity ID' },
			},
			required: ['opportunityId'],
		},
		handler: async (args, env) => {
			const opportunityId = args.opportunityId as string;
			return executeHighLevelTool(
				{ clientName: args.clientName as string, locationId: args.locationId as string },
				{ method: 'GET', endpoint: `/opportunities/${opportunityId}` },
				env
			);
		},
	},
	// DISABLED: Write operation - uncomment to enable
	// {
	// 	name: 'opportunities_update-opportunity',
	// 	description: `Update an existing opportunity. ${CLIENT_ID_NOTE}`,
	// 	inputSchema: {
	// 		type: 'object',
	// 		properties: {
	// 			...CLIENT_IDENTIFIER_PROPERTIES,
	// 			opportunityId: { type: 'string', description: 'The opportunity ID' },
	// 			name: { type: 'string', description: 'Opportunity name' },
	// 			status: {
	// 				type: 'string',
	// 				enum: ['open', 'won', 'lost', 'abandoned'],
	// 				description: 'Opportunity status',
	// 			},
	// 			stageId: { type: 'string', description: 'Pipeline stage ID' },
	// 			monetaryValue: { type: 'number', description: 'Deal value' },
	// 			assignedTo: { type: 'string', description: 'User ID to assign' },
	// 		},
	// 		required: ['opportunityId'],
	// 	},
	// 	handler: async (args, env) => {
	// 		const opportunityId = args.opportunityId as string;
	// 		const body: Record<string, unknown> = {};
	// 		if (args.name) body.name = args.name;
	// 		if (args.status) body.status = args.status;
	// 		if (args.stageId) body.pipelineStageId = args.stageId;
	// 		if (args.monetaryValue !== undefined) body.monetaryValue = args.monetaryValue;
	// 		if (args.assignedTo) body.assignedTo = args.assignedTo;

	// 		return executeHighLevelTool(
	// 			{ clientName: args.clientName as string, locationId: args.locationId as string },
	// 			{ method: 'PUT', endpoint: `/opportunities/${opportunityId}`, body },
	// 			env
	// 		);
	// 	},
	// },
	{
		name: 'opportunities_get-pipelines',
		description: `Get all pipelines for a location. ${CLIENT_ID_NOTE}`,
		inputSchema: {
			type: 'object',
			properties: {
				...CLIENT_IDENTIFIER_PROPERTIES,
			},
			required: [],
		},
		handler: async (args, env) => {
			const context = await resolveClientContext({ clientName: args.clientName as string, locationId: args.locationId as string }, env);
			return executeHighLevelTool(
				{ locationId: context.locationId },
				{
					method: 'GET',
					endpoint: '/opportunities/pipelines',
					queryParams: { locationId: context.locationId },
				},
				env
			);
		},
	},
];

/**
 * ============================================================================
 * LOCATIONS TOOLS (2 tools)
 * ============================================================================
 */

const locationsTools: Tool[] = [
	{
		name: 'locations_get-location',
		description: `Get location/sub-account details. ${CLIENT_ID_NOTE}`,
		inputSchema: {
			type: 'object',
			properties: {
				...CLIENT_IDENTIFIER_PROPERTIES,
			},
			required: [],
		},
		handler: async (args, env) => {
			const context = await resolveClientContext({ clientName: args.clientName as string, locationId: args.locationId as string }, env);
			return executeHighLevelTool({ locationId: context.locationId }, { method: 'GET', endpoint: `/locations/${context.locationId}` }, env);
		},
	},
	{
		name: 'locations_get-custom-fields',
		description: `Get custom field definitions for a location. ${CLIENT_ID_NOTE}`,
		inputSchema: {
			type: 'object',
			properties: {
				...CLIENT_IDENTIFIER_PROPERTIES,
			},
			required: [],
		},
		handler: async (args, env) => {
			const context = await resolveClientContext({ clientName: args.clientName as string, locationId: args.locationId as string }, env);
			return executeHighLevelTool({ locationId: context.locationId }, { method: 'GET', endpoint: `/locations/${context.locationId}/customFields` }, env);
		},
	},
];

/**
 * ============================================================================
 * PAYMENTS TOOLS (2 tools)
 * ============================================================================
 */

const paymentsTools: Tool[] = [
	{
		name: 'payments_get-order-by-id',
		description: `Get payment order details by ID. ${CLIENT_ID_NOTE}`,
		inputSchema: {
			type: 'object',
			properties: {
				...CLIENT_IDENTIFIER_PROPERTIES,
				orderId: { type: 'string', description: 'The order ID' },
			},
			required: ['orderId'],
		},
		handler: async (args, env) => {
			const orderId = args.orderId as string;
			const context = await resolveClientContext({ clientName: args.clientName as string, locationId: args.locationId as string }, env);
			return executeHighLevelTool(
				{ locationId: context.locationId },
				{
					method: 'GET',
					endpoint: `/payments/orders/${orderId}`,
					queryParams: { altId: context.locationId, altType: 'location' },
				},
				env
			);
		},
	},
	{
		name: 'payments_list-transactions',
		description: `List payment transactions. Automatically fetches ALL transactions across all pages. ${CLIENT_ID_NOTE}`,
		inputSchema: {
			type: 'object',
			properties: {
				...CLIENT_IDENTIFIER_PROPERTIES,
				startAt: { type: 'string', description: 'Start date in ISO format' },
				endAt: { type: 'string', description: 'End date in ISO format' },
			},
			required: [],
		},
		handler: async (args, env) => {
			const context = await resolveClientContext({ clientName: args.clientName as string, locationId: args.locationId as string }, env);
			const limit = 100;
			const RATE_LIMIT_DELAY_MS = 150;
			const allTransactions: unknown[] = [];
			let startAfter: string | undefined = undefined;
			let hasMore = true;
			let totalTransactions: number | undefined;
			let pageCount = 0;
			const maxPages = 1000;
			
			try {
				while (hasMore && pageCount < maxPages) {
					if (pageCount > 0) {
						await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_DELAY_MS));
					}
					
					try {
						const queryParams: Record<string, string | number | undefined> = {
							altId: context.locationId,
							altType: 'location',
							startAt: args.startAt as string,
							endAt: args.endAt as string,
							limit: limit,
						};

						if (startAfter) {
							queryParams.startAfter = startAfter;
						}

						const pageResponse = await makeHighLevelRequest<{ 
							transactions?: unknown[]; 
							data?: unknown[]; 
							meta?: { 
								total?: number; 
								nextPage?: number | null;
								startAfter?: string;
								startAfterId?: string;
							} 
						}>(
							context,
							{
								method: 'GET',
								endpoint: '/payments/transactions',
								queryParams: queryParams,
							},
							env
						);
						
						const pageTransactions = Array.isArray(pageResponse.transactions) ? pageResponse.transactions : 
												(Array.isArray(pageResponse.data) ? pageResponse.data : []);
						
						if (pageTransactions.length === 0) {
							hasMore = false;
							break;
						}

						allTransactions.push(...pageTransactions);
						
						if (pageResponse.meta?.total !== undefined) {
							totalTransactions = pageResponse.meta.total;
						}
						
						if (totalTransactions !== undefined && allTransactions.length >= totalTransactions) {
							hasMore = false;
							break;
						}

						if (pageTransactions.length < limit) {
							hasMore = false;
							break;
						}

						const nextCursor = pageResponse.meta?.startAfter || pageResponse.meta?.startAfterId;
						
						if (nextCursor) {
							startAfter = nextCursor;
							hasMore = true;
							pageCount++;
						} else {
							const lastTx = pageTransactions[pageTransactions.length - 1] as { id?: string; _id?: string };
							const lastTxId = lastTx.id || lastTx._id;
							
							if (lastTxId) {
								if (startAfter === lastTxId) {
									hasMore = false;
									break;
								}
								startAfter = lastTxId;
								hasMore = true;
								pageCount++;
							} else {
								hasMore = false;
								break;
							}
						}
					} catch (error) {
						if (error instanceof Error && error.message.includes('rate limit') && allTransactions.length > 0) {
							return createSuccessResult({ transactions: allTransactions, meta: { total: totalTransactions, fetched: allTransactions.length, pages: pageCount + 1 } }, '/payments/transactions');
						}
						throw error;
					}
				}
			} catch (error) {
				if (allTransactions.length > 0) {
					return createErrorResult(`Error: ${error instanceof Error ? error.message : 'Unknown error'}. Fetched ${allTransactions.length} transaction(s) before error.`);
				}
				return createErrorResult(error instanceof Error ? error.message : 'Failed to fetch transactions.');
			}
			
			return createSuccessResult({ transactions: allTransactions, meta: { total: totalTransactions, fetched: allTransactions.length, pages: pageCount + 1 } }, '/payments/transactions');
		},
	},
];

/**
 * ============================================================================
 * BLOGS TOOLS (7 tools)
 * ============================================================================
 */

const blogsTools: Tool[] = [];


/**
 * ============================================================================
 * EMAILS TOOLS (2 tools)
 * ============================================================================
 */

const emailsTools: Tool[] = [];


/**
 * ============================================================================
 * SOCIAL MEDIA TOOLS (6 tools)
 * ============================================================================
 */

const socialMediaTools: Tool[] = [];

/**
 * ============================================================================
 * UTILITY TOOLS (2 tools) - For debugging and cache management
 * ============================================================================
 */

const utilityTools: Tool[] = [
	{
		name: 'cache_get-stats',
		description: 'Get cache statistics for debugging. Shows token and client mapping cache status.',
		inputSchema: {
			type: 'object',
			properties: {},
			required: [],
		},
		handler: async () => {
			const tokenStats = getTokenCacheStats();
			const clientStats = getClientCacheStats();

			// Format cache stats in human-readable format
			const lines: string[] = ['Cache Statistics:'];

			lines.push(`\nToken Cache:`);
			lines.push(`  Cached tokens: ${tokenStats.size}`);
			if (tokenStats.entries.length > 0) {
				tokenStats.entries.forEach((entry) => {
					lines.push(`  - Location ${entry.locationId}: expires in ${entry.expiresIn}s`);
				});
			} else {
				lines.push(`  (empty)`);
			}

			lines.push(`\nClient Mapping Cache:`);
			lines.push(`  Cached mappings: ${clientStats.size}`);
			if (clientStats.entries.length > 0) {
				clientStats.entries.forEach((entry) => {
					lines.push(`  - "${entry.clientName}" -> ${entry.locationId}: expires in ${entry.expiresIn}s`);
				});
			} else {
				lines.push(`  (empty)`);
			}

			return {
				content: [{ type: 'text' as const, text: lines.join('\n') }],
			};
		},
	},
	{
		name: 'list_clients',
		description: 'List all available client names that can be used with the tools.',
		inputSchema: {
			type: 'object',
			properties: {},
			required: [],
		},
		handler: async (_, env) => {
			try {
				const { getSupabaseClient } = await import('./lib/supabase');
				const supabase = getSupabaseClient(env);
				const { data, error } = await supabase.from('master_clients').select('client_name, location_id').order('client_name');

				if (error) {
					return createErrorResult(`Unable to fetch client list. Database error: ${error.message}`);
				}

				const clients = data || [];

				if (clients.length === 0) {
					return {
						content: [
							{
								type: 'text' as const,
								text: 'No clients configured. Add clients to the master_clients table in Supabase to enable client name lookups.',
							},
						],
					};
				}

				// Format client list in human-readable format
				const lines: string[] = [`Available Clients (${clients.length}):`];
				lines.push('');
				clients.forEach((client, index) => {
					lines.push(`${index + 1}. ${client.client_name}`);
					lines.push(`   Location ID: ${client.location_id}`);
				});
				lines.push('');
				lines.push('Use any client name above with the clientName parameter in tool calls.');

				return {
					content: [{ type: 'text' as const, text: lines.join('\n') }],
				};
			} catch (err) {
				return createErrorResult(err instanceof Error ? err.message : 'Unable to retrieve client list. Please try again.');
			}
		},
	},
];

/**
 * ============================================================================
 * COMBINED TOOLS ARRAY - 18 READ-ONLY tools (16 HighLevel + 2 Utility)
 * Note: 12 write/update/delete tools are commented out above for safety.
 * Uncomment them when ready to enable write operations.
 * ============================================================================
 */
const TOOLS: Tool[] = [
	...contactsTools,
	...calendarsTools,
	...conversationsTools,
	...opportunitiesTools,
	...locationsTools,
	...paymentsTools,
	...socialMediaTools,
	...utilityTools,
];

/**
 * ============================================================================
 * FRAMEWORK CODE - You typically don't need to modify below this line
 * ============================================================================
 */

/**
 * ============================================================================
 * API KEY VALIDATION
 * ============================================================================
 */
function validateApiKey(request: Request, env: Env): { valid: boolean; error?: Response } {
	if (!CONFIG.requireApiKey) {
		return { valid: true };
	}

	const apiKey = env.API_KEY;
	if (!apiKey) {
		console.error('API_KEY environment variable is not set');
		return {
			valid: false,
			error: new Response(
				JSON.stringify({
					error: 'Server configuration error: API key not configured',
				}),
				{
					status: 500,
					headers: { 'Content-Type': 'application/json' },
				}
			),
		};
	}

	// Check for API key in header
	let providedKey: string | null = null;

	if (CONFIG.apiKeyHeader === 'Authorization') {
		const authHeader = request.headers.get('Authorization');
		if (authHeader && authHeader.startsWith('Bearer ')) {
			providedKey = authHeader.substring(7);
		} else if (authHeader) {
			providedKey = authHeader; // Allow just the key without Bearer prefix
		}
	} else {
		providedKey = request.headers.get(CONFIG.apiKeyHeader);
	}

	if (!providedKey) {
		return {
			valid: false,
			error: new Response(
				JSON.stringify({
					error: 'API key required',
					message: `Please provide an API key in the ${CONFIG.apiKeyHeader} header`,
				}),
				{
					status: 401,
					headers: { 'Content-Type': 'application/json' },
				}
			),
		};
	}

	if (providedKey !== apiKey) {
		return {
			valid: false,
			error: new Response(
				JSON.stringify({
					error: 'Invalid API key',
				}),
				{
					status: 401,
					headers: { 'Content-Type': 'application/json' },
				}
			),
		};
	}

	return { valid: true };
}

const MCP_SESSION_HEADER = 'Mcp-Session-Id';

/** Structured logging for wrangler tail production debugging */
function logInfo(event: string, details?: Record<string, unknown>): void {
	console.log(JSON.stringify({ level: 'info', event, ...details }));
}

function logError(event: string, error: unknown, details?: Record<string, unknown>): void {
	const errorMessage = error instanceof Error ? error.message : String(error);
	const stack = error instanceof Error ? error.stack : undefined;
	console.error(JSON.stringify({ level: 'error', event, errorMessage, stack, ...details }));
}

// Session interface for SSE connections
interface Session {
	writer: WritableStreamDefaultWriter<Uint8Array>;
	encoder: TextEncoder;
}

// Store active SSE sessions (TypingMind legacy transport)
const sseSessions = new Map<string, Session>();

/** Validate Mcp-Session-Id format (stateless — no in-memory lookup on Workers) */
function isValidMcpSessionId(sessionId: string): boolean {
	return sessionId.length > 0 && sessionId.length <= 128;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		// CORS headers - modify if you need to restrict origins
		const corsHeaders = {
			'Access-Control-Allow-Origin': '*', // Change to specific domain if needed
			'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
			'Access-Control-Allow-Headers': 'Content-Type, Accept, X-API-Key, Authorization, Mcp-Session-Id, MCP-Protocol-Version',
			'Access-Control-Expose-Headers': 'Mcp-Session-Id',
		};

		logInfo('request.received', {
			method: request.method,
			pathname: url.pathname,
			mcpSessionId: request.headers.get(MCP_SESSION_HEADER),
		});

		// Handle CORS preflight
		if (request.method === 'OPTIONS') {
			logInfo('route.matched', { endpoint: 'OPTIONS preflight', method: request.method, pathname: url.pathname });
			return new Response(null, { headers: corsHeaders });
		}

		// Health check endpoint (no API key required)
		if (url.pathname === '/' || url.pathname === '') {
			logInfo('route.matched', { endpoint: 'health', method: request.method, pathname: url.pathname });
			return new Response(
				JSON.stringify({
					name: CONFIG.serverDescription,
					version: CONFIG.serverVersion,
					status: 'running',
					toolCount: TOOLS.length,
					calendarTools: TOOLS.filter((t) => t.name.includes('calendar') || t.name === 'get-calendars').map((t) => t.name),
					endpoints: {
						sse: '/sse',
						mcp: '/mcp',
					},
				}),
				{
					headers: {
						'Content-Type': 'application/json',
						...corsHeaders,
					},
				}
			);
		}

		// Validate API key for all other endpoints (except health check)
		const apiKeyValidation = validateApiKey(request, env);
		if (!apiKeyValidation.valid) {
			const errorText = await apiKeyValidation.error!.text();
			logInfo('auth.failed', {
				method: request.method,
				pathname: url.pathname,
				status: apiKeyValidation.error!.status,
				response: errorText,
			});
			return new Response(errorText, {
				status: apiKeyValidation.error!.status,
				headers: {
					'Content-Type': 'application/json',
					...corsHeaders,
				},
			});
		}

		// SSE endpoint - GET only
		if (url.pathname === '/sse' && request.method === 'GET') {
			logInfo('route.matched', { endpoint: 'sse GET', method: request.method, pathname: url.pathname });
			const { readable, writable } = new TransformStream();
			const writer = writable.getWriter();
			const encoder = new TextEncoder();

			// Generate session ID
			const sessionId: string = crypto.randomUUID().replace(/-/g, '');

			// Store session
			sseSessions.set(sessionId, { writer, encoder });
			logInfo('sse.session.created', { sessionId });

			// Send endpoint immediately
			(async () => {
				try {
					await writer.write(encoder.encode(`event: endpoint\ndata: /sse/message?sessionId=${sessionId}\n\n`));

					// Keep-alive ping
					const keepAlive = setInterval(async () => {
						try {
							await writer.write(encoder.encode(': ping\n\n'));
						} catch {
							clearInterval(keepAlive);
							sseSessions.delete(sessionId);
						}
					}, CONFIG.keepAliveInterval);
				} catch (error) {
					logError('sse.session.error', error, { sessionId });
					sseSessions.delete(sessionId);
				}
			})();

			return new Response(readable, {
				headers: {
					'Content-Type': 'text/event-stream',
					'Cache-Control': 'no-cache',
					Connection: 'keep-alive',
					...corsHeaders,
				},
			});
		}

		// Handle POST to /sse (some clients do this for direct HTTP)
		if (url.pathname === '/sse' && request.method === 'POST') {
			logInfo('route.matched', { endpoint: 'sse POST', method: request.method, pathname: url.pathname });
			// Treat this as a direct message without session
			return handleMessage(request, corsHeaders, null, env, 'sse POST');
		}

		// Messages endpoint with session
		if (url.pathname === '/sse/message' && request.method === 'POST') {
			const sessionId = url.searchParams.get('sessionId');
			logInfo('route.matched', {
				endpoint: 'sse/message POST',
				method: request.method,
				pathname: url.pathname,
				sessionId,
			});

			const session = sseSessions.get(sessionId || '') ?? null;
			return handleMessage(request, corsHeaders, session, env, 'sse/message POST');
		}

		// Streamable HTTP MCP endpoint
		if (url.pathname === '/mcp' && (request.method === 'POST' || request.method === 'DELETE')) {
			logInfo('route.matched', { endpoint: `mcp ${request.method}`, method: request.method, pathname: url.pathname });
			return handleMcpRequest(request, corsHeaders, env);
		}

		logInfo('route.not_found', { method: request.method, pathname: url.pathname });
		return new Response('Not Found', {
			status: 404,
			headers: corsHeaders,
		});
	},
};

/** Streamable HTTP MCP transport — stateless session management for Cloudflare Workers */
async function handleMcpRequest(request: Request, corsHeaders: Record<string, string>, env: Env): Promise<Response> {
	const sessionIdHeader = request.headers.get(MCP_SESSION_HEADER);

	if (request.method === 'DELETE') {
		if (sessionIdHeader && isValidMcpSessionId(sessionIdHeader)) {
			logInfo('mcp.session.terminated', { sessionId: sessionIdHeader, mode: 'stateless' });
			return new Response(null, { status: 200, headers: corsHeaders });
		}
		logInfo('mcp.session.terminate.invalid', { sessionId: sessionIdHeader });
		return new Response(null, { status: 404, headers: corsHeaders });
	}

	const body = await request.text();
	let message: { method?: string; id?: unknown };
	try {
		message = JSON.parse(body);
	} catch (parseError) {
		logError('mcp.parse.error', parseError, { endpoint: 'mcp POST', body });
		return new Response(
			JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }),
			{ status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } }
		);
	}

	let mcpSessionId: string | null = sessionIdHeader;

	if (message.method === 'initialize') {
		mcpSessionId = crypto.randomUUID();
		logInfo('mcp.session.created', { sessionId: mcpSessionId, mode: 'stateless' });
	} else if (!sessionIdHeader || !isValidMcpSessionId(sessionIdHeader)) {
		const errorMessage = sessionIdHeader ? 'Invalid Mcp-Session-Id' : 'Mcp-Session-Id header required';
		logInfo('mcp.session.invalid', { sessionId: sessionIdHeader, mcpMethod: message.method, status: 400 });
		return new Response(JSON.stringify({ error: errorMessage }), {
			status: 400,
			headers: { 'Content-Type': 'application/json', ...corsHeaders },
		});
	}

	const responseHeaders: Record<string, string> = { ...corsHeaders };
	if (mcpSessionId) {
		responseHeaders[MCP_SESSION_HEADER] = mcpSessionId;
	}

	logInfo('mcp.session.active', {
		sessionId: mcpSessionId,
		mcpMethod: message.method,
		isNewSession: message.method === 'initialize',
	});

	return handleMessageFromBody(body, responseHeaders, null, env, 'mcp POST', mcpSessionId);
}

// Centralized message handler (SSE routes — reads body from request)
async function handleMessage(
	request: Request,
	corsHeaders: Record<string, string>,
	session: Session | null,
	env: Env,
	endpointLabel = 'unknown'
) {
	const body = await request.text();
	return handleMessageFromBody(body, corsHeaders, session, env, endpointLabel, null);
}

// Core MCP message processing
async function handleMessageFromBody(
	body: string,
	corsHeaders: Record<string, string>,
	session: Session | null,
	env: Env,
	endpointLabel: string,
	mcpSessionId: string | null
) {
	try {
		logInfo('mcp.body.received', {
			endpoint: endpointLabel,
			bodyLength: body.length,
			body,
			mcpSessionId,
		});

		let message;
		try {
			message = JSON.parse(body);
		} catch (parseError) {
			logError('mcp.parse.error', parseError, { endpoint: endpointLabel, body });
			const errorResponse = {
				jsonrpc: '2.0',
				id: null,
				result: createErrorResult('Parse error'),
			};
			const responseBody = JSON.stringify(errorResponse);
			logInfo('mcp.response.sent', { endpoint: endpointLabel, status: 400, response: responseBody });
			return new Response(responseBody, {
				status: 400,
				headers: {
					'Content-Type': 'application/json',
					...corsHeaders,
				},
			});
		}

		const mcpMethod = message.method as string | undefined;
		logInfo('mcp.method.parsed', {
			endpoint: endpointLabel,
			mcpMethod,
			id: message.id ?? null,
			hasSseSession: session !== null,
			mcpSessionId,
		});

		let response: Record<string, unknown> | null = null;

		// Handle initialize
		if (message.method === 'initialize') {
			response = {
				jsonrpc: '2.0',
				id: message.id,
				result: {
					protocolVersion: CONFIG.protocolVersion,
					capabilities: { tools: {} },
					serverInfo: {
						name: CONFIG.serverName,
						version: CONFIG.serverVersion,
					},
				},
			};
		}
		// Handle tools/list
		else if (message.method === 'tools/list') {
			response = {
				jsonrpc: '2.0',
				id: message.id,
				result: {
					tools: TOOLS.map((tool: Tool) => ({
						name: tool.name,
						description: tool.description,
						inputSchema: tool.inputSchema,
					})),
				},
			};
		}
		// Handle tools/call
		else if (message.method === 'tools/call') {
			const { name, arguments: args } = message.params;

			logInfo('mcp.tools.call', { endpoint: endpointLabel, toolName: name, arguments: args });

			// Find the tool by name
			const tool = TOOLS.find((t: Tool) => t.name === name);

			if (tool) {
				try {
					const result = await tool.handler(args, env);
					response = {
						jsonrpc: '2.0',
						id: message.id,
						result,
					};
					logInfo('mcp.tools.call.success', { endpoint: endpointLabel, toolName: name });
				} catch (toolError: unknown) {
					logError('mcp.tools.call.error', toolError, { endpoint: endpointLabel, toolName: name });
					const messageText = toolError instanceof Error ? toolError.message : 'Tool execution failed';
					response = {
						jsonrpc: '2.0',
						id: message.id,
						result: createErrorResult(messageText),
					};
				}
			} else {
				logInfo('mcp.tools.call.unknown', { endpoint: endpointLabel, toolName: name });
				const messageText = `Unknown tool: ${name}`;
				response = {
					jsonrpc: '2.0',
					id: message.id,
					result: createErrorResult(messageText),
				};
			}
		}
		// Handle ping
		else if (message.method === 'ping') {
			response = {
				jsonrpc: '2.0',
				id: message.id,
				result: {},
			};
		}
		// Handle notifications/initialized
		else if (message.method === 'notifications/initialized') {
			logInfo('mcp.notification.initialized', { endpoint: endpointLabel });
			logInfo('mcp.response.sent', { endpoint: endpointLabel, status: 204, response: null });
			return new Response(null, {
				status: 204,
				headers: corsHeaders,
			});
		} else {
			logInfo('mcp.method.unknown', { endpoint: endpointLabel, mcpMethod: message.method });
			response = {
				jsonrpc: '2.0',
				id: message.id || null,
				result: createErrorResult(`Method not found: ${message.method}`),
			};
		}

		const responseBody = response ? JSON.stringify(response) : null;
		logInfo('mcp.response.sent', {
			endpoint: endpointLabel,
			mcpMethod,
			status: response ? 200 : 204,
			response: responseBody,
			viaSse: session !== null,
			mcpSessionId,
		});

		// If we have a session, send via SSE
		if (session && response) {
			try {
				await session.writer.write(session.encoder.encode(`data: ${JSON.stringify(response)}\n\n`));
				logInfo('mcp.response.sse.written', { endpoint: endpointLabel, mcpMethod });
			} catch (sseError) {
				logError('mcp.response.sse.error', sseError, { endpoint: endpointLabel, mcpMethod });
			}
		}

		// Always return response directly for HTTP
		if (response) {
			return new Response(responseBody!, {
				status: 200,
				headers: {
					'Content-Type': 'application/json',
					...corsHeaders,
				},
			});
		}

		return new Response(null, {
			status: 204,
			headers: corsHeaders,
		});
	} catch (error: unknown) {
		logError('mcp.handler.error', error, { endpoint: endpointLabel });
		const errorResponse = {
			jsonrpc: '2.0',
			id: null,
			result: createErrorResult(error instanceof Error ? error.message : 'Internal error'),
		};
		const responseBody = JSON.stringify(errorResponse);
		logInfo('mcp.response.sent', { endpoint: endpointLabel, status: 500, response: responseBody });
		return new Response(responseBody, {
			status: 500,
			headers: {
				'Content-Type': 'application/json',
				...corsHeaders,
			},
		});
	}
}
