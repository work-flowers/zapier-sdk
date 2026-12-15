// Source of truth: https://github.com/work-flowers/zapier-sdk/tree/main/product-changelogs-rss
import { defineDurable } from "@zapier/zapier-durable";
import { createZapierSdk } from "@zapier/zapier-sdk";
import { z } from "zod";

// Product Changelogs: one page per changelog entry per product. Keep the
// Mintlify FEEDS and Key format in step with backfill.ts in this directory.
const DATA_SOURCE_ID = "6d311e8f-6533-4dbe-8c86-6c7581b58942";
const NOTION = "notion_workflowers";
const NOTION_VERSION = "2026-12-01";

// Logo.dev Brand API through the `logo_dev` connection (an API by Zapier
// connection holding the secret key, scoped to api.logo.dev; shared with
// deal-to-client-drive-folder). The publish analyzer rejects any key in source,
// even logo.dev's publishable one, so icons are uploaded files, not img.logo.dev URLs.
const LOGO_DEV = "logo_dev";
const ICON_PX = 256;

// Notion file uploads already attached to a page, one per logo domain. Once a
// file upload is attached it never expires and can be attached again to any
// number of pages (Notion's "upload once, attach many times"), so a known
// domain costs no calls for its icon instead of four (logo.dev lookup, logo
// download, upload create, upload send). Each id is the `upload-brand-icon`
// result of the first run that uploaded that logo. A domain missing here falls
// back to uploading, and the run logs the id to add.
const ICON_UPLOADS: Record<string, string> = {
	"notion.com": "43291b07-11ac-8166-bcf1-00b23a94eab1", // run 01a261ee, 2026-12-10
	"claude.com": "43291b07-11ac-813d-adb8-00b2d64a7477", // run 01a25fd0, 2026-12-10
	"lovable.dev": "42f91b07-11ac-81c4-8edb-00b2256e5a61", // run 01a24fde, 2026-12-07
	"zapier.com": "43791b07-11ac-81bf-b1d0-00b23fd3280c", // run 01a278a5, 2026-12-15
};

/**
 * How a feed's page body is obtained:
 * - "mintlify": Mintlify changelogs, one RSS item per date. The body is that
 *   date's section of the page's `.md` twin. Key `<id>:<ISO date>`.
 * - "md": one RSS item per page on a Mintlify site, whose every page has a
 *   `.md` twin. The body is that twin, from below its H1 (the title is the
 *   page's Name). Key `<id>:<link path>`.
 * - "page": anything else, one RSS item per page. The body is the item's link
 *   run through Zapier's Web Parser as markdown, minus lines matching `strip`.
 *   Key `<id>:<link path>`.
 */
type Feed = {
	id: string;
	product: string;
	logoDomain: string;
	body: { kind: "mintlify"; page: string } | { kind: "md" } | { kind: "page"; strip?: RegExp[] };
};

// To add a feed: add its URL to the trigger and an entry here (plus a Product
// option in Notion), republish, then run once with { backfill_feed_url }.
const FEEDS: Record<string, Feed> = {
	"https://developers.notion.com/page/changelog/rss.xml": {
		id: "notion-api",
		product: "Notion API",
		logoDomain: "notion.com",
		body: { kind: "mintlify", page: "https://developers.notion.com/page/changelog" },
	},
	"https://docs.lovable.dev/changelog/rss.xml": {
		id: "lovable",
		product: "Lovable",
		logoDomain: "lovable.dev",
		body: { kind: "mintlify", page: "https://docs.lovable.dev/changelog" },
	},
	"https://www.notion.com/releases/rss.xml": {
		id: "notion",
		product: "Notion",
		logoDomain: "notion.com",
		body: {
			kind: "page",
			strip: [
				/^\[Releases\]\(\/releases\) \/ /, // breadcrumb
				/ad blocker is preventing the video/, // video fallback notice
				/illustrated-icons/, // decorative illustration after each video
			],
		},
	},
	// Claude's blog ("Claude articles"). claude.com/blog/rss.xml serves the same
	// feed, but this is the URL the feed names as its own (atom:link rel=self).
	"https://claude.com/resources/articles/rss.xml": {
		id: "claude",
		product: "Claude",
		logoDomain: "claude.com",
		body: { kind: "page" },
	},
	// Zapier Developer Platform News: Platform CLI, core and schema releases, one
	// page per release (docs.zapier.com/integrations/news/<year>/<version>).
	// The Zapier SDK changelog has no feed (checked 2026-12-15).
	"https://docs.zapier.com/integrations/news.xml": {
		id: "zapier-platform",
		product: "Zapier Platform",
		logoDomain: "zapier.com",
		body: { kind: "md" },
	},
};

const InputSchema = z
	.object({
		title: z.string().nullable().optional(),
		link: z.string().nullable().optional(),
		pubDate: z.string().nullable().optional(),
		feed_url: z.string().nullable().optional(),
		// Manual runs only: replay every item currently in this feed.
		backfill_feed_url: z.string().nullable().optional(),
		backfill_limit: z.number().nullable().optional(),
	})
	.loose();

type Item = { title: string; link: string; pubDate: string };

const MONTHS: Record<string, string> = { sept: "09" };
[
	"january", "february", "march", "april", "may", "june",
	"july", "august", "september", "october", "november", "december",
].forEach((name, i) => {
	const mm = String(i + 1).padStart(2, "0");
	MONTHS[name] = mm;
	MONTHS[name.slice(0, 3)] = mm;
});
const MONTH_WORD = new RegExp(`\\b(${Object.keys(MONTHS).join("|")})\\b`, "i");
const iso = (y: string, mon: string, d: string): string | null => {
	const mm = MONTHS[mon.toLowerCase()];
	return mm ? `${y}-${mm}-${d.padStart(2, "0")}` : null;
};

/** "Nov 4, 2026" / "November 4, 2026" → "2026-11-04"; anything else → null. */
function parseLabelToISO(label: string): string | null {
	const m = /^([A-Za-z]+)\.?\s+(\d{1,2}),\s+(\d{4})$/.exec(label.trim());
	return m ? iso(m[3], m[1], m[2]) : null;
}

/** RSS pubDate → ISO date, without `Date` (the durable runtime forbids it).
 *  Handles RFC 822 ("Wed, 04 Nov 2026 …") and JS-style ("Mon Oct 19 2026 …"). */
function pubDateToISO(s: string): string | null {
	const rfc = /(\d{1,2}) ([A-Za-z]{3,}) (\d{4})/.exec(s);
	if (rfc) return iso(rfc[3], rfc[2], rfc[1]);
	const js = /([A-Za-z]{3,}) (\d{1,2}) (\d{4})/.exec(s);
	return js ? iso(js[3], js[1], js[2]) : null;
}

/** A Mintlify page's `.md` twin below its H1, or null when it has no H1. The
 *  agent front matter and the "Documentation Index" note above it are dropped. */
function belowTitle(markdown: string): string | null {
	const lines = markdown.split("\n");
	const h1 = lines.findIndex((l) => /^# \S/.test(l));
	return h1 === -1 ? null : lines.slice(h1 + 1).join("\n");
}

/** Bold-only date (or legacy range) line that starts an entry in Mintlify's `.md`. */
function isEntryLabel(line: string): boolean {
	const m = /^\*\*([^*]+)\*\*\s*$/.exec(line);
	if (!m) return false;
	const text = m[1].trim();
	return parseLabelToISO(text) !== null || (/\b(19|20)\d{2}\b/.test(text) && MONTH_WORD.test(text));
}

/** The markdown between `**<label>**` and the next date line; null if absent. */
function sliceEntry(markdown: string, label: string): string | null {
	const lines = markdown.split("\n");
	const start = lines.findIndex((l) => l.trim() === `**${label}**`);
	if (start === -1) return null;
	let end = start + 1;
	while (end < lines.length && !isEntryLabel(lines[end])) end++;
	return lines.slice(start + 1, end).join("\n");
}

/**
 * Keep `<` and `$` literal under Notion-flavored Markdown v2, the only format on
 * Notion-Version 2026-12-01: v2 reads `<` as an inline tag (unknown tags are a
 * 400) and `$…$` as an equation, which v1 kept as text. Code spans/fences are
 * left alone, and `<br>` stays a tag. Copied into backfill.ts and into
 * work-flowers/notion-workers packages/shared/src/markdownV2.ts; change all
 * three together.
 */
function escapeMarkdownV2Literals(markdown: string): string {
	let fence: string | null = null;
	return markdown
		.split("\n")
		.map((line) => {
			const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
			if (marker) {
				if (fence === null) fence = marker[0];
				else if (marker[0] === fence) fence = null;
				return line;
			}
			if (fence !== null) return line;
			return line
				.split(/(`+[^`]*`+)/)
				.map((part, i) =>
					i % 2 === 1 ? part : part.replace(/(?<!\\)(\$|<(?!br\s*\/?>))/gi, "\\$1"),
				)
				.join("");
		})
		.join("\n");
}

/** Shared cleanup: alerts, `.md` twin links, relative links, `\&`, stray lines. */
function cleanBody(raw: string, origin: string, strip: RegExp[] = []): string {
	const host = origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const twin = new RegExp(`\\]\\((${host}/[^)\\s#]*?)\\.md(#[^)\\s]*)?\\)`, "g");
	const kept = raw
		.split("\n")
		.filter((line) => !strip.some((re) => re.test(line)))
		.join("\n");
	return escapeMarkdownV2Literals(kept)
		.replace(/^> \[!([A-Z]+)\][ \t]*\n((?:>.*(?:\n|$))*)/gm, (_m, kind: string, rest: string) => {
			const paragraphs = rest
				.split("\n")
				.map((l) => l.replace(/^>\s?/, ""))
				.join("\n")
				.trim()
				.split(/\n\s*\n/)
				.map((p) => p.split("\n").map((l) => l.trim()).join(" "))
				.filter(Boolean);
			return `> **${kind[0]}${kind.slice(1).toLowerCase()}:** ${paragraphs.join("<br><br>")}\n`;
		})
		.replace(/\\&/g, "&")
		.replace(/\]\(\/(?!\/)/g, `](${origin}/`)
		.replace(twin, (_m, path: string, hash = "") => `](${path}${hash})`)
		.replace(/^[ \t]+$/gm, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** `<item>`s of an RSS 2.0 feed (title, link, pubDate), CDATA unwrapped. */
function parseRssItems(xml: string): Item[] {
	const text = (block: string, tag: string): string => {
		const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(block);
		return (m?.[1] ?? "")
			.replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, "$1")
			.replace(/&amp;/g, "&")
			.trim();
	};
	return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => ({
		title: text(m[1], "title"),
		link: text(m[1], "link"),
		pubDate: text(m[1], "pubDate"),
	}));
}

const sdk = createZapierSdk();

/**
 * Call Notion through `sdk.fetch` with the work.flowers connection. Not the
 * Notion app's "API Request" action: it drops a JSON string body, so a query
 * filter is silently ignored and returns arbitrary rows (seen 2026-11-06).
 */
async function notion(method: string, path: string, body: unknown): Promise<any> {
	const res = await sdk.fetch(`https://api.notion.com/v1${path}`, {
		connection: NOTION,
		method,
		headers: { "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const json: any = await res.json();
	if (!res.ok) throw new NotionError(`Notion ${method} ${path} → ${res.status}: ${JSON.stringify(json)}`, res.status, json);
	return json;
}

// Plain fields, not constructor parameter properties: those aren't erasable syntax.
class NotionError extends Error {
	status: number;
	json: unknown;
	constructor(message: string, status: number, json: unknown) {
		super(message);
		this.status = status;
		this.json = json;
	}
}

/**
 * Run a write that carries a stored icon; if Notion rejects that file upload,
 * write again without the icon (a failed call costs no task) so a bad id only
 * costs the page its icon, never the entry.
 */
async function withIconFallback<T>(write: (withIcon: boolean) => Promise<T>): Promise<T> {
	try {
		return await write(true);
	} catch (err) {
		if (err instanceof NotionError && isIconUploadRejection(err.status, err.json)) {
			console.log(`Icon upload rejected, writing without it: ${err.message.slice(0, 300)}`);
			return write(false);
		}
		throw err;
	}
}

const keyOf = (page: any): string =>
	(page?.properties?.Key?.rich_text ?? []).map((t: any) => t.plain_text).join("");

/**
 * The domain's logo from logo.dev, uploaded to Notion; returns the file upload
 * id for an `icon`, or null when logo.dev has no logo yet (not in its index, or
 * a first crawl still pending). A missing icon never fails the entry.
 */
async function uploadBrandIcon(domain: string): Promise<string | null> {
	const brandRes = await sdk.fetch(
		`https://api.logo.dev/v2/brands?domain=${encodeURIComponent(domain)}&nosubscribe=true`,
		{ connection: LOGO_DEV },
	);
	if (brandRes.status === 404 || brandRes.status === 202) return null;
	if (!brandRes.ok) throw new Error(`logo.dev brand lookup for ${domain} → ${brandRes.status}: ${(await brandRes.text()).slice(0, 300)}`);
	const brand: any = (await brandRes.json())?.data;
	const src: string = brand?.logo?.url ?? brand?.brandmark?.url ?? "";
	if (!src || brand?.status === "not_found") return null;

	// The bare URL serves a small JPEG; ask for a PNG at icon size.
	const img = await sdk.fetch(`${src}${src.includes("?") ? "&" : "?"}format=png&size=${ICON_PX}`, { method: "GET" });
	if (!img.ok) throw new Error(`logo download for ${domain} → ${img.status}`);
	const bytes = new Uint8Array(await img.arrayBuffer());
	const filename = `${domain.replace(/[^a-z0-9.-]/gi, "")}-logo.png`;

	const upload = await notion("POST", "/file_uploads", { filename, content_type: "image/png" });
	// Multipart built by hand, as in esignatures-status-to-notion: the byte layout
	// verified against Notion. The part's type must match the upload's.
	const boundary = `----changelogIcon${String(upload.id).replace(/-/g, "")}`;
	const enc = new TextEncoder();
	const head = enc.encode(
		`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`,
	);
	const tail = enc.encode(`\r\n--${boundary}--\r\n`);
	const multipart = new Uint8Array(head.length + bytes.length + tail.length);
	multipart.set(head, 0);
	multipart.set(bytes, head.length);
	multipart.set(tail, head.length + bytes.length);
	const sendRes = await sdk.fetch(`https://api.notion.com/v1/file_uploads/${upload.id}/send`, {
		connection: NOTION,
		method: "POST",
		headers: { "Notion-Version": NOTION_VERSION, "Content-Type": `multipart/form-data; boundary=${boundary}` },
		body: multipart,
	});
	const sent: any = await sendRes.json();
	if (!sendRes.ok || sent?.status !== "uploaded") throw new Error(`icon upload → ${sendRes.status}: ${JSON.stringify(sent).slice(0, 300)}`);
	return upload.id as string;
}

const iconFrom = (uploadId: string) => ({ type: "file_upload", file_upload: { id: uploadId } });

/** The feed's icon upload id: the stored one (free), else a fresh upload (4 tasks). */
async function brandIcon(ctx: any, feed: Feed, prefix: string): Promise<string | null> {
	const stored = ICON_UPLOADS[feed.logoDomain];
	if (stored) return stored;
	const uploaded: string | null = await ctx.step(`${prefix}upload-brand-icon`, async () => uploadBrandIcon(feed.logoDomain));
	if (uploaded) console.log(`Uploaded the ${feed.logoDomain} logo as ${uploaded}: add it to ICON_UPLOADS so later pages reuse it.`);
	return uploaded;
}

/** Notion refused the icon's file upload id (wrong, or not usable by this integration). */
function isIconUploadRejection(status: number, json: unknown): boolean {
	return status === 400 && /file_upload/i.test(JSON.stringify(json ?? ""));
}

/** Write one RSS item to Notion. `prefix` keeps step names unique in a backfill. */
async function processItem(ctx: any, feed: Feed, item: Item, prefix = ""): Promise<Record<string, unknown>> {
	const title = item.title.trim();
	let key: string;
	let date: string | null;
	if (feed.body.kind === "mintlify") {
		date = parseLabelToISO(title);
		if (!date) return { skipped: true, reason: `not a single date: "${title}"` };
		key = `${feed.id}:${date}`;
	} else {
		date = pubDateToISO(item.pubDate);
		const path = item.link.replace(/^https?:\/\/[^/]+\/?/, "").replace(/[?#].*$/, "").replace(/\/$/, "");
		if (!date || !path) return { skipped: true, reason: `no date or link: ${item.pubDate} ${item.link}` };
		key = `${feed.id}:${path}`;
	}
	const source = feed.body;

	// `sdk.fetch` (no connection) rather than global `fetch`: the durable
	// sandbox has no DNS of its own, so requests go out through Zapier's Relay.
	// Retried, since a CDN can briefly serve a page older than the feed.
	const body: string = await ctx.step({
		name: `${prefix}fetch-entry-content`,
		maxAttempts: 3,
		retryDelaySeconds: 300,
		run: async () => {
			if (source.kind === "mintlify") {
				const res = await sdk.fetch(`${source.page}.md`, { method: "GET" });
				if (!res.ok) throw new Error(`${source.page}.md → ${res.status}`);
				const entry = sliceEntry(await res.text(), title);
				if (entry === null) throw new Error(`"**${title}**" not found in ${source.page}.md`);
				const cleaned = cleanBody(entry, new URL(source.page).origin);
				if (!cleaned) throw new Error(`Entry "${title}" in ${source.page}.md is empty`);
				return cleaned;
			}
			if (source.kind === "md") {
				const url = `${item.link.replace(/[?#].*$/, "").replace(/\/$/, "")}.md`;
				const res = await sdk.fetch(url, { method: "GET" });
				if (!res.ok) throw new Error(`${url} → ${res.status}`);
				const entry = belowTitle(await res.text());
				if (entry === null) throw new Error(`No "# " title in ${url}`);
				const cleaned = cleanBody(entry, new URL(url).origin);
				if (!cleaned) throw new Error(`${url} is empty below its title`);
				return cleaned;
			}
			const parsed = await sdk.runAction({
				appKey: "WebParserByZapierCLIAPI",
				actionType: "write",
				actionKey: "create_web_parse",
				inputs: { url: item.link, contentType: "markdown", continueOnFailure: "false" },
			});
			const page = parsed.data[0] as { content?: string; url?: string; lead_image_url?: string } | undefined;
			const content = page?.content ?? "";
			const origin = new URL(page?.url || item.link).origin;
			const lead = page?.lead_image_url && !content.includes(page.lead_image_url) ? `![](${page.lead_image_url})\n\n` : "";
			const cleaned = cleanBody(lead + content, origin, source.strip);
			if (!cleaned) throw new Error(`Web Parser returned no content for ${item.link}`);
			return cleaned;
		},
	});

	const existing = await ctx.step(`${prefix}find-existing-page`, async () => {
		// Only Key is read (keyOf); from Notion-Version 2026-12-01 an unlisted
		// property reads back as absent.
		const found = await notion("POST", `/data_sources/${DATA_SOURCE_ID}/query?filter_properties=Key`, {
			filter: { property: "Key", rich_text: { equals: key } },
			page_size: 2,
		});
		const pages: any[] = found.results ?? [];
		// Never trust the filter blindly: only a page carrying this exact Key
		// may be overwritten.
		const matches = pages.filter((p) => keyOf(p) === key);
		if (matches.length !== pages.length) throw new Error(`Key filter for ${key} returned other rows`);
		if (matches.length > 1) throw new Error(`Duplicate pages for ${key}`);
		const page = matches[0];
		return page ? { id: page.id as string, hasIcon: Boolean(page.icon) } : null;
	});

	if (existing) {
		// The entry changed since it was written (a date gained sections): replace the body.
		await ctx.step(`${prefix}replace-page-content`, async () =>
			notion("PATCH", `/pages/${existing.id}/markdown`, {
				type: "replace_content",
				replace_content: { new_str: body },
			}),
		);
		if (!existing.hasIcon) {
			const iconId = await brandIcon(ctx, feed, prefix);
			if (iconId) {
				await ctx.step(`${prefix}set-page-icon`, async () =>
					notion("PATCH", `/pages/${existing.id}`, { icon: iconFrom(iconId), notifications: { mode: "silent" } }),
				);
			}
		}
		return { action: "updated", key, pageId: existing.id };
	}

	const iconId = await brandIcon(ctx, feed, prefix);
	const created = await ctx.step(`${prefix}create-changelog-page`, async () =>
		withIconFallback((withIcon) => notion("POST", "/pages", {
			parent: { type: "data_source_id", data_source_id: DATA_SOURCE_ID },
			...(iconId && withIcon ? { icon: iconFrom(iconId) } : {}),
			properties: {
				Name: { title: [{ text: { content: title } }] },
				Product: { select: { name: feed.product } },
				"Entry Date": { date: { start: date } },
				URL: { url: item.link || null },
				Key: { rich_text: [{ text: { content: key } }] },
			},
			markdown: body,
			notifications: { mode: "silent" },
		})),
	);
	return { action: "created", key, pageId: created.id as string };
}

const workflow = defineDurable({
	name: "product-changelogs-rss",
	inputSchema: InputSchema,
	run: async (ctx, rawInput) => {
		const input = InputSchema.parse(rawInput);

		if (input.backfill_feed_url) {
			const feedUrl = input.backfill_feed_url;
			const feed = FEEDS[feedUrl];
			if (!feed) throw new Error(`unknown feed ${feedUrl}`);
			const items: Item[] = await ctx.step("read-feed", async () => {
				const res = await sdk.fetch(feedUrl, { method: "GET" });
				if (!res.ok) throw new Error(`${feedUrl} → ${res.status}`);
				return parseRssItems(await res.text());
			});
			const todo = items.slice(0, input.backfill_limit ?? items.length);
			const results: Record<string, unknown>[] = [];
			for (const [i, item] of todo.entries()) {
				results.push(await processItem(ctx, feed, item, `${i}-`));
			}
			const count = (a: string) => results.filter((r) => r.action === a).length;
			return {
				backfill: feedUrl,
				items: todo.length,
				created: count("created"),
				updated: count("updated"),
				skipped: todo.length - count("created") - count("updated"),
			};
		}

		const feed = FEEDS[input.feed_url ?? ""];
		if (!feed) return { skipped: true, reason: `unknown feed ${input.feed_url}` };
		return processItem(ctx, feed, {
			title: input.title ?? "",
			link: input.link ?? "",
			pubDate: input.pubDate ?? "",
		});
	},
});

export default workflow;
