// Enum-like domain values. Stored as String columns (portable between SQLite
// and PostgreSQL) and validated at the API boundary with zod.

export const CRAWL_STATUSES = ["queued", "running", "completed", "failed", "cancelled"] as const;
export const AUDIT_STATUSES = ["pending", "running", "completed", "failed", "cancelled"] as const;
export const CRAWL_TRIGGERS = ["manual", "scheduled", "api"] as const;

export const ENTITY_TYPES = [
  "Page",
  "Product",
  "Category",
  "FAQ",
  "Organization",
  "Author",
  "Brand",
  "Article",
  "Concept",
  "Person",
  "Question",
  "Offer",
  "WikidataEntity",
] as const;

export const RELATION_TYPES = [
  "links_to",
  "has_category",
  "contains_product",
  "written_by",
  "mentions_entity",
  "answers_question",
  "same_as",
  "part_of",
  "has_brand",
  "has_offer",
  "published_by",
  "related_product",
] as const;

export const LLM_MODELS = ["chatgpt", "gemini", "claude", "perplexity", "copilot", "other"] as const;
export const CITATION_STATUSES = ["cited", "mentioned", "none"] as const;

/** product / accuracy / compliance: Catalog Guard findings (per-product checks, manufacturer differences, regulation). */
export const ACTION_CATEGORIES = ["crawler", "schema", "content", "authority", "technical", "product", "accuracy", "compliance"] as const;
export const ACTION_IMPACTS = ["high", "medium", "low"] as const;
export const ACTION_EFFORTS = ["high", "medium", "low"] as const;
/** verifying = the linked task was marked done and EchoRank is re-checking the page before resolving the item. */
export const ACTION_STATUSES = ["open", "in_progress", "verifying", "resolved", "dismissed"] as const;

export const REPORT_FREQUENCIES = ["daily", "weekly"] as const;
export const SUBMISSION_STATUSES = ["queued", "sent", "failed"] as const;

export type CrawlStatus = (typeof CRAWL_STATUSES)[number];
export type AuditStatus = (typeof AUDIT_STATUSES)[number];
export type EntityType = (typeof ENTITY_TYPES)[number];
export type RelationType = (typeof RELATION_TYPES)[number];
export type LlmModel = (typeof LLM_MODELS)[number];
export type CitationStatus = (typeof CITATION_STATUSES)[number];
export type ActionCategory = (typeof ACTION_CATEGORIES)[number];
export type ActionImpact = (typeof ACTION_IMPACTS)[number];
export type ActionEffort = (typeof ACTION_EFFORTS)[number];
export type ActionStatus = (typeof ACTION_STATUSES)[number];
export type ReportFrequency = (typeof REPORT_FREQUENCIES)[number];

// ---- AI distribution (GENE-97) ----
/** Per-URL notification channels. Google Search Console sitemap submits are site-level, not queued per URL. */
export const QUEUE_CHANNELS = ["indexnow", "google_indexing"] as const;
export const QUEUE_STATUSES = ["pending", "processing", "sent", "failed", "skipped"] as const;
export const CHANGE_REASONS = ["created", "updated", "deleted"] as const;
/** PlatformSubmission.platform values written by the distribution engine. */
export const SUBMISSION_PLATFORMS = ["indexnow", "google_indexing", "google_search_console", "webhook"] as const;
export const SYNDICATION_FREQUENCIES = ["daily", "weekly"] as const;

export type QueueChannel = (typeof QUEUE_CHANNELS)[number];
export type QueueStatus = (typeof QUEUE_STATUSES)[number];
export type ChangeReason = (typeof CHANGE_REASONS)[number];
export type SubmissionPlatform = (typeof SUBMISSION_PLATFORMS)[number];

// ---- GEO Stage 2 persistence (GENE-109) ----
export const AUTOGEO_RULE_TYPES = [
  "stats", "quotes", "citations", "answer_capsule", "tone", "keyword_stuffing", "comparison_table",
] as const;
/** superseded = a newer analysis of the same page no longer proposes it. */
export const SUGGESTION_STATUSES = ["pending", "applied", "dismissed", "superseded"] as const;
export const QUERY_INTENTS = ["informational", "comparative", "transactional", "reputation"] as const;
export const QUERY_LANGUAGES = ["tr", "en"] as const;
export const QUERY_SOURCES = ["template", "manual", "llm"] as const;
export const QUERY_STATUSES = ["active", "archived"] as const;

export type AutoGeoRuleType = (typeof AUTOGEO_RULE_TYPES)[number];
export type SuggestionStatus = (typeof SUGGESTION_STATUSES)[number];
export type QueryIntent = (typeof QUERY_INTENTS)[number];
export type QueryLanguage = (typeof QUERY_LANGUAGES)[number];

// ---- Catalog Guard ----
export const SEVERITIES = ["critical", "major", "minor"] as const;
export const PRODUCT_KINDS = ["cosmetic", "supplement", "medical_device", "other"] as const;
export const PRODUCT_STATUSES = ["active", "removed", "unreachable"] as const;
export const MONITOR_KINDS = ["discovery", "product_check", "manufacturer", "site_audit", "task_sync", "digest"] as const;
export const MONITOR_RUN_STATUSES = ["running", "completed", "partial", "failed", "window_closed"] as const;
export const NOTIFICATION_KINDS = ["finding", "digest", "verification_failed", "verification_passed", "task_overdue", "run_summary", "marketing"] as const;
export const NOTIFICATION_SEVERITIES = ["critical", "major", "minor", "info"] as const;
export const NOTIFICATION_CHANNELS = ["in_app", "email", "webhook", "nextcloud_talk", "nextcloud_notify"] as const;
export const TASK_PROVIDERS = ["workhub", "nextcloud_deck"] as const;
export const BRAND_DISCOVERY_STATUSES = ["pending", "searching", "found", "needs_review", "not_found", "overridden"] as const;
export const COMPARE_FREQUENCIES = ["window", "daily", "weekly", "monthly"] as const;
export const MATCH_METHODS = ["gtin", "family_size", "llm", "manual"] as const;
export const MATCH_STATUSES = ["suggested", "confirmed", "rejected"] as const;
export const SOURCE_TYPES = ["brand_site", "open_beauty_facts", "open_food_facts", "manual"] as const;
export const DISCREPANCY_STATUSES = ["open", "accepted", "ignored", "resolved"] as const;

export type Severity = (typeof SEVERITIES)[number];
export type ProductKind = (typeof PRODUCT_KINDS)[number];
export type MonitorKind = (typeof MONITOR_KINDS)[number];
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];
export type NotificationSeverity = (typeof NOTIFICATION_SEVERITIES)[number];
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];
export type TaskProviderId = (typeof TASK_PROVIDERS)[number];
export type CompareFrequency = (typeof COMPARE_FREQUENCIES)[number];
