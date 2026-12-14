// Rule-id namespaces owned by Catalog Guard. GEO audits never touch action items in these namespaces (a site audit
// does not re-check products, so their absence from an audit result says nothing about them).
export const CATALOG_RULE_PREFIXES = ["product.", "compliance.", "supplement.", "catalog.", "accuracy."] as const;

export const isCatalogRule = (ruleId: string | null | undefined): boolean =>
  !!ruleId && CATALOG_RULE_PREFIXES.some((p) => ruleId.startsWith(p));
