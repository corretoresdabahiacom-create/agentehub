import {
  profileSchema,
  type CreatorProfile,
  type ProfileView,
  type ReferralView,
} from '@agenthub/shared';
import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { HttpError, parseJson } from '../lib/http';
import { newReferralCode } from '../lib/growth';
import { authOf, limitOrThrow } from '../lib/route-utils';
import { requireAuth } from '../middleware/authz';
import { SUMMARY_COLUMNS, toSummaries, VISIBLE, type AgentRow } from './agents';

export const profileRoutes = new Hono<AppEnv>();
export const creatorsRoutes = new Hono<AppEnv>();
export const referralsRoutes = new Hono<AppEnv>();

const WRITES = { limit: 30, windowSec: 600 };

async function loadProfile(db: D1Database, userId: string): Promise<ProfileView> {
  const r = await db
    .prepare(
      'SELECT handle, display_name, bio, profile_public FROM user_profiles WHERE user_id = ?',
    )
    .bind(userId)
    .first<{
      handle: string | null;
      display_name: string | null;
      bio: string | null;
      profile_public: number;
    }>();
  return {
    handle: r?.handle ?? null,
    displayName: r?.display_name ?? null,
    bio: r?.bio ?? null,
    public: r?.profile_public === 1,
  };
}

profileRoutes.use('*', requireAuth);

profileRoutes.get('/', async (c) => c.json(await loadProfile(c.env.DB, authOf(c).user.id)));

profileRoutes.put('/', async (c) => {
  const a = authOf(c);
  const body = await parseJson(c, profileSchema);
  const db = c.env.DB;
  await limitOrThrow(db, `profile:write:${a.user.id}`, WRITES.limit, WRITES.windowSec);
  const cur = await loadProfile(db, a.user.id);
  const next = {
    handle: body.handle === undefined ? cur.handle : body.handle,
    displayName: body.displayName ?? cur.displayName,
    bio: body.bio === undefined ? cur.bio : body.bio,
    public: body.public ?? cur.public,
  };
  if (next.public && !next.handle) {
    throw new HttpError(422, 'handle_required', 'A public profile needs a handle');
  }
  try {
    await db
      .prepare(
        `UPDATE user_profiles SET handle = ?1, display_name = ?2, bio = ?3, profile_public = ?4, updated_at = ?5
         WHERE user_id = ?6`,
      )
      .bind(next.handle, next.displayName, next.bio, next.public ? 1 : 0, Date.now(), a.user.id)
      .run();
  } catch (err) {
    if (
      String(err instanceof Error ? `${err.message} ${String(err.cause)}` : err).includes('UNIQUE')
    ) {
      throw new HttpError(409, 'handle_taken', 'Handle already in use');
    }
    throw err;
  }
  return c.json(await loadProfile(db, a.user.id));
});

// ---------------------------------------------------- criador (público, opt-in)

creatorsRoutes.get('/:handle', async (c) => {
  const db = c.env.DB;
  const p = await db
    .prepare(
      `SELECT user_id, handle, display_name, bio FROM user_profiles
       WHERE handle = ? AND profile_public = 1`,
    )
    .bind(c.req.param('handle').toLowerCase())
    .first<{ user_id: string; handle: string; display_name: string | null; bio: string | null }>();
  if (!p) throw new HttpError(404, 'not_found');
  const { results } = await db
    .prepare(
      `SELECT ${SUMMARY_COLUMNS} FROM agents a
       WHERE a.creator_user_id = ? AND ${VISIBLE} ORDER BY a.created_at DESC, a.id LIMIT 50`,
    )
    .bind(p.user_id)
    .all<AgentRow>();
  const body: CreatorProfile = {
    handle: p.handle,
    displayName: p.display_name ?? p.handle,
    bio: p.bio,
    agents: await toSummaries(db, results, c.var.auth?.user.id ?? null),
  };
  return c.json(body);
});

// ------------------------------------------------------------ indicação por link

referralsRoutes.use('*', requireAuth);

referralsRoutes.get('/me', async (c) => {
  const a = authOf(c);
  const db = c.env.DB;
  let link = await db
    .prepare('SELECT code FROM referrals WHERE referrer_user_id = ? AND referred_user_id IS NULL')
    .bind(a.user.id)
    .first<{ code: string }>();
  if (!link) {
    // Corrida entre abas: o índice único parcial garante uma única linha-link; relê em caso de conflito.
    await db
      .prepare(
        `INSERT OR IGNORE INTO referrals (id, referrer_user_id, code, status, created_at)
         VALUES (?1, ?2, ?3, 'pending', ?4)`,
      )
      .bind(crypto.randomUUID(), a.user.id, newReferralCode(), Date.now())
      .run();
    link = await db
      .prepare('SELECT code FROM referrals WHERE referrer_user_id = ? AND referred_user_id IS NULL')
      .bind(a.user.id)
      .first<{ code: string }>();
  }
  if (!link) throw new HttpError(500, 'internal_error');
  const stats = await db
    .prepare(
      `SELECT COUNT(*) AS signups, COALESCE(SUM(status = 'converted'), 0) AS converted
       FROM referrals WHERE referrer_user_id = ? AND referred_user_id IS NOT NULL`,
    )
    .bind(a.user.id)
    .first<{ signups: number; converted: number }>();
  const body: ReferralView = {
    code: link.code,
    path: `/?ref=${link.code}`,
    signups: stats?.signups ?? 0,
    converted: stats?.converted ?? 0,
  };
  return c.json(body);
});
