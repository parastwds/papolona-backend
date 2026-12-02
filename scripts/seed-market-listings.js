/**
 * Development testing only: puts other members' completed series up for sale on the marketplace, in the
 * database in DATABASE_URL, so buying and bidding can be tried.
 *
 *   node scripts/seed-market-listings.js [open] [auction]      (defaults: 4 open, 2 in auction)
 *
 * Picks completed, unconverted Level 1–4 series (not the test tier accounts' own), converts each into an
 * NFT (its conversion fee is credited first, so the seller's wallet ends where it was) and lists it at
 * Papolona's suggested price:
 * - `open` listings have their Collectors' auction already over: everyone sees them and can buy.
 * - `auction` listings are in their Collectors' auction for AUCTION_COLLECTOR_DAYS: only Collectors see
 *   them, and can bid.
 * Refuses to run in production.
 */

const { and, eq, isNull, inArray, notInArray, desc } = require('drizzle-orm');
const env = require('../src/config/env');
const db = require('../src/db');
const { db: drizzle } = require('../src/db/postgres/connection');
const { nftSeries, users } = require('../src/db/postgres/schema');
const series = require('../src/modules/series/series.service');

const DAY = 24 * 60 * 60 * 1000;
// The accounts testers sign in as: their own series stay theirs.
const TEST_ACCOUNTS = [
  'apprentice@papolona.test',
  'explorer@papolona.test',
  'collector2@papolona.test',
  'creator@papolona.test',
  'collector@papolona.test',
];

async function main() {
  if (env.NODE_ENV === 'production') throw new Error('Refusing to change listings in production.');
  const openCount = Number(process.argv[2] ?? 4);
  const auctionCount = Number(process.argv[3] ?? 2);
  await db.connect(env.DATABASE_URL);

  const testers = await drizzle().select({ id: users.id }).from(users).where(inArray(users.email, TEST_ACCOUNTS));
  const candidates = await drizzle()
    .select({ id: nftSeries.id, userId: nftSeries.userId, length: nftSeries.length })
    .from(nftSeries)
    .where(
      and(
        eq(nftSeries.status, 'completed'),
        isNull(nftSeries.convertedAt),
        inArray(nftSeries.length, [3, 6, 12, 24]),
        testers.length ? notInArray(nftSeries.userId, testers.map((t) => t.id)) : undefined,
      ),
    )
    .orderBy(desc(nftSeries.completedAt))
    .limit(openCount + auctionCount);
  if (candidates.length < openCount + auctionCount) {
    console.log(`Only ${candidates.length} series to list.`);
  }

  const now = new Date();
  for (const [i, s] of candidates.entries()) {
    const price = series.conversionPrice(s.length).amountCents;
    // Credit the fee first so converting leaves the seller's wallet as it was.
    await db.users.addToWallet(s.userId, price);
    const converted = await db.series.convert(s.userId, s.id, 'keep', { price }, now);
    if (!converted) continue;
    const open = i < openCount;
    const listing = await db.market.create(
      {
        seriesId: s.id,
        sellerId: s.userId,
        priceCents: price,
        currency: 'PNY',
        // Open listings: their auction ended a day ago. Auction listings: it runs its full length.
        collectorsUntil: open ? new Date(now.getTime() - DAY) : new Date(now.getTime() + env.AUCTION_COLLECTOR_DAYS * DAY),
      },
      now,
    );
    const seller = await db.users.findById(s.userId);
    console.log(
      `${open ? 'open   ' : 'auction'}  ${seller.name.padEnd(16)} ${String(s.length).padStart(2)} readings  ` +
        `${price.toLocaleString('en')} pennies  listing ${listing.id}`,
    );
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => db.disconnect());
