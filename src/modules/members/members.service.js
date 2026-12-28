const db = require('../../db');
const ApiError = require('../../utils/ApiError');
const { publicName } = require('../artwork/artwork.service');
const series = require('../series/series.service');
const { isCreativeInvestor } = require('../membership/creativeInvestor');
const art = require('../art/art.service');
const push = require('../push/push.service');
const adoption = require('../adoption/adoption.service');

// Collectors and Creative Investors: who may offer on an Explorer's Level 1.
const isInvestor = (user) =>
  isCreativeInvestor(user) || (user.status === 'member' && user.membershipType === 'collector');

/**
 * Member profiles, opened from search in Discover. Anyone signed in sees a member's name, photo, bio,
 * country, membership, how many readings they have, and every emblem set they hold (their NFTs among
 * them): emblems are public. What stays locked until the member approves the viewer's request is the
 * words: their readings' questions and interpretations. A member never sees the profile of someone who
 * has blocked them.
 */

const MEMBERSHIP_TITLES = { explorer: 'Explorer', creator: 'Creator', collector: 'Collector' };

const publicUser = (u) => ({ id: u.id, name: publicName(u.name), avatarUrl: u.avatarUrl ?? null });

/** "Creator", "Member" or "Apprentice". */
const roleOf = (user) =>
  isCreativeInvestor(user)
    ? 'Creative Investor'
    : user.status === 'member'
    ? MEMBERSHIP_TITLES[user.membershipType] ?? 'Member'
    : 'Apprentice';

/** Where the viewer stands: 'self', 'approved', 'pending', 'denied' or 'none'. */
async function accessOf(owner, viewer) {
  if (owner.id === viewer.id) return 'self';
  const access = await db.members.findAccess(owner.id, viewer.id);
  return access?.status ?? 'none';
}

/** A reachable member, or a 404 (also when they have blocked the viewer). */
async function reachableMember(viewer, id) {
  const user = await db.users.findById(id);
  if (!user || !['probation', 'member'].includes(user.status)) {
    throw ApiError.notFound('MEMBER_NOT_FOUND', 'Member not found.');
  }
  if (id !== viewer.id) {
    const { byY: blockedMe } = await db.dms.blocksBetween(viewer.id, id);
    if (blockedMe) throw ApiError.notFound('MEMBER_NOT_FOUND', 'Member not found.');
  }
  return user;
}

/**
 * A member's profile: { member, stats, access, seesMine, dm, blocked, emblems, nfts, adoptable, myOffers,
 * readings? }. seesMine: the viewer approved this member to read their own readings (see revoke).
 * emblems (every set with an emblem earned, NFTs included), nfts and adoptable (open to adoption) are
 * public; readings only for the member themself and viewers they approved.
 */
async function profile(viewer, id) {
  const user = await reachableMember(viewer, id);
  const [stats, access, theirs, thread, blocks] = await Promise.all([
    db.members.stats(id),
    accessOf(user, viewer),
    id === viewer.id ? null : db.members.findAccess(viewer.id, id),
    id === viewer.id ? null : db.dms.findThreadBetween(viewer.id, id),
    id === viewer.id ? { byX: false } : db.dms.blocksBetween(viewer.id, id),
  ]);
  const open = access === 'self' || access === 'approved';
  let dm = { state: 'none', threadId: null };
  if (thread) {
    const mine = thread.requestedBy === viewer.id;
    const state =
      thread.status === 'accepted' ? 'connected' : thread.status === 'pending' && !mine ? 'incoming' : mine ? 'requested' : 'none';
    dm = { state, threadId: state === 'none' ? null : thread.id };
  }
  // A Creator's art for sale is public: anyone who can see the profile can buy it.
  const artworks = await art.byCreator(viewer, id);
  // Emblems are public: every set with an emblem earned. Their readings are not.
  const [owned, adoptable] = await Promise.all([series.list(id), adoption.openOnProfile(id)]);
  const emblems = owned.filter((s) => s.revealedCount > 0 && s.artworkKey !== series.NO_ARTWORK);
  const nfts = emblems.filter((s) => s.convertedAt);
  // An Explorer's completed Level 1 series, open to an investor's offer before it is an NFT (see offers).
  const commissionable =
    id === viewer.id || !series.isExplorer(user) || !isInvestor(viewer)
      ? []
      : emblems.filter((s) => s.length === 3 && s.status === 'completed' && !s.convertedAt && !s.acquired);
  // Auctioned unconverted without a buyer: open to offers, like the NFTs.
  const parked = series.isExplorer(user) ? [] : emblems.filter((s) => s.parked);
  const result = {
    art: artworks,
    emblems,
    nfts,
    commissionable,
    adoptable,
    // The viewer's own offers waiting on these NFTs (and Level 1 series): { [seriesId]: { id, amount } }.
    myOffers:
      id === viewer.id
        ? {}
        : Object.fromEntries(
            Object.entries(await db.offers.pendingByBuyer(viewer.id, [...nfts, ...commissionable, ...parked].map((s) => s.id))).map(([sid, o]) => [
              sid,
              { id: o.id, amount: o.amount },
            ]),
          ),
    member: {
      ...publicUser({ id: user.id, name: user.name, avatarUrl: user.profile.avatarUrl }),
      bio: user.profile.bio ?? '',
      country: user.profile.country ?? null,
      role: roleOf(user),
      joinedAt: user.createdAt,
    },
    stats,
    access,
    seesMine: theirs?.status === 'approved',
    dm,
    blocked: blocks.byX ? 'by_me' : null,
  };
  if (!open) return result;
  const readings = await db.members.readings(id);
  return {
    ...result,
    readings: readings.map((r) => ({
      id: r.id,
      clue: r.clue,
      question: r.question,
      generatedAt: r.generatedAt,
      coherent: r.verdict === 'pass',
      interpretation: r.interpretation ?? '',
    })),
  };
}

/** Asks a member to see their readings and NFTs. Resolves to { access }. */
async function requestAccess(viewer, id) {
  if (id === viewer.id) throw ApiError.badRequest('OWN_PROFILE', 'This is your own profile.');
  await reachableMember(viewer, id);
  const { byX: blockedThem } = await db.dms.blocksBetween(viewer.id, id);
  if (blockedThem) throw ApiError.conflict('YOU_BLOCKED', 'You have blocked this member.');
  const access = await db.members.requestAccess(id, viewer.id);
  if (access.status === 'pending') {
    push.notify(id, {
      category: 'messages',
      title: `${publicName(viewer.name)} asks to see your readings and NFTs`,
      body: 'Approve or deny the request.',
      data: { screen: 'Reminders' },
    });
  }
  return { access: access.status };
}

/** Requests to see the user's profile, waiting for an answer: { requests: [{ id, createdAt, viewer }] }. */
async function pendingRequests(owner) {
  const rows = await db.members.pendingFor(owner.id);
  return { requests: rows.map((r) => ({ id: r.id, createdAt: r.createdAt, viewer: publicUser(r.viewer) })) };
}

/** Approves or denies a request to see the user's profile. Resolves to { status }. */
async function answer(owner, requestId, approve) {
  const updated = await db.members.answerAccess(owner.id, requestId, approve ? 'approved' : 'denied');
  if (!updated) throw ApiError.notFound('REQUEST_NOT_FOUND', 'Request not found.');
  if (approve && updated.viewerId) {
    push.notify(updated.viewerId, {
      category: 'messages',
      title: `${publicName(owner.name)} let you see their profile`,
      body: 'Their readings and NFTs are open to you.',
      data: { screen: 'MemberProfile', params: { userId: owner.id, name: publicName(owner.name) } },
    });
  }
  return { status: updated.status };
}

/** Takes back a viewer's access to the user's readings and NFTs. */
async function revoke(owner, viewerId) {
  await db.members.revokeAccess(owner.id, viewerId);
  return { revoked: true };
}

module.exports = { profile, requestAccess, pendingRequests, answer, revoke };
