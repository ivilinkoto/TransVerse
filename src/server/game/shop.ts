import { BLACK_FRIDAY, blackFridayCoins, isBlackFriday } from '@/lib/game/prewinter';
import type { FeatureId } from '@/lib/game/features';
import { isRarePlate } from '@/lib/game/plates';
import { randomUUID } from 'node:crypto';
import { and, eq, isNull, like, sql } from 'drizzle-orm';
import { z } from 'zod';
import { PLATE_PATTERN, RETRO, RETRO_BADGE, shopItem, VIP_DAYS, type RetroStyle, type ShopItemId } from '@/lib/game/shop';
import { isVip, STANDARD_COLORS, VIP_COLORS } from '@/lib/game/vip';
import { offerPrice, sofiaDay, VIP_PRICES_V2, vipMonthColor, weeklyOffers } from '@/lib/game/shop-v2';
import { countryOpen } from '@/lib/geo/scope';
import { grantItem } from './inventory';
import { cities, depots } from '@/server/db/schema';
import { HALLOWEEN, isHalloween } from '@/lib/game/halloween';
import { CHRISTMAS, isChristmas } from '@/lib/game/christmas';
import { isSpring, SPRING } from '@/lib/game/spring';
import { EASTER, isEaster } from '@/lib/game/easter';
import { registerSchema } from '@/server/auth/accounts';
import type { Database, Tx } from '@/server/db/client';
import { cityMarkets, companyMembers, drivers, jobState, organizations, trailers, userBadges, users, vehicles } from '@/server/db/schema';
import { featureFor } from '@/server/features';
import { powerUnitModel } from '@/lib/game/catalog';
import { COSMETIC_PARTS, cosmeticVip, parseCosmetic, parseTrailerCosmetic, stickerText, TRAILER_COSMETIC_PARTS } from '@/lib/game/cosmetics';
import { postCoins } from './coins';
import { companyForUser } from './company';
import { fail } from './errors';
import { logActivity, notify } from './notify';
import { t as tr, intlLocale } from '@/i18n/t';

export const shopPurchaseSchema = z.object({
  item: z.string().max(30),
  vehicleId: z.string().uuid().optional(),
  cityId: z.coerce.number().int().positive().optional(),
  plate: z.string().trim().toUpperCase().max(10).optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  username: z.string().trim().max(20).optional(),
  recipient: z.string().trim().max(20).optional(),
  cosmetic: z.string().max(20).optional(),
  trailerId: z.string().uuid().optional(),
  depotId: z.string().uuid().optional(),
});
export type ShopPurchase = z.infer<typeof shopPurchaseSchema>;

const DAY = 86_400_000;
/** Extends a time-limited status from whichever is later: now or the current end. */
const extend = (current: Date | null, ms: number, now: Date) => new Date(Math.max(now.getTime(), current?.getTime() ?? 0) + ms);

async function ownVehicle(tx: Tx, companyId: string, vehicleId: string | undefined, { owned = true, idle = false } = {}) {
  if (!vehicleId) fail('vehicle_required', tr('Изберете камион.'));
  const [v] = await tx.select().from(vehicles).where(and(eq(vehicles.id, vehicleId!), eq(vehicles.companyId, companyId), isNull(vehicles.soldAt))).for('update');
  if (!v) fail('vehicle_not_found', tr('Камионът не е намерен.'), 404);
  if (owned && v!.ownership !== 'owned') fail('rented', tr('Наетите камиони са на наемодателя — изберете собствен камион.'));
  if (idle && v!.status !== 'idle') fail('vehicle_busy', tr('Камионът е на курс.'));
  return v!;
}

/** The price of a shop item for this viewer: the new VIP prices and the weekly offers (1.2.3). */
export function shopPrice(id: ShopItemId, base: number, v2: boolean, now: Date, blackFriday = false): number {
  const p = v2 ? (VIP_PRICES_V2[id] ?? base) : base;
  const offer = v2 && weeklyOffers(now).includes(id) ? offerPrice(p) : p;
  // 1.2.4 Black Friday: −30% on everything but VIP, the parts and its own paint; the better of it and the weekly offer.
  const friday = blackFriday && blackFridayItem(id) ? Math.max(1, Math.round(p * (1 - BLACK_FRIDAY.discount))) : p;
  return Math.min(offer, friday);
}

/** Items that are cheaper on Black Friday. */
// 1.3.2.4: the parts are on Black Friday too (their own price is cut in buyShopItem).
export const blackFridayItem = (id: ShopItemId) => !id.startsWith('vip_') && id !== 'gift_vip_30' && id !== 'paint_blackfriday';

/** Buys a shop item with ТрансКоин: coins and the effect in one transaction. */
export async function buyShopItem(db: Database, userId: string, input: ShopPurchase, now = new Date()) {
  const item = shopItem(input.item);
  if (!item) fail('unknown_item', tr('Непознат продукт.'));
  return db.transaction(async (tx) => {
    const [user] = await tx.select().from(users).where(eq(users.id, userId)).for('update');
    const vip = isVip(user!.vipUntil, now);
    const account = await companyForUser(tx, userId);
    // 1.2.3: the new shop — its own VIP prices, items and the weekly offers (−25 %).
    const v2 = await featureFor(tx, userId, 'shop_v2', now);
    if (item!.v2 && !v2) fail('not_released', tr('Това идва със следващото обновление.'), 403);
    if (item!.feature && !(await featureFor(tx, userId, item!.feature as FeatureId, now))) fail('not_released', tr('Това идва със следващото обновление.'), 403);
    const friday = isBlackFriday(now) && (await featureFor(tx, userId, 'black_friday', now));
    let price = shopPrice(item!.id as ShopItemId, item!.price, v2, now, friday);
    let summary = item!.label;

    switch (item!.id as ShopItemId) {
      case 'vip_7':
      case 'vip_30':
      case 'vip_90': {
        const until = extend(user!.vipUntil, VIP_DAYS[item!.id]! * DAY, now);
        await tx.update(users).set({ vipUntil: until }).where(eq(users.id, userId));
        summary = tr('{0} (до {1})', item!.label, until.toLocaleDateString(intlLocale()));
        break;
      }
      case 'gift_vip_30': {
        if (!input.recipient) fail('recipient_required', tr('Въведете потребителското име на играча.'));
        const [to] = await tx.select().from(users).where(sql`lower(${users.username}) = lower(${input.recipient})`).for('update');
        if (!to || to.bannedAt) fail('recipient_not_found', tr('Няма активен играч с такова име.'), 404);
        if (to!.id === userId) fail('gift_self', tr('Подаръкът е за друг играч — за себе си изберете „VIP · 30 дни“.'));
        const until = extend(to!.vipUntil, 30 * DAY, now);
        await tx.update(users).set({ vipUntil: until }).where(eq(users.id, to!.id));
        await notify(tx, to!.id, 'achievement', () => tr('{0} ти подари VIP!', user!.username), () => tr('30 дни VIP — активен до {0}.', until.toLocaleDateString(intlLocale())), '/game/shop');
        summary = tr('Подарък VIP 30 дни за {0}', to!.username);
        break;
      }
      case 'money_boost_24h': {
        const until = extend(user!.moneyBoostUntil, DAY, now);
        await tx.update(users).set({ moneyBoostUntil: until }).where(eq(users.id, userId));
        summary = tr('{0} (до {1})', item!.label, until.toLocaleString(intlLocale(), { timeZone: 'Europe/Sofia' }));
        break;
      }
      case 'train_boost_24h': {
        // Kept in job_state (`train-boost:<user>`); extended when bought again.
        const key = `train-boost:${userId}`;
        const [row] = await tx.select({ value: jobState.value }).from(jobState).where(eq(jobState.key, key)).for('update');
        const was = (row?.value as { until?: string } | undefined)?.until;
        const until = extend(was ? new Date(was) : null, DAY, now);
        await tx.insert(jobState).values({ key, value: { until: until.toISOString() }, updatedAt: now }).onConflictDoUpdate({ target: jobState.key, set: { value: { until: until.toISOString() }, updatedAt: now } });
        summary = tr('{0} (до {1})', item!.label, until.toLocaleString(intlLocale(), { timeZone: 'Europe/Sofia' }));
        break;
      }
      case 'toll_free_24h': {
        const until = extend(user!.tollFreeUntil, DAY, now);
        await tx.update(users).set({ tollFreeUntil: until }).where(eq(users.id, userId));
        summary = tr('{0} (до {1})', item!.label, until.toLocaleString(intlLocale(), { timeZone: 'Europe/Sofia' }));
        break;
      }
      case 'xp_boost_24h': {
        const until = extend(user!.xpBoostUntil, DAY, now);
        await tx.update(users).set({ xpBoostUntil: until }).where(eq(users.id, userId));
        summary = tr('{0} (до {1})', item!.label, until.toLocaleString(intlLocale(), { timeZone: 'Europe/Sofia' }));
        break;
      }
      case 'instant_repair': {
        const v = await ownVehicle(tx, account.id, input.vehicleId, { idle: true });
        const [t] = await tx.select().from(trailers).where(eq(trailers.vehicleId, v.id));
        if (v.condition >= 100 && (!t || t.condition >= 100)) fail('nothing_to_repair', tr('Камионът е в отлично състояние.'));
        await tx.update(vehicles).set({ condition: 100 }).where(eq(vehicles.id, v.id));
        if (t) await tx.update(trailers).set({ condition: 100 }).where(eq(trailers.id, t.id));
        summary = tr('Моментален ремонт {0}', v.plate);
        // 1.2.3: VIP — one free instant repair a day.
        if (v2 && vip) {
          const [free] = await tx.insert(jobState).values({ key: `vip-repair:${userId}:${sofiaDay(now)}`, value: { vehicleId: v.id } }).onConflictDoNothing().returning();
          if (free) { price = 0; summary = tr('{0} (безплатен VIP ремонт за днес)', summary); }
        }
        break;
      }
      case 'instant_relocate': {
        const v = await ownVehicle(tx, account.id, input.vehicleId, { owned: false, idle: true });
        if (!input.cityId) fail('city_required', tr('Изберете град.'));
        const [hub] = await tx.select({ id: cityMarkets.cityId }).from(cityMarkets).where(eq(cityMarkets.cityId, input.cityId!)).limit(1);
        if (!hub) fail('not_hub', tr('Изберете град от товарния пазар.'));
        if (v.cityId === input.cityId) fail('same_city', tr('Камионът вече е в този град.'));
        await tx.update(vehicles).set({ cityId: input.cityId! }).where(eq(vehicles.id, v.id));
        await tx.update(trailers).set({ cityId: input.cityId! }).where(eq(trailers.vehicleId, v.id));
        summary = tr('Преместване на {0}', v.plate);
        break;
      }
      case 'custom_plate': {
        const v = await ownVehicle(tx, account.id, input.vehicleId);
        const plate = (input.plate ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
        if (!PLATE_PATTERN.test(plate)) fail('invalid_plate', tr('Табелата е 2–10 главни букви, цифри, интервал или тире.'));
        if (isRarePlate(plate)) fail('rare_plate', tr('Този номер е рядък — печели се само на търга за номера.'));
        const { rows: clash } = await tx.execute<{ taken: boolean }>(
          sql`select exists(select 1 from vehicles where upper(plate) = ${plate} and sold_at is null) or exists(select 1 from trailers where upper(plate) = ${plate} and sold_at is null) as taken`,
        );
        const taken = clash[0]?.taken;
        if (taken) fail('plate_taken', tr('Такава табела вече има.'), 409);
        await tx.update(vehicles).set({ plate }).where(eq(vehicles.id, v.id));
        summary = tr('Табела „{0}“ за {1}', plate, v.plate);
        break;
      }
      case 'paint': {
        const v = await ownVehicle(tx, account.id, input.vehicleId);
        const color = (input.color ?? '').toLowerCase();
        const standard = STANDARD_COLORS.includes(color);
        const monthColor = v2 && color === vipMonthColor(now);
        if (!standard && !VIP_COLORS.includes(color) && !monthColor) fail('invalid_color', tr('Изберете цвят от палитрата.'));
        if (!standard && !vip) fail('vip_only', tr('Този цвят е ексклузивен за VIP играчите.'), 403);
        if (vip) price = 0;
        await tx.update(vehicles).set({ color, livery: null }).where(eq(vehicles.id, v.id));
        summary = tr('Пребоядисване на {0}', v.plate);
        break;
      }
      case 'paint_pumpkin': {
        if (!isHalloween(now)) fail('not_in_season', tr('Боята „Тиква“ се продава само по Хелуин.'));
        const v = await ownVehicle(tx, account.id, input.vehicleId);
        if (v.livery === 'pumpkin') fail('already_painted', tr('Камионът вече е с боя „Тиква“.'));
        await tx.update(vehicles).set({ color: HALLOWEEN.pumpkinColor, livery: 'pumpkin' }).where(eq(vehicles.id, v.id));
        summary = tr('Боя „Тиква“ за {0}', v.plate);
        break;
      }
      case 'paint_christmas': {
        if (!isChristmas(now)) fail('not_in_season', tr('Боята „Коледа“ се продава само по Коледа.'));
        const v = await ownVehicle(tx, account.id, input.vehicleId);
        if (v.livery === 'christmas') fail('already_painted', tr('Камионът вече е с боя „Коледа“.'));
        await tx.update(vehicles).set({ color: CHRISTMAS.paintColor, livery: 'christmas' }).where(eq(vehicles.id, v.id));
        summary = tr('Боя „Коледа“ за {0}', v.plate);
        break;
      }
      case 'paint_blackfriday': {
        if (!isBlackFriday(now) || !(await featureFor(tx, userId, 'black_friday', now))) fail('not_in_season', tr('Боята „Черен петък“ се продава само от 27 до 30 ноември.'));
        const v = await ownVehicle(tx, account.id, input.vehicleId);
        if (v.livery === 'blackfriday') fail('already_painted', tr('Камионът вече е с тази боя.'));
        await tx.update(vehicles).set({ color: BLACK_FRIDAY.paintColor, livery: 'blackfriday' }).where(eq(vehicles.id, v.id));
        summary = tr('Боя „Черен петък“ за {0}', v.plate);
        break;
      }
      case 'paint_cherry': {
        if (!isSpring(now) || !(await featureFor(tx, userId, 'spring', now))) fail('not_in_season', tr('Боята „Цъфнала череша“ се продава от 16 март до 15 април.'));
        const v = await ownVehicle(tx, account.id, input.vehicleId);
        if (v.livery === 'cherry') fail('already_painted', tr('Камионът вече е с тази боя.'));
        await tx.update(vehicles).set({ color: SPRING.paintColor, livery: 'cherry' }).where(eq(vehicles.id, v.id));
        summary = tr('Боя „Цъфнала череша“ за {0}', v.plate);
        break;
      }
      case 'paint_retro70':
      case 'paint_retro80':
      case 'paint_retro90': {
        if (!(await featureFor(tx, userId, 'retro_collection', now))) fail('not_released', tr('Това идва със следващото обновление.'), 403);
        const style = input.item.slice(6) as RetroStyle;
        const v = await ownVehicle(tx, account.id, input.vehicleId);
        if (v.livery === style) fail('already_painted', tr('Камионът вече е с тази боя.'));
        await tx.update(vehicles).set({ color: RETRO[style].color, livery: style }).where(eq(vehicles.id, v.id));
        summary = tr('Ретро боя „{0}-те“ за {1}', style.slice(5), v.plate);
        // The collection: all three paints bought (on any trucks) earn the badge.
        await tx.insert(jobState).values({ key: `retro:${userId}:${style}`, value: { at: now.toISOString() } }).onConflictDoNothing();
        const [{ n = 0 } = {}] = await tx.select({ n: sql<number>`count(*)::int` }).from(jobState).where(like(jobState.key, `retro:${userId}:%`));
        if (n >= Object.keys(RETRO).length) {
          const [got] = await tx.insert(userBadges).values({ userId, badge: RETRO_BADGE }).onConflictDoNothing().returning();
          if (got) await notify(tx, userId, 'achievement', () => tr('Значка: Ретро колекционер'), () => tr('Събра и трите ретро бои.'), '/game/profile');
        }
        break;
      }
      case 'paint_easter': {
        if (!isEaster(now) || !(await featureFor(tx, userId, 'easter', now))) fail('not_in_season', tr('Боята „Великден“ се продава само около Великден.'));
        const v = await ownVehicle(tx, account.id, input.vehicleId);
        if (v.livery === 'easter') fail('already_painted', tr('Камионът вече е с боя „Великден“.'));
        await tx.update(vehicles).set({ color: EASTER.paintColor, livery: 'easter' }).where(eq(vehicles.id, v.id));
        summary = tr('Боя „Великден“ за {0}', v.plate);
        break;
      }
      case 'truck_part': {
        const choice = parseCosmetic(input.cosmetic ?? '');
        if (!choice) fail('invalid_part', tr('Изберете част и стил.'));
        // Each part comes with its release: the first four with `cosmetics`, the 1.3.2.3 ones with `brand_parts`.
        if (!(await featureFor(tx, userId, COSMETIC_PARTS[choice!.part].feature ?? 'cosmetics', now))) fail('not_released', tr('Това идва със следващото обновление.'), 403);
        const v = await ownVehicle(tx, account.id, input.vehicleId);
        if (powerUnitModel(v.modelId).kind === 'van') fail('van', tr('Частите са за камиони, не за бусове.'));
        const { part, style } = choice!;
        // 1.3.2.3 „Части по марки“: the new parts come with their release; some styles need a VIP level; stacks and the aero kit are for tractors.
        const def = COSMETIC_PARTS[part];
        const needVip = cosmeticVip(part, style);
        if (needVip && (user!.vipLevel ?? 0) < needVip) fail('vip_level', tr('Тази част е от VIP{0}.', needVip));
        if (def.tractorOnly && powerUnitModel(v.modelId).kind !== 'tractor') fail('tractor_only', tr('Тази част е само за влекачи.'));
        if (def.noElectric && powerUnitModel(v.modelId).electric) fail('electric', tr('Електрическите камиони нямат ауспуси.'));
        let value = style;
        if (part === 'sticker') {
          const [org] = await tx.select({ name: organizations.name }).from(companyMembers).innerJoin(organizations, eq(organizations.id, companyMembers.companyId)).where(eq(companyMembers.userId, userId));
          if (!org) fail('no_company', tr('Стикерът е с името на компанията — първо влез в компания.'));
          value = stickerText(org!.name);
        }
        if (v.cosmetics[part] === value) fail('already_fitted', tr('Камионът вече е с тази част.'));
        await tx.update(vehicles).set({ cosmetics: { ...v.cosmetics, [part]: value } }).where(eq(vehicles.id, v.id));
        price = blackFridayCoins(COSMETIC_PARTS[part].price, friday);
        summary = tr('{0} ({1}) за {2}', COSMETIC_PARTS[part].label, COSMETIC_PARTS[part].styles.find((s) => s.id === style)!.label, v.plate);
        break;
      }
      case 'trailer_part': {
        if (!(await featureFor(tx, userId, 'trailer_cosmetics', now))) fail('not_released', tr('Това идва със следващото обновление.'), 403);
        const choice = parseTrailerCosmetic(input.cosmetic ?? '');
        if (!choice) fail('invalid_part', tr('Изберете част и стил.'));
        if (!input.trailerId) fail('trailer_required', tr('Изберете ремарке.'));
        const [t] = await tx.select().from(trailers).where(and(eq(trailers.id, input.trailerId!), eq(trailers.companyId, account.id), isNull(trailers.soldAt))).for('update');
        if (!t) fail('trailer_not_found', tr('Ремаркето не е намерено.'), 404);
        if (t!.ownership !== 'owned') fail('rented', tr('Наетите и фирмените ремаркета не се променят — изберете свое.'));
        const { part, style } = choice!;
        if (t!.cosmetics[part] === style) fail('already_fitted', tr('Ремаркето вече е с тази част.'));
        await tx.update(trailers).set({ cosmetics: { ...t!.cosmetics, [part]: style } }).where(eq(trailers.id, t!.id));
        price = blackFridayCoins(TRAILER_COSMETIC_PARTS[part].price, friday);
        summary = tr('{0} ({1}) за ремарке {2}', TRAILER_COSMETIC_PARTS[part].label, TRAILER_COSMETIC_PARTS[part].styles.find((s) => s.id === style)!.label, t!.plate);
        break;
      }
      case 'case_silver':
      case 'case_gold': {
        await grantItem(tx, userId, item!.id as 'case_silver' | 'case_gold', 1, 'shop', `shop-item:${userId}:${randomUUID()}`);
        summary = tr('{0} — в инвентара ти', item!.label);
        break;
      }
      case 'gift_case': {
        if (!input.recipient) fail('recipient_required', tr('Въведете потребителското име на играча.'));
        const [to] = await tx.select().from(users).where(sql`lower(${users.username}) = lower(${input.recipient})`);
        if (!to || to.bannedAt) fail('recipient_not_found', tr('Няма активен играч с такова име.'), 404);
        if (to!.id === userId) fail('gift_self', tr('Подаръкът е за друг играч — за себе си изберете „Сребърен кейс“.'));
        await grantItem(tx, to!.id, 'case_silver', 1, 'gift_in', `shop-gift-case:${userId}:${randomUUID()}`);
        await notify(tx, to!.id, 'achievement', () => tr('{0} ти подари сребърен кейс!', user!.username), () => tr('Отвори го от инвентара.'), '/game/inventory');
        summary = tr('Подарък сребърен кейс за {0}', to!.username);
        break;
      }
      case 'move_depot': {
        if (!input.depotId) fail('depot_required', tr('Изберете депо.'));
        if (!input.cityId) fail('city_required', tr('Изберете град.'));
        const [depot] = await tx.select().from(depots).where(and(eq(depots.id, input.depotId!), eq(depots.companyId, account.id))).for('update');
        if (!depot) fail('depot_not_found', tr('Депото не е намерено.'), 404);
        if (depot!.cityId === input.cityId) fail('same_city', tr('Депото вече е в този град.'));
        const [hub] = await tx.select({ id: cityMarkets.cityId }).from(cityMarkets).where(eq(cityMarkets.cityId, input.cityId!)).limit(1);
        if (!hub) fail('not_hub', tr('Изберете град от товарния пазар.'));
        const [dest] = await tx.select({ country: cities.countryCode, name: cities.nameBg }).from(cities).where(eq(cities.id, input.cityId!));
        if (!countryOpen(dest?.country, await featureFor(tx, userId, 'europe', now), await featureFor(tx, userId, 'open_world', now))) fail('not_released', tr('Тази държава идва със следващото обновление.'), 403);
        const [clash] = await tx.select({ id: depots.id }).from(depots).where(and(eq(depots.companyId, account.id), eq(depots.cityId, input.cityId!)));
        if (clash) fail('depot_exists', tr('Вече имате депо в този град.'));
        // The free trucks parked there (and their trailers) move with the depot.
        const parked = await tx.select({ id: vehicles.id }).from(vehicles).where(and(eq(vehicles.companyId, account.id), eq(vehicles.cityId, depot!.cityId), eq(vehicles.status, 'idle'), isNull(vehicles.soldAt)));
        for (const p of parked) { await tx.update(vehicles).set({ cityId: input.cityId! }).where(eq(vehicles.id, p.id)); await tx.update(trailers).set({ cityId: input.cityId! }).where(eq(trailers.vehicleId, p.id)); }
        await tx.update(depots).set({ cityId: input.cityId! }).where(eq(depots.id, depot!.id));
        summary = tr('Депото е преместено в {0} ({1} камиона)', dest!.name, parked.length);
        break;
      }
      case 'rename': {
        const parsed = registerSchema.shape.username.safeParse(input.username ?? '');
        if (!parsed.success) fail('invalid_username', parsed.error.issues[0]?.message ?? tr('Невалидно име.'));
        const name = parsed.data!;
        const [taken] = await tx.select({ id: users.id }).from(users).where(sql`lower(${users.username}) = lower(${name})`);
        if (taken && taken.id !== userId) fail('username_taken', tr('Това потребителско име е заето.'), 409);
        if (name === user!.username) fail('same_name', tr('Това е текущото ти име.'));
        await tx.update(users).set({ username: name }).where(eq(users.id, userId));
        await tx.update(drivers).set({ name }).where(and(eq(drivers.companyId, account.id), eq(drivers.isOwner, true)));
        summary = tr('Ново име: {0} (беше {1})', name, user!.username);
        break;
      }
    }

    if (price > 0) await postCoins(tx, userId, { amount: -price, reason: 'shop', description: summary, idempotencyKey: `shop:${userId}:${randomUUID()}` }, { requireFunds: true });
    await logActivity(tx, userId, 'shop_purchase', { item: item!.id, price, summary });
    return { item: item!.id, price, summary };
  });
}
