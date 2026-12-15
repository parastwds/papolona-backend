const env = require('../../config/env');

/**
 * The Dutch auction: a listing opens to Collectors at the seller's starting price (startPriceCents), which
 * drops by equal steps every AUCTION_STEP_MINUTES until the auction ends (collectorsUntil, AUCTION_COLLECTOR_DAYS
 * after listing) at the floor (priceCents, AUCTION_FLOOR_MULTIPLE times the conversion price). The first
 * Collector to buy pays the price at that moment. With no buyer by then it stays for sale to everyone at
 * the floor. Listings from before the Dutch auction have no startPriceCents: they were ascending auctions.
 */

const MINUTE = 60 * 1000;

/** Whether a listing is a Dutch auction. */
const isDutch = (listing) => listing?.startPriceCents != null;

// The steps the price takes from start to floor, and how many it has taken at `now`.
function stepsOf(listing, now) {
  const start = new Date(listing.createdAt).getTime();
  const end = new Date(listing.collectorsUntil ?? listing.createdAt).getTime();
  const step = env.AUCTION_STEP_MINUTES * MINUTE;
  const total = Math.max(1, Math.floor((end - start) / step));
  const taken = Math.min(total, Math.max(0, Math.floor((now.getTime() - start) / step)));
  return { start, end, step, total, taken };
}

const priceAfter = (listing, taken, total) =>
  Math.round(listing.startPriceCents - ((listing.startPriceCents - listing.priceCents) * taken) / total);

/** What the listing costs at `now`: the dropping price during a Dutch auction, else its price. */
function currentPrice(listing, now = new Date()) {
  if (!isDutch(listing) || listing.status !== 'active') return listing.priceCents;
  const { end, total, taken } = stepsOf(listing, now);
  if (now.getTime() >= end) return listing.priceCents;
  return priceAfter(listing, taken, total);
}

/** The next drop during a Dutch auction: { at, priceCents }, or null once it is at the floor. */
function nextDrop(listing, now = new Date()) {
  if (!isDutch(listing) || listing.status !== 'active') return null;
  const { start, end, step, total, taken } = stepsOf(listing, now);
  if (now.getTime() >= end || taken >= total) return null;
  const at = Math.min(end, start + (taken + 1) * step);
  return { at: new Date(at), priceCents: at >= end ? listing.priceCents : priceAfter(listing, taken + 1, total) };
}

/** The floor and the suggested start for a series whose conversion costs `conversionCents`. */
const pricesFor = (conversionCents) => ({
  floorCents: conversionCents * env.AUCTION_FLOOR_MULTIPLE,
  suggestedStartCents: conversionCents * env.AUCTION_START_MULTIPLE,
});

module.exports = { isDutch, currentPrice, nextDrop, pricesFor };
