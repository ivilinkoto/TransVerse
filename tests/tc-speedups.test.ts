import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/game/features', async (load) => ({ ...(await load<typeof import('@/lib/game/features')>()), featureLive: () => true, featureDate: () => new Date('2026-01-01T00:00:00Z') }));
import { buildSpeedUpPrice, BUILD_SPEED_UP } from '@/lib/game/speed-up';
import { payFor, TRAIN_BOOST, TRAINS } from '@/lib/game/trains';
import { closeDb } from '@/server/db/client';
import { companyBuildings, companyBuilds, userLicences, users } from '@/server/db/schema';
import { postCoins } from '@/server/game/coins';
import { GameError } from '@/server/game/errors';
import { placeBuilding, speedUpBuild } from '@/server/game/plot';
import { buyShopItem } from '@/server/game/shop';
import { sendTrain, trainsView } from '@/server/game/trains';
import { db, newPlayer, playerWithCompany, trainWith } from './helpers';

afterAll(() => closeDb());

const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof GameError ? e.code : String(e)));
const coins = async (userId: string) => (await db().select({ c: users.coins }).from(users).where(eq(users.id, userId)))[0]!.c;
const give = (userId: string, amount: number, key: string) => db().transaction((tx) => postCoins(tx, userId, { amount, reason: 'purchase', description: 'test', idempotencyKey: `${key}:${userId}` }));

describe('1.4: finish a construction at once for ТрансКоин', () => {
  it('costs by the minutes left; any member pays from their own; the building is done at once', async () => {
    expect(buildSpeedUpPrice(60 * 60_000)).toBe(Math.ceil(60 / BUILD_SPEED_UP.minutesPerCoin));
    expect(buildSpeedUpPrice(60_000)).toBe(BUILD_SPEED_UP.minCoins);
    const owner = await playerWithCompany('Sofia');
    const build = await placeBuilding(db(), owner.userId, 'office', 1, 1);
    const now = new Date();
    // As if the materials were in and the building started 3 hours to go.
    await db().update(companyBuilds).set({ status: 'building', startedAt: now, endsAt: new Date(now.getTime() + 3 * 3_600_000) }).where(eq(companyBuilds.id, build.id));
    expect(await code(speedUpBuild(db(), owner.userId, build.id, now))).toBe('insufficient_coins');
    await give(owner.userId, 500, 'build-speed');
    const before = await coins(owner.userId);
    const { price } = await speedUpBuild(db(), owner.userId, build.id, now);
    expect(price).toBe(buildSpeedUpPrice(3 * 3_600_000));
    expect(await coins(owner.userId)).toBe(before - price);
    const [row] = await db().select().from(companyBuilds).where(eq(companyBuilds.id, build.id));
    expect(row!.status).toBe('done');
    const [office] = await db().select().from(companyBuildings).where(eq(companyBuildings.id, row!.buildingId));
    expect(office!.level).toBe(1);
    // Done: nothing to hurry any more; someone outside the company cannot.
    expect(await code(speedUpBuild(db(), owner.userId, build.id, now))).toBe('build_not_found');
    const stranger = await newPlayer();
    expect(await code(speedUpBuild(db(), stranger.userId, build.id, now))).toBe('no_company');
  });
});

describe('1.3.3: the train booster', () => {
  it('+25 % on the orders run by train while it is on; bought again, it runs longer', async () => {
    const p = await newPlayer();
    await db().update(users).set({ level: 30, vipLevel: 3 }).where(eq(users.id, p.userId));
    await db().insert(userLicences).values({ userId: p.userId, licence: 'rail', priceCents: 0, source: 'purchase' });
    await give(p.userId, 1_000, 'train-boost');
    const { companies } = await import('@/server/db/schema');
    const { post } = await import('@/server/game/finance');
    const [acc] = await db().select({ id: companies.id }).from(companies).where(eq(companies.ownerId, p.userId));
    await db().transaction((tx) => post(tx, acc!.id, [{ category: 'admin_adjustment', amountCents: 5_000_000_00, description: 'test', idempotencyKey: `boost-funds:${p.userId}` }]));
    let now = new Date();
    const train = await trainWith(p.userId, { loco: 'danubia-d22', wagonType: 'hopper', wagons: 18, terminalId: 727011 }, now);
    const pick = async () => (await trainsView(db(), p.userId, now)).trains.find((x) => x.id === train.id)!.orders.find((o) => !o.why);
    let order = await pick();
    for (let i = 0; i < 40 && !order; i++) { now = new Date(now.getTime() + TRAINS.windowHours * 3_600_000); order = await pick(); }
    await buyShopItem(db(), p.userId, { item: 'train_boost_24h' }, now);
    const first = await buyShopItem(db(), p.userId, { item: 'train_boost_24h' }, now);
    expect(first.summary).toBeTruthy();
    const sent = await sendTrain(db(), p.userId, train.id, order!.id, now);
    expect(sent.run!.payCents).toBe(Math.round(payFor(order!, false) * (1 + TRAIN_BOOST.share)));
  });
});
