/**
 * ============================================================================
 * RESPONSE FORMATTER - Transforms raw API responses into human-readable text
 * ============================================================================
 *
 * Responsibilities:
 * - Convert raw HighLevel API responses into readable summaries
 * - Format data for AI understanding (clear structure, context)
 * - Handle empty/null responses gracefully
 * - Provide consistent formatting across all response types
 */

/**
 * Main entry point - formats any HighLevel API response based on endpoint
 */
export function formatResponse(endpoint: string, data: unknown): string {
	// Handle null/undefined
	if (data === null || data === undefined) {
		return 'No data returned.';
	}

	// Handle empty objects
	if (typeof data === 'object' && Object.keys(data as object).length === 0) {
		return 'Operation completed successfully.';
	}

	// Route to specific formatters based on endpoint pattern
	const formatterMap: Array<{ pattern: RegExp; formatter: (data: unknown) => string }> = [
		// Contacts
		{ pattern: /^\/contacts\/[^/]+\/tasks$/, formatter: formatContactTasks },
		{ pattern: /^\/contacts\/[^/]+$/, formatter: formatSingleContact },
		{ pattern: /^\/contacts\/?$/, formatter: formatContactsList },

		// Conversations
		{ pattern: /^\/conversations\/search/, formatter: formatConversationsList },
		{ pattern: /^\/conversations\/[^/]+\/messages/, formatter: formatMessages },

		// Opportunities
		{ pattern: /^\/opportunities\/pipelines/, formatter: formatPipelines },
		{ pattern: /^\/opportunities\/search/, formatter: formatOpportunitiesList },
		{ pattern: /^\/opportunities\/[^/]+$/, formatter: formatSingleOpportunity },

		// Calendars
		{ pattern: /^\/calendars\/events/, formatter: formatCalendarEvents },
		{ pattern: /^\/calendars\/appointments\/[^/]+\/notes/, formatter: formatAppointmentNotes },
		{ pattern: /^\/calendars\/\/?$/, formatter: formatCalendarsList },

		// Locations
		{ pattern: /^\/locations\/[^/]+\/customFields/, formatter: formatCustomFields },
		{ pattern: /^\/locations\/[^/]+\/templates/, formatter: formatEmailTemplates },
		{ pattern: /^\/locations\/[^/]+\/blogs\/authors/, formatter: formatBlogAuthors },
		{ pattern: /^\/locations\/[^/]+\/blogs\/categories/, formatter: formatBlogCategories },
		{ pattern: /^\/locations\/[^/]+$/, formatter: formatLocation },

		// Payments
		{ pattern: /^\/payments\/orders\//, formatter: formatPaymentOrder },
		{ pattern: /^\/payments\/transactions/, formatter: formatTransactions },

		// Blogs
		{ pattern: /^\/blogs\/slug-exists/, formatter: formatSlugCheck },
		{ pattern: /^\/blogs\/[^/]+\/posts/, formatter: formatBlogPosts },
		{ pattern: /^\/blogs\/?$/, formatter: formatBlogsList },

	];

	// Find matching formatter
	for (const { pattern, formatter } of formatterMap) {
		if (pattern.test(endpoint)) {
			try {
				return formatter(data);
			} catch (err) {
				console.error(`Formatter error for ${endpoint}:`, err);
				return formatGeneric(data);
			}
		}
	}

	// Default formatter for unmatched endpoints
	return formatGeneric(data);
}

// ============================================================================
// CONTACT FORMATTERS
// ============================================================================

interface Contact {
	id?: string;
	firstName?: string;
	lastName?: string;
	name?: string;
	email?: string;
	phone?: string;
	tags?: string[];
	source?: string;
	dateAdded?: string;
	dateUpdated?: string;
	assignedTo?: string;
	city?: string;
	state?: string;
	country?: string;
	companyName?: string;
	customFields?: Array<{ id: string; value: unknown }>;
}

interface ContactsResponse {
	contacts?: Contact[];
	contact?: Contact;
	meta?: { total?: number; currentPage?: number; nextPage?: number; fetched?: number; pages?: number };
}

function formatSingleContact(data: unknown): string {
	const response = data as ContactsResponse;
	const contact = response.contact || (data as Contact);

	if (!contact || (!contact.id && !contact.firstName && !contact.email)) {
		return 'Contact not found or has no data.';
	}

	const name = contact.name || [contact.firstName, contact.lastName].filter(Boolean).join(' ') || 'Unknown';
	const lines: string[] = [`Contact: ${name}`];

	if (contact.id) lines.push(`  ID: ${contact.id}`);
	if (contact.email) lines.push(`  Email: ${contact.email}`);
	if (contact.phone) lines.push(`  Phone: ${contact.phone}`);
	if (contact.companyName) lines.push(`  Company: ${contact.companyName}`);

	const location = [contact.city, contact.state, contact.country].filter(Boolean).join(', ');
	if (location) lines.push(`  Location: ${location}`);

	if (contact.source) lines.push(`  Source: ${contact.source}`);
	if (contact.tags && contact.tags.length > 0) {
		lines.push(`  Tags: ${contact.tags.join(', ')}`);
	}
	if (contact.assignedTo) lines.push(`  Assigned To: ${contact.assignedTo}`);
	if (contact.dateAdded) lines.push(`  Created: ${formatDate(contact.dateAdded)}`);

	if (contact.customFields && contact.customFields.length > 0) {
		lines.push(`  Custom Fields: ${contact.customFields.length} field(s) set`);
	}

	return lines.join('\n');
}

function formatContactsList(data: unknown): string {
	const response = data as ContactsResponse;
	const contacts = response.contacts || [];

	if (contacts.length === 0) {
		return 'No contacts found matching your criteria.';
	}

	const total = response.meta?.total;
	const fetched = response.meta?.fetched;
	const pages = response.meta?.pages;
	const hasMore = response.meta?.nextPage !== undefined && response.meta.nextPage !== null;
	
	// Use actual contacts array length as the source of truth for display
	// This ensures we show the correct count even if meta.fetched is incorrect
	const actualCount = contacts.length;
	// If total is smaller than the array length, trust total for display
	const effectiveCount = total !== undefined ? Math.min(actualCount, total) : actualCount;
	
	// Build count text
	let countText: string;
	if (total !== undefined) {
		if (effectiveCount === total) {
			countText = `Fetched all ${total} contact(s)`;
		} else {
			countText = `Fetched ${effectiveCount} of ${total} contact(s)`;
		}
	} else {
		countText = `Fetched ${effectiveCount} contact(s)`;
	}
	
	// Add page count if multiple pages were fetched
	if (pages !== undefined && pages > 1) {
		countText += ` (across ${pages} page${pages > 1 ? 's' : ''})`;
	}
	
	const lines: string[] = [countText + ':'];

	contacts.forEach((contact, index) => {
		const name = contact.name || [contact.firstName, contact.lastName].filter(Boolean).join(' ') || 'Unknown';
		const details: string[] = [];

		if (contact.email) details.push(contact.email);
		if (contact.phone) details.push(contact.phone);
		if (contact.companyName) details.push(contact.companyName);

		const detailStr = details.length > 0 ? ` - ${details.join(', ')}` : '';
		lines.push(`${index + 1}. ${name}${detailStr}`);
		if (contact.id) lines.push(`   ID: ${contact.id}`);
	});

	// Show completion message if all contacts were fetched
	if (total !== undefined && effectiveCount === total) {
		lines.push(`\n✅ All contacts fetched successfully!`);
	} else if (hasMore || (total !== undefined && effectiveCount < total)) {
		// This shouldn't happen with auto-pagination, but handle it gracefully
		lines.push(`\n⚠️ Note: Some contacts may not have been fetched.`);
		if (total !== undefined) {
			const remaining = total - effectiveCount;
			lines.push(`   ${remaining} more contact(s) may be available.`);
		}
	}

	return lines.join('\n');
}

interface Task {
	id?: string;
	title?: string;
	body?: string;
	dueDate?: string;
	status?: string;
	assignedTo?: string;
}

interface TasksResponse {
	tasks?: Task[];
}

function formatContactTasks(data: unknown): string {
	const response = data as TasksResponse;
	const tasks = response.tasks || [];

	if (tasks.length === 0) {
		return 'No tasks found for this contact.';
	}

	const lines: string[] = [`Found ${tasks.length} task(s):`];

	tasks.forEach((task, index) => {
		lines.push(`${index + 1}. ${task.title || 'Untitled Task'}`);
		if (task.status) lines.push(`   Status: ${task.status}`);
		if (task.dueDate) lines.push(`   Due: ${formatDate(task.dueDate)}`);
		if (task.body) lines.push(`   Details: ${truncate(task.body, 100)}`);
	});

	return lines.join('\n');
}

// ============================================================================
// CONVERSATION FORMATTERS
// ============================================================================

interface Conversation {
	id?: string;
	contactId?: string;
	contactName?: string;
	lastMessageBody?: string;
	lastMessageDate?: string;
	unreadCount?: number;
	type?: string;
	starred?: boolean;
}

interface ConversationsResponse {
	conversations?: Conversation[];
}

function formatConversationsList(data: unknown): string {
	const response = data as ConversationsResponse;
	const conversations = response.conversations || [];

	if (conversations.length === 0) {
		return 'No conversations found matching your criteria.';
	}

	const lines: string[] = [`Found ${conversations.length} conversation(s):`];

	conversations.forEach((conv, index) => {
		const name = conv.contactName || conv.contactId || 'Unknown Contact';
		const unread = conv.unreadCount ? ` (${conv.unreadCount} unread)` : '';
		const starred = conv.starred ? ' [starred]' : '';

		lines.push(`${index + 1}. ${name}${unread}${starred}`);
		if (conv.type) lines.push(`   Channel: ${conv.type}`);
		if (conv.lastMessageBody) lines.push(`   Last message: "${truncate(conv.lastMessageBody, 80)}"`);
		if (conv.lastMessageDate) lines.push(`   Date: ${formatDate(conv.lastMessageDate)}`);
		if (conv.id) lines.push(`   ID: ${conv.id}`);
	});

	return lines.join('\n');
}

interface Message {
	id?: string;
	body?: string;
	direction?: string;
	type?: string;
	status?: string;
	dateAdded?: string;
	attachments?: unknown[];
}

interface MessagesResponse {
	messages?: Message[];
	lastMessageId?: string;
}

function formatMessages(data: unknown): string {
	const response = data as MessagesResponse;
	const messages = response.messages || [];

	if (messages.length === 0) {
		return 'No messages found in this conversation.';
	}

	const lines: string[] = [`Showing ${messages.length} message(s):`];

	messages.forEach((msg) => {
		const direction = msg.direction === 'inbound' ? 'RECEIVED' : 'SENT';
		const date = msg.dateAdded ? formatDate(msg.dateAdded) : '';
		const channel = msg.type ? `[${msg.type}]` : '';

		lines.push(`\n${direction} ${channel} ${date}`);
		if (msg.body) lines.push(`  "${msg.body}"`);
		if (msg.status) lines.push(`  Status: ${msg.status}`);
		if (msg.attachments && msg.attachments.length > 0) {
			lines.push(`  Attachments: ${msg.attachments.length} file(s)`);
		}
	});

	return lines.join('\n');
}

// ============================================================================
// OPPORTUNITY FORMATTERS
// ============================================================================

interface Opportunity {
	id?: string;
	name?: string;
	monetaryValue?: number;
	status?: string;
	pipelineId?: string;
	pipelineStageId?: string;
	stageName?: string;
	assignedTo?: string;
	contact?: Contact;
	contactId?: string;
	dateAdded?: string;
	dateUpdated?: string;
}

interface OpportunitiesResponse {
	opportunities?: Opportunity[];
	opportunity?: Opportunity;
	meta?: { total?: number };
}

function formatSingleOpportunity(data: unknown): string {
	const response = data as OpportunitiesResponse;
	const opp = response.opportunity || (data as Opportunity);

	if (!opp || !opp.id) {
		return 'Opportunity not found.';
	}

	const lines: string[] = [`Opportunity: ${opp.name || 'Unnamed'}`];

	if (opp.id) lines.push(`  ID: ${opp.id}`);
	if (opp.monetaryValue !== undefined) lines.push(`  Value: ${formatCurrency(opp.monetaryValue)}`);
	if (opp.status) lines.push(`  Status: ${opp.status.toUpperCase()}`);
	if (opp.stageName) lines.push(`  Stage: ${opp.stageName}`);
	if (opp.assignedTo) lines.push(`  Assigned To: ${opp.assignedTo}`);

	if (opp.contact) {
		const contactName = opp.contact.name || [opp.contact.firstName, opp.contact.lastName].filter(Boolean).join(' ');
		if (contactName) lines.push(`  Contact: ${contactName}`);
	}

	if (opp.dateAdded) lines.push(`  Created: ${formatDate(opp.dateAdded)}`);
	if (opp.dateUpdated) lines.push(`  Updated: ${formatDate(opp.dateUpdated)}`);

	return lines.join('\n');
}

function formatOpportunitiesList(data: unknown): string {
	const response = data as OpportunitiesResponse;
	const opportunities = response.opportunities || [];

	if (opportunities.length === 0) {
		return 'No opportunities found matching your criteria.';
	}

	let totalValue = 0;
	opportunities.forEach((opp) => {
		if (opp.monetaryValue) totalValue += opp.monetaryValue;
	});

	const lines: string[] = [`Found ${opportunities.length} opportunity(ies) - Total Value: ${formatCurrency(totalValue)}`];

	opportunities.forEach((opp, index) => {
		const value = opp.monetaryValue ? ` - ${formatCurrency(opp.monetaryValue)}` : '';
		const status = opp.status ? ` [${opp.status}]` : '';

		lines.push(`${index + 1}. ${opp.name || 'Unnamed'}${value}${status}`);
		if (opp.stageName) lines.push(`   Stage: ${opp.stageName}`);
		if (opp.id) lines.push(`   ID: ${opp.id}`);
	});

	return lines.join('\n');
}

interface Pipeline {
	id?: string;
	name?: string;
	stages?: Array<{ id?: string; name?: string; position?: number }>;
}

interface PipelinesResponse {
	pipelines?: Pipeline[];
}

function formatPipelines(data: unknown): string {
	const response = data as PipelinesResponse;
	const pipelines = response.pipelines || [];

	if (pipelines.length === 0) {
		return 'No pipelines configured for this location.';
	}

	const lines: string[] = [`Found ${pipelines.length} pipeline(s):`];

	pipelines.forEach((pipeline, index) => {
		lines.push(`\n${index + 1}. ${pipeline.name || 'Unnamed Pipeline'}`);
		if (pipeline.id) lines.push(`   ID: ${pipeline.id}`);

		if (pipeline.stages && pipeline.stages.length > 0) {
			const sortedStages = [...pipeline.stages].sort((a, b) => (a.position || 0) - (b.position || 0));
			lines.push(`   Stages: ${sortedStages.map((s) => s.name).join(' -> ')}`);
		}
	});

	return lines.join('\n');
}

// ============================================================================
// CALENDAR FORMATTERS
// ============================================================================

interface Calendar {
	id?: string;
	name?: string;
	calendarType?: string;
	description?: string;
	groupId?: string;
	isActive?: boolean;
}

interface CalendarsListResponse {
	calendars?: Calendar[];
}

function formatCalendarsList(data: unknown): string {
	const response = data as CalendarsListResponse;
	const calendars = response.calendars || [];

	if (calendars.length === 0) {
		return 'No calendars found for this location.';
	}

	const lines: string[] = [`Found ${calendars.length} calendar(s):`];

	calendars.forEach((calendar, index) => {
		const type = calendar.calendarType ? ` (${calendar.calendarType})` : '';
		const status = calendar.isActive === false ? ' [inactive]' : '';
		lines.push(`${index + 1}. ${calendar.name || 'Unnamed Calendar'}${type}${status}`);
		if (calendar.id) lines.push(`   ID: ${calendar.id}`);
		if (calendar.groupId) lines.push(`   Group ID: ${calendar.groupId}`);
		if (calendar.description) lines.push(`   ${calendar.description}`);
	});

	lines.push('');
	lines.push('Use a calendar ID with calendars_get-calendar-events to fetch events.');

	return lines.join('\n');
}

interface CalendarEvent {
	id?: string;
	title?: string;
	startTime?: string;
	endTime?: string;
	appointmentStatus?: string;
	calendarId?: string;
	contactId?: string;
	assignedUserId?: string;
	notes?: string;
}

interface CalendarEventsResponse {
	events?: CalendarEvent[];
}

function formatCalendarEvents(data: unknown): string {
	const response = data as CalendarEventsResponse & {
		meta?: { calendarsQueried?: { id: string; name?: string; eventCount: number }[]; autoDiscovered?: boolean };
	};
	const events = response.events || [];

	if (events.length === 0) {
		if (response.meta?.autoDiscovered && response.meta.calendarsQueried?.length) {
			const names = response.meta.calendarsQueried.map((c) => c.name || c.id).join(', ');
			return `No calendar events found in the specified time range. Queried ${response.meta.calendarsQueried.length} calendar(s): ${names}.`;
		}
		return 'No calendar events found in the specified time range.';
	}

	const lines: string[] = [`Found ${events.length} event(s):`];

	if (response.meta?.autoDiscovered && response.meta.calendarsQueried?.length) {
		lines.push(`(Auto-discovered from ${response.meta.calendarsQueried.length} calendar(s))`);
		lines.push('');
	}

	events.forEach((event, index) => {
		const status = event.appointmentStatus ? ` [${event.appointmentStatus}]` : '';
		lines.push(`${index + 1}. ${event.title || 'Untitled Event'}${status}`);

		if (event.startTime && event.endTime) {
			lines.push(`   Time: ${formatDate(event.startTime)} - ${formatTime(event.endTime)}`);
		} else if (event.startTime) {
			lines.push(`   Time: ${formatDate(event.startTime)}`);
		}

		if (event.id) lines.push(`   ID: ${event.id}`);
		if (event.calendarId) lines.push(`   Calendar ID: ${event.calendarId}`);
	});

	return lines.join('\n');
}

interface AppointmentNote {
	id?: string;
	body?: string;
	dateAdded?: string;
	userId?: string;
}

interface AppointmentNotesResponse {
	notes?: AppointmentNote[];
}

function formatAppointmentNotes(data: unknown): string {
	const response = data as AppointmentNotesResponse;
	const notes = response.notes || [];

	if (notes.length === 0) {
		return 'No notes found for this appointment.';
	}

	const lines: string[] = [`Found ${notes.length} note(s):`];

	notes.forEach((note, index) => {
		lines.push(`\n${index + 1}. ${formatDate(note.dateAdded || '')}`);
		if (note.body) lines.push(`   ${note.body}`);
	});

	return lines.join('\n');
}

// ============================================================================
// LOCATION FORMATTERS
// ============================================================================

interface Location {
	id?: string;
	name?: string;
	email?: string;
	phone?: string;
	address?: string;
	city?: string;
	state?: string;
	country?: string;
	postalCode?: string;
	website?: string;
	timezone?: string;
	settings?: Record<string, unknown>;
}

function formatLocation(data: unknown): string {
	const response = data as { location?: Location };
	const location = response?.location ?? (data as Location);

	if (!location || !location.id) {
		return 'Location details not available.';
	}

	const lines: string[] = [`Location: ${location.name || 'Unnamed'}`];

	if (location.id) lines.push(`  ID: ${location.id}`);
	if (location.email) lines.push(`  Email: ${location.email}`);
	if (location.phone) lines.push(`  Phone: ${location.phone}`);
	if (location.website) lines.push(`  Website: ${location.website}`);

	const address = [location.address, location.city, location.state, location.postalCode, location.country].filter(Boolean).join(', ');
	if (address) lines.push(`  Address: ${address}`);

	if (location.timezone) lines.push(`  Timezone: ${location.timezone}`);

	return lines.join('\n');
}

interface CustomField {
	id?: string;
	name?: string;
	fieldKey?: string;
	dataType?: string;
	placeholder?: string;
}

interface CustomFieldsResponse {
	customFields?: CustomField[];
}

function formatCustomFields(data: unknown): string {
	const response = data as CustomFieldsResponse;
	const fields = response.customFields || [];

	if (fields.length === 0) {
		return 'No custom fields configured for this location.';
	}

	const lines: string[] = [`Found ${fields.length} custom field(s):`];

	fields.forEach((field, index) => {
		const type = field.dataType ? ` (${field.dataType})` : '';
		lines.push(`${index + 1}. ${field.name || 'Unnamed'}${type}`);
		if (field.id) lines.push(`   ID: ${field.id}`);
		if (field.fieldKey) lines.push(`   Key: ${field.fieldKey}`);
	});

	return lines.join('\n');
}

// ============================================================================
// PAYMENT FORMATTERS
// ============================================================================

interface PaymentOrder {
	_id?: string;
	name?: string;
	amount?: number;
	currency?: string;
	status?: string;
	contactId?: string;
	createdAt?: string;
	items?: Array<{ name?: string; price?: number; qty?: number }>;
}

function formatPaymentOrder(data: unknown): string {
	const order = data as PaymentOrder;

	if (!order || !order._id) {
		return 'Order not found.';
	}

	const lines: string[] = [`Order: ${order.name || order._id}`];

	if (order._id) lines.push(`  ID: ${order._id}`);
	if (order.amount !== undefined) {
		const currency = order.currency || 'USD';
		lines.push(`  Amount: ${formatCurrency(order.amount, currency)}`);
	}
	if (order.status) lines.push(`  Status: ${order.status}`);
	if (order.createdAt) lines.push(`  Created: ${formatDate(order.createdAt)}`);

	if (order.items && order.items.length > 0) {
		lines.push(`  Items:`);
		order.items.forEach((item) => {
			const qty = item.qty || 1;
			const price = item.price ? formatCurrency(item.price) : '';
			lines.push(`    - ${item.name || 'Item'} x${qty} ${price}`);
		});
	}

	return lines.join('\n');
}

interface Transaction {
	_id?: string;
	amount?: number;
	currency?: string;
	status?: string;
	type?: string;
	entityType?: string;
	createdAt?: string;
	contactId?: string;
}

interface TransactionsResponse {
	transactions?: Transaction[];
	data?: Transaction[];
	meta?: { total?: number };
}

function formatTransactions(data: unknown): string {
	const response = data as TransactionsResponse;
	const transactions = response.transactions || response.data || [];

	if (transactions.length === 0) {
		return 'No transactions found in the specified period.';
	}

	let total = 0;
	transactions.forEach((t) => {
		if (t.amount) total += t.amount;
	});

	const lines: string[] = [`Found ${transactions.length} transaction(s) - Total: ${formatCurrency(total)}`];

	transactions.forEach((txn, index) => {
		const amount = txn.amount ? formatCurrency(txn.amount, txn.currency) : 'N/A';
		const status = txn.status ? ` [${txn.status}]` : '';
		const type = txn.type || txn.entityType || '';

		lines.push(`${index + 1}. ${amount}${status} - ${type}`);
		if (txn.createdAt) lines.push(`   Date: ${formatDate(txn.createdAt)}`);
		if (txn._id) lines.push(`   ID: ${txn._id}`);
	});

	return lines.join('\n');
}

// ============================================================================
// BLOG FORMATTERS
// ============================================================================

interface Blog {
	_id?: string;
	name?: string;
	description?: string;
	url?: string;
}

interface BlogsResponse {
	blogs?: Blog[];
	data?: Blog[];
}

function formatBlogsList(data: unknown): string {
	const response = data as BlogsResponse;
	const blogs = response.blogs || response.data || [];

	if (blogs.length === 0) {
		return 'No blogs configured for this location.';
	}

	const lines: string[] = [`Found ${blogs.length} blog(s):`];

	blogs.forEach((blog, index) => {
		lines.push(`${index + 1}. ${blog.name || 'Unnamed Blog'}`);
		if (blog.description) lines.push(`   ${truncate(blog.description, 100)}`);
		if (blog.url) lines.push(`   URL: ${blog.url}`);
		if (blog._id) lines.push(`   ID: ${blog._id}`);
	});

	return lines.join('\n');
}

interface BlogPost {
	_id?: string;
	title?: string;
	slug?: string;
	status?: string;
	publishedAt?: string;
	author?: { name?: string };
	categories?: Array<{ name?: string }>;
}

interface BlogPostsResponse {
	posts?: BlogPost[];
	data?: BlogPost[];
}

function formatBlogPosts(data: unknown): string {
	const response = data as BlogPostsResponse;
	const posts = response.posts || response.data || [];

	if (posts.length === 0) {
		return 'No blog posts found.';
	}

	const lines: string[] = [`Found ${posts.length} post(s):`];

	posts.forEach((post, index) => {
		const status = post.status ? ` [${post.status}]` : '';
		lines.push(`${index + 1}. ${post.title || 'Untitled'}${status}`);
		if (post.author?.name) lines.push(`   Author: ${post.author.name}`);
		if (post.publishedAt) lines.push(`   Published: ${formatDate(post.publishedAt)}`);
		if (post.slug) lines.push(`   Slug: ${post.slug}`);
		if (post._id) lines.push(`   ID: ${post._id}`);
	});

	return lines.join('\n');
}

interface SlugCheckResponse {
	exists?: boolean;
	available?: boolean;
}

function formatSlugCheck(data: unknown): string {
	const response = data as SlugCheckResponse;

	if (response.exists === true || response.available === false) {
		return 'This URL slug is already in use. Please choose a different slug.';
	}

	if (response.exists === false || response.available === true) {
		return 'This URL slug is available and can be used.';
	}

	return 'Unable to determine slug availability.';
}

interface BlogAuthor {
	_id?: string;
	name?: string;
	email?: string;
}

interface BlogAuthorsResponse {
	authors?: BlogAuthor[];
	data?: BlogAuthor[];
}

function formatBlogAuthors(data: unknown): string {
	const response = data as BlogAuthorsResponse;
	const authors = response.authors || response.data || [];

	if (authors.length === 0) {
		return 'No blog authors configured for this location.';
	}

	const lines: string[] = [`Found ${authors.length} author(s):`];

	authors.forEach((author, index) => {
		lines.push(`${index + 1}. ${author.name || 'Unnamed'}`);
		if (author.email) lines.push(`   Email: ${author.email}`);
		if (author._id) lines.push(`   ID: ${author._id}`);
	});

	return lines.join('\n');
}

interface BlogCategory {
	_id?: string;
	name?: string;
	slug?: string;
}

interface BlogCategoriesResponse {
	categories?: BlogCategory[];
	data?: BlogCategory[];
}

function formatBlogCategories(data: unknown): string {
	const response = data as BlogCategoriesResponse;
	const categories = response.categories || response.data || [];

	if (categories.length === 0) {
		return 'No blog categories configured for this location.';
	}

	const lines: string[] = [`Found ${categories.length} category(ies):`];

	categories.forEach((cat, index) => {
		lines.push(`${index + 1}. ${cat.name || 'Unnamed'}`);
		if (cat.slug) lines.push(`   Slug: ${cat.slug}`);
		if (cat._id) lines.push(`   ID: ${cat._id}`);
	});

	return lines.join('\n');
}

// ============================================================================
// EMAIL FORMATTERS
// ============================================================================

interface EmailTemplate {
	_id?: string;
	name?: string;
	subject?: string;
	dateAdded?: string;
}

interface EmailTemplatesResponse {
	templates?: EmailTemplate[];
	data?: EmailTemplate[];
}

function formatEmailTemplates(data: unknown): string {
	const response = data as EmailTemplatesResponse;
	const templates = response.templates || response.data || [];

	if (templates.length === 0) {
		return 'No email templates found for this location.';
	}

	const lines: string[] = [`Found ${templates.length} email template(s):`];

	templates.forEach((template, index) => {
		lines.push(`${index + 1}. ${template.name || 'Unnamed Template'}`);
		if (template.subject) lines.push(`   Subject: ${template.subject}`);
		if (template.dateAdded) lines.push(`   Created: ${formatDate(template.dateAdded)}`);
		if (template._id) lines.push(`   ID: ${template._id}`);
	});

	return lines.join('\n');
}

// ============================================================================
// SOCIAL MEDIA FORMATTERS
// ============================================================================

interface SocialAccount {
	_id?: string;
	name?: string;
	type?: string;
	platform?: string;
	avatar?: string;
	active?: boolean;
}

interface SocialAccountsResponse {
	accounts?: SocialAccount[];
	data?: SocialAccount[];
}

function formatSocialAccounts(data: unknown): string {
	const response = data as SocialAccountsResponse;
	const accounts = response.accounts || response.data || [];

	if (accounts.length === 0) {
		return 'No social media accounts connected for this location.';
	}

	const lines: string[] = [`Found ${accounts.length} connected account(s):`];

	accounts.forEach((account, index) => {
		const platform = account.platform || account.type || 'Unknown';
		const status = account.active === false ? ' (inactive)' : '';
		lines.push(`${index + 1}. ${account.name || 'Unnamed'} - ${platform}${status}`);
		if (account._id) lines.push(`   ID: ${account._id}`);
	});

	return lines.join('\n');
}

interface SocialAnalytics {
	totalPosts?: number;
	totalEngagement?: number;
	totalReach?: number;
	followers?: number;
	data?: Array<{ date?: string; posts?: number; engagement?: number }>;
}

function formatSocialAnalytics(data: unknown): string {
	const analytics = data as SocialAnalytics;

	const lines: string[] = ['Social Media Analytics:'];

	if (analytics.totalPosts !== undefined) lines.push(`  Total Posts: ${analytics.totalPosts}`);
	if (analytics.totalEngagement !== undefined) lines.push(`  Total Engagement: ${analytics.totalEngagement.toLocaleString()}`);
	if (analytics.totalReach !== undefined) lines.push(`  Total Reach: ${analytics.totalReach.toLocaleString()}`);
	if (analytics.followers !== undefined) lines.push(`  Followers: ${analytics.followers.toLocaleString()}`);

	if (lines.length === 1) {
		return 'No analytics data available for the specified period.';
	}

	return lines.join('\n');
}

interface SocialPost {
	_id?: string;
	content?: string;
	status?: string;
	platform?: string;
	scheduledAt?: string;
	publishedAt?: string;
	engagement?: { likes?: number; comments?: number; shares?: number };
}

interface SocialPostsResponse {
	posts?: SocialPost[];
	data?: SocialPost[];
}

function formatSocialPostsList(data: unknown): string {
	const response = data as SocialPostsResponse;
	const posts = response.posts || response.data || [];

	if (posts.length === 0) {
		return 'No social media posts found.';
	}

	const lines: string[] = [`Found ${posts.length} post(s):`];

	posts.forEach((post, index) => {
		const status = post.status ? ` [${post.status}]` : '';
		const platform = post.platform ? ` (${post.platform})` : '';
		lines.push(`${index + 1}.${platform}${status}`);
		if (post.content) lines.push(`   "${truncate(post.content, 80)}"`);
		if (post.publishedAt) lines.push(`   Published: ${formatDate(post.publishedAt)}`);
		else if (post.scheduledAt) lines.push(`   Scheduled: ${formatDate(post.scheduledAt)}`);
		if (post._id) lines.push(`   ID: ${post._id}`);
	});

	return lines.join('\n');
}

function formatSingleSocialPost(data: unknown): string {
	const post = data as SocialPost;

	if (!post || !post._id) {
		return 'Social media post not found.';
	}

	const lines: string[] = ['Social Media Post:'];

	if (post._id) lines.push(`  ID: ${post._id}`);
	if (post.status) lines.push(`  Status: ${post.status}`);
	if (post.platform) lines.push(`  Platform: ${post.platform}`);
	if (post.content) lines.push(`  Content: "${post.content}"`);
	if (post.publishedAt) lines.push(`  Published: ${formatDate(post.publishedAt)}`);
	if (post.scheduledAt) lines.push(`  Scheduled: ${formatDate(post.scheduledAt)}`);

	if (post.engagement) {
		const eng: string[] = [];
		if (post.engagement.likes) eng.push(`${post.engagement.likes} likes`);
		if (post.engagement.comments) eng.push(`${post.engagement.comments} comments`);
		if (post.engagement.shares) eng.push(`${post.engagement.shares} shares`);
		if (eng.length > 0) lines.push(`  Engagement: ${eng.join(', ')}`);
	}

	return lines.join('\n');
}

// ============================================================================
// GENERIC / UTILITY FORMATTERS
// ============================================================================

function formatGeneric(data: unknown): string {
	// Try to provide a reasonable summary for unknown response types
	if (Array.isArray(data)) {
		if (data.length === 0) {
			return 'No results found.';
		}
		return `Found ${data.length} item(s):\n${JSON.stringify(data, null, 2)}`;
	}

	if (typeof data === 'object' && data !== null) {
		const obj = data as Record<string, unknown>;

		// Check for common wrapper patterns
		for (const key of Object.keys(obj)) {
			if (Array.isArray(obj[key])) {
				const arr = obj[key] as unknown[];
				if (arr.length === 0) {
					return `No ${key} found.`;
				}
				return `Found ${arr.length} ${key}:\n${JSON.stringify(obj, null, 2)}`;
			}
		}
	}

	// Fallback to formatted JSON
	return JSON.stringify(data, null, 2);
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

function formatDate(dateStr: string): string {
	if (!dateStr) return '';
	try {
		const date = new Date(dateStr);
		return date.toLocaleDateString('en-US', {
			year: 'numeric',
			month: 'short',
			day: 'numeric',
			hour: '2-digit',
			minute: '2-digit',
		});
	} catch {
		return dateStr;
	}
}

function formatTime(dateStr: string): string {
	if (!dateStr) return '';
	try {
		const date = new Date(dateStr);
		return date.toLocaleTimeString('en-US', {
			hour: '2-digit',
			minute: '2-digit',
		});
	} catch {
		return dateStr;
	}
}

function formatCurrency(amount: number, currency = 'USD'): string {
	try {
		return new Intl.NumberFormat('en-US', {
			style: 'currency',
			currency: currency,
		}).format(amount);
	} catch {
		return `$${amount.toFixed(2)}`;
	}
}

function truncate(str: string, maxLength: number): string {
	if (!str) return '';
	if (str.length <= maxLength) return str;
	return str.substring(0, maxLength - 3) + '...';
}
