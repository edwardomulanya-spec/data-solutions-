export interface ScopedOfferLike {
  storeId?: string | null;
  storeSlug?: string | null;
  storeOwnerUid?: string | null;
}

export interface ScopedStoreLike {
  id: string;
  slug?: string | null;
  ownerUid?: string | null;
}

export function isMainStoreOffer(offer: ScopedOfferLike | null | undefined): boolean {
  if (!offer) return false;
  const sid = typeof offer.storeId === 'string' ? offer.storeId.trim() : '';
  const sslug = typeof offer.storeSlug === 'string' ? offer.storeSlug.trim() : '';
  return (!sid || sid.toLowerCase() === 'main') && !sslug;
}

export function doesOfferBelongToStore(
  offer: ScopedOfferLike | null | undefined,
  store: ScopedStoreLike | null | undefined
): boolean {
  if (!offer || !store) return false;
  const sid = typeof offer.storeId === 'string' ? offer.storeId.trim() : '';
  const sslug = typeof offer.storeSlug === 'string' ? offer.storeSlug.trim().toLowerCase() : '';
  const targetId = String(store.id || '').trim();
  const targetSlug = String(store.slug || '').trim().toLowerCase();

  if (sid && sid.toLowerCase() !== 'main') {
    return sid === targetId || (Boolean(targetSlug) && sid.toLowerCase() === targetSlug);
  }
  if (!sid && sslug && targetSlug) {
    return sslug === targetSlug;
  }
  return false;
}
