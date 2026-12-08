import {
  profileSchema,
  type CreatorProfile,
  type ProfileView,
  type ReferralView,
} from '@agenthub/shared';
import { Hono } from 'hono';
import { C, uniqueId, type CatalogEntry, type ReferralLinkDoc, type UserDoc } from '../db/model';
import { AlreadyExistsError, WriteBatch, type Reader } from '../db/store';
import type { AppEnv } from '../env';
import { readCatalog, toSummaries } from '../lib/catalog';
import { HttpError, parseJson } from '../lib/http';
import { newReferralCode } from '../lib/growth';
import { authOf, isSafeId, limitOrThrow } from '../lib/route-utils';
import { requireAuth } from '../middleware/authz';

export const profileRoutes = new Hono<AppEnv>();
export const creatorsRoutes = new Hono<AppEnv>();
export const referralsRoutes = new Hono<AppEnv>();

const WRITES = { limit: 30, windowSec: 600 };

async function loadProfile(db: Reader, userId: string): Promise<ProfileView> {
  const u = await db.get<UserDoc>(C.users, userId);
  return {
    handle: u?.handle ?? null,
    displayName: u?.displayName ?? null,
    bio: u?.bio ?? null,
    public: u?.profilePublic === true,
  };
}

profileRoutes.use('*', requireAuth);

profileRoutes.get('/', async (c) => c.json(await loadProfile(c.var.db, authOf(c).user.id)));

profileRoutes.put('/', async (c) => {
  const a = authOf(c);
  const body = await parseJson(c, profileSchema);
  const db = c.var.db;
  await limitOrThrow(db, `profile:write:${a.user.id}`, WRITES.limit, WRITES.windowSec);
  try {
    await db.tx(async (t) => {
      const u = await t.get<UserDoc>(C.users, a.user.id);
      if (!u) throw new HttpError(404, 'not_found');
      const next = {
        handle: body.handle === undefined ? u.handle : body.handle,
        displayName: body.displayName ?? u.displayName,
        bio: body.bio === undefined ? u.bio : body.bio,
        public: body.public ?? u.profilePublic,
      };
      if (next.public && !next.handle) {
        throw new HttpError(422, 'handle_required', 'A public profile needs a handle');
      }
      // Handle único: a trava `uniques/handle:<h>` troca de dono junto com o perfil.
      if (next.handle !== u.handle) {
        if (next.handle) {
          t.create(C.uniques, uniqueId('handle', next.handle), {
            id: uniqueId('handle', next.handle),
            ref: u.id,
            createdAt: Date.now(),
          });
        }
        if (u.handle) t.delete(C.uniques, uniqueId('handle', u.handle));
      }
      t.update(C.users, u.id, {
        handle: next.handle,
        displayName: next.displayName,
        bio: next.bio,
        profilePublic: next.public,
        updatedAt: Date.now(),
      });
    });
  } catch (err) {
    if (err instanceof AlreadyExistsError) {
      throw new HttpError(409, 'handle_taken', 'Handle already in use');
    }
    throw err;
  }
  return c.json(await loadProfile(db, a.user.id));
});

// ---------------------------------------------------- criador (público, opt-in)

creatorsRoutes.get('/:handle', async (c) => {
  const db = c.var.db;
  const handle = c.req.param('handle').toLowerCase();
  const [p] = isSafeId(handle)
    ? await db.query<UserDoc>(C.users, {
        where: [
          ['handle', '==', handle],
          ['profilePublic', '==', true],
        ],
        limit: 1,
      })
    : [];
  if (!p || !p.handle) throw new HttpError(404, 'not_found');
  const entries: CatalogEntry[] = (await readCatalog(db))
    .filter((e) => e.creatorUserId === p.id)
    .sort((x, y) => y.createdAt - x.createdAt || (x.id < y.id ? -1 : 1))
    .slice(0, 50);
  const body: CreatorProfile = {
    handle: p.handle,
    displayName: p.displayName ?? p.handle,
    bio: p.bio,
    agents: await toSummaries(db, entries, c.var.auth?.user.id ?? null),
  };
  return c.json(body);
});

// ------------------------------------------------------------ indicação por link

referralsRoutes.use('*', requireAuth);

referralsRoutes.get('/me', async (c) => {
  const a = authOf(c);
  const db = c.var.db;
  let link = await db.get<ReferralLinkDoc>(C.referralLinks, a.user.id);
  if (!link) {
    // Corrida entre abas: o link tem o id do usuário (um por pessoa) e o código tem trava única.
    const now = Date.now();
    const code = newReferralCode();
    const doc: ReferralLinkDoc = { id: a.user.id, userId: a.user.id, code, createdAt: now };
    const b = new WriteBatch()
      .create(C.referralLinks, a.user.id, doc)
      .create(C.uniques, uniqueId('referral-code', code), {
        id: uniqueId('referral-code', code),
        ref: a.user.id,
        createdAt: now,
      });
    try {
      await db.commit(b.writes);
    } catch (err) {
      if (!(err instanceof AlreadyExistsError)) throw err;
    }
    link = await db.get<ReferralLinkDoc>(C.referralLinks, a.user.id);
  }
  if (!link) throw new HttpError(500, 'internal_error');
  const [signups, converted] = await Promise.all([
    db.count(C.referrals, [['referrerUserId', '==', a.user.id]]),
    db.count(C.referrals, [
      ['referrerUserId', '==', a.user.id],
      ['status', '==', 'converted'],
    ]),
  ]);
  const body: ReferralView = {
    code: link.code,
    path: `/?ref=${link.code}`,
    signups,
    converted,
  };
  return c.json(body);
});
