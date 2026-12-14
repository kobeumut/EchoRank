-- Catalog Guard: "|ruleA|ruleB|" list of the rules that fired on the last check (cheap catalog-wide counting).
ALTER TABLE "Product" ADD COLUMN "ruleIds" TEXT;
