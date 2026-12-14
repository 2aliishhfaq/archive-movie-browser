/**
 * Archive.org's public search is not aware of ReelBox's curated database categories.
 * A category page must remain category-correct rather than showing unrelated Archive items.
 */
export function getArchiveCatalogFallbackBlockReason(searchParams) {
  const category = String(searchParams?.get?.('category') || '').trim();
  return category
    ? `The "${category}" collection is temporarily unavailable. Please try again shortly.`
    : null;
}
