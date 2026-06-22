/**
 * Saathi Scheduler Service — daily check-in + Sunday weekly summary.
 *
 * Cron timing (server runs in UTC):
 *   - Every 30 min: check each saathi driver's typicalStartHourLocal (IST 0-23) and
 *     send check-in if local hour matches and we haven't sent today.
 *   - Sunday 13:00 UTC (= 18:30 IST): send weekly summary to active saathi drivers.
 *
 * All sends go through sendWhatsappMessage(orgId) and are logged via persistOutbound.
 */
import cron from "node-cron";
import { and, eq, gte, sql, isNotNull } from "drizzle-orm";
import { db } from "../db";
import {
  drivers,
  driverDailyState,
  driverShiftPattern,
  coachMessages,
  driverPersonalTrips,
  driverExpenses,
  whatsappOrgConfigs,
  organizations,
} from "@shared/schema";
import { sendWhatsappMessage } from "./whatsappService";
import { runSaathiTemplateTick } from "./saathiTemplateSender";

const SAATHI_ORG_SLUG_PREFIX = "saathi"; // org.name or .slug starts with 'saathi'

// IST offset = +5:30
function nowIstHour(): number {
  const utc = new Date();
  const ist = new Date(utc.getTime() + (5.5 * 60 * 60 * 1000));
  return ist.getUTCHours();
}
function todayDateString(): string {
  const utc = new Date();
  const ist = new Date(utc.getTime() + (5.5 * 60 * 60 * 1000));
  return ist.toISOString().slice(0, 10); // YYYY-MM-DD
}

// Resolve THE saathi organization (by name match). Cached per process.
let _saathiOrgId: string | null = null;
async function getSaathiOrgId(): Promise<string | null> {
  if (_saathiOrgId) return _saathiOrgId;
  const rows = await db
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations);
  const match = rows.find((r) => (r.name || "").toLowerCase().includes(SAATHI_ORG_SLUG_PREFIX));
  if (!match) return null;
  // Verify it has a meta_cloud config
  const [cfg] = await db
    .select()
    .from(whatsappOrgConfigs)
    .where(
      and(
        eq(whatsappOrgConfigs.organizationId, match.id),
        eq(whatsappOrgConfigs.provider, "meta_cloud"),
        eq(whatsappOrgConfigs.isActive, true),
      ),
    )
    .limit(1);
  if (!cfg) return null;
  _saathiOrgId = match.id;
  return _saathiOrgId;
}

const CHECKIN_MSG: Record<string, string> = {
  hi: "🌅 सुबह भाई! आज कितना target है? कमाई शुरू होते ही ₹ amount भेज देना — मैं track कर लूँगा।",
  kn: "🌅 ಶುಭೋದಯ ಅಣ್ಣ! ಇಂದಿನ target ಎಷ್ಟು? ಸಂಪಾದನೆ ಶುರು ಆದ್ಮೇಲೆ ₹ amount ಕಳುಹಿಸು — ನಾನು track ಮಾಡ್ತೀನಿ.",
  en: "🌅 Morning bhai! What's today's target? Send the ₹ amount as you earn — I'll track it.",
};

function summaryMsg(lang: string, totalEarn: number, totalExp: number, net: number, days: number): string {
  if (lang === "hi") {
    return `📊 हफ़्ते की रिपोर्ट (${days} दिन):\n• कमाई: ₹${totalEarn.toLocaleString("en-IN")}\n• खर्च: ₹${totalExp.toLocaleString("en-IN")}\n• बचत: ₹${net.toLocaleString("en-IN")}\n\nअगले हफ़्ते भी ऐसे ही चलना भाई! 💪`;
  }
  if (lang === "kn") {
    return `📊 ವಾರದ report (${days} ದಿನ):\n• ಸಂಪಾದನೆ: ₹${totalEarn.toLocaleString("en-IN")}\n• ಖರ್ಚು: ₹${totalExp.toLocaleString("en-IN")}\n• ಉಳಿತಾಯ: ₹${net.toLocaleString("en-IN")}\n\nಮುಂದಿನ ವಾರನೂ ಹೀಗೆ ಮುಂದುವರಿಸು ಅಣ್ಣ! 💪`;
  }
  return `📊 Weekly report (${days} days):\n• Earnings: ₹${totalEarn.toLocaleString("en-IN")}\n• Expenses: ₹${totalExp.toLocaleString("en-IN")}\n• Net: ₹${net.toLocaleString("en-IN")}\n\nKeep it up bhai! 💪`;
}

async function logCoachOutbound(driverId: string, content: string, wamid?: string | null) {
  await db.insert(coachMessages).values({
    driverId,
    role: "coach",
    type: "text",
    content,
    source: "whatsapp",
    whatsappMessageId: wamid || null,
    model: "rule-based",
    tokensCost: "0",
  });
}

/**
 * 24h-window guard: Meta blocks free-form sends after 24h since the driver's
 * last inbound. If the driver has been silent longer than that, defer to the
 * template sender (saathiTemplateSender.ts) instead of trying free-form.
 */
async function isWithin24hWindow(driverId: string): Promise<boolean> {
  const [row] = await db
    .select({ at: coachMessages.createdAt })
    .from(coachMessages)
    .where(and(eq(coachMessages.driverId, driverId), eq(coachMessages.role, "driver")))
    .orderBy(sql`${coachMessages.createdAt} DESC`)
    .limit(1);
  if (!row?.at) return false;
  return (Date.now() - row.at.getTime()) < 24 * 60 * 60 * 1000;
}

// ============================================
// Daily check-in
// ============================================
export async function runDailyCheckinTick(): Promise<{ sent: number; skipped: number }> {
  const orgId = await getSaathiOrgId();
  if (!orgId) {
    console.log("[Saathi-cron] No saathi org configured; skipping check-in");
    return { sent: 0, skipped: 0 };
  }

  const istHour = nowIstHour();
  const today = todayDateString();

  // All active saathi drivers (whatsappOnly=true) whose typical start hour == current IST hour
  const candidates = await db
    .select({
      driverId: drivers.id,
      phone: drivers.phoneNumber,
      lang: drivers.preferredLanguage,
      typicalStart: driverShiftPattern.typicalStartHourLocal,
    })
    .from(drivers)
    .leftJoin(driverShiftPattern, eq(driverShiftPattern.driverId, drivers.id))
    .where(
      and(
        eq(drivers.whatsappOnly, true),
        eq(drivers.isActive, true),
      ),
    );

  let sent = 0;
  let skipped = 0;
  for (const c of candidates) {
    // Default check-in at 08:00 IST if no learned pattern
    const startHr = c.typicalStart ?? 8;
    if (startHr !== istHour) {
      skipped++;
      continue;
    }
    // Did we already send today?
    const [existing] = await db
      .select()
      .from(driverDailyState)
      .where(and(eq(driverDailyState.driverId, c.driverId), eq(driverDailyState.date, today)))
      .limit(1);
    if (existing?.checkinSentAt) {
      skipped++;
      continue;
    }
    // Cold drivers (silent >24h) get templates via saathiTemplateSender, not free text.
    if (!(await isWithin24hWindow(c.driverId))) {
      skipped++;
      continue;
    }
    const lang = (c.lang || "en") as string;
    const msg = CHECKIN_MSG[lang] || CHECKIN_MSG.en;
    try {
      const r = await sendWhatsappMessage(orgId, { to: c.phone, type: "text", body: msg });
      await logCoachOutbound(c.driverId, msg, r.messageId);
      // Upsert daily state
      if (existing) {
        await db.update(driverDailyState)
          .set({ checkinSentAt: new Date() })
          .where(eq(driverDailyState.id, existing.id));
      } else {
        await db.insert(driverDailyState).values({
          driverId: c.driverId,
          date: today,
          state: "idle",
          checkinSentAt: new Date(),
        });
      }
      sent++;
    } catch (e: any) {
      console.error(`[Saathi-cron] check-in failed driver=${c.driverId}:`, e?.message || e);
    }
  }
  console.log(`[Saathi-cron] daily check-in tick istHour=${istHour} sent=${sent} skipped=${skipped}`);
  return { sent, skipped };
}

// ============================================
// Weekly summary (Sundays)
// ============================================
export async function runWeeklySummary(): Promise<{ sent: number }> {
  const orgId = await getSaathiOrgId();
  if (!orgId) return { sent: 0 };

  const sevenDaysAgo = new Date();
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
  sevenDaysAgo.setHours(0, 0, 0, 0);

  const driversList = await db
    .select({ id: drivers.id, phone: drivers.phoneNumber, lang: drivers.preferredLanguage })
    .from(drivers)
    .where(and(eq(drivers.whatsappOnly, true), eq(drivers.isActive, true)));

  let sent = 0;
  for (const d of driversList) {
    // Sum trips
    const [tripAgg] = await db
      .select({
        earn: sql<string>`COALESCE(SUM(${driverPersonalTrips.earnings}),0)::text`,
        days: sql<string>`COUNT(DISTINCT DATE(${driverPersonalTrips.date}))::text`,
      })
      .from(driverPersonalTrips)
      .where(and(eq(driverPersonalTrips.driverId, d.id), gte(driverPersonalTrips.date, sevenDaysAgo)));
    // Sum expenses
    const [expAgg] = await db
      .select({ exp: sql<string>`COALESCE(SUM(${driverExpenses.amount}),0)::text` })
      .from(driverExpenses)
      .where(and(eq(driverExpenses.driverId, d.id), gte(driverExpenses.date, sevenDaysAgo)));

    const earn = parseFloat(tripAgg?.earn || "0");
    const exp = parseFloat(expAgg?.exp || "0");
    const days = parseInt(tripAgg?.days || "0");

    // Skip drivers with no activity
    if (earn === 0 && exp === 0) continue;
    // Skip cold drivers (templated weekly_summary fires from saathiTemplateSender instead)
    if (!(await isWithin24hWindow(d.id))) continue;

    const lang = (d.lang || "en") as string;
    const msg = summaryMsg(lang, earn, exp, earn - exp, days || 7);
    try {
      const r = await sendWhatsappMessage(orgId, { to: d.phone, type: "text", body: msg });
      await logCoachOutbound(d.id, msg, r.messageId);
      sent++;
    } catch (e: any) {
      console.error(`[Saathi-cron] weekly summary failed driver=${d.id}:`, e?.message || e);
    }
  }
  console.log(`[Saathi-cron] weekly summary sent=${sent}`);
  return { sent };
}

// ============================================
// Daily totals aggregator — runs 00:45 IST.
// ============================================
// For every active driver, sums YESTERDAY's earnings (driver_personal_trips)
// and expenses (driver_expenses), then upserts driver_daily_state row keyed
// by (driverId, date) with totalEarnings + totalExpenses populated. The
// saathi bot's loadLedgerSummary reads these precomputed values when the
// driver asks "kal kitna kamaya" so the answer is the FULL day's sum, not
// the last entry. Live aggregation still runs as a fallback in the bot
// path, so nothing breaks if the cron skips a day.
export async function runDailyTotalsAggregateTick(): Promise<{ updated: number; skipped: number }> {
  // Yesterday in IST.
  const utc = new Date();
  const ist = new Date(utc.getTime() + 5.5 * 60 * 60 * 1000);
  const yIst = new Date(ist.getFullYear(), ist.getMonth(), ist.getDate() - 1);
  const yIsoDate = yIst.toISOString().slice(0, 10); // YYYY-MM-DD
  // UTC bounds for yesterday IST: [yIst 00:00 IST, yIst+1 00:00 IST) → subtract 5:30 to get UTC.
  const yStartUtc = new Date(yIst.getTime() - 5.5 * 60 * 60 * 1000);
  const yEndUtc = new Date(yStartUtc.getTime() + 24 * 60 * 60 * 1000);

  // All active drivers (not just saathi — the ledger is used by any whatsapp driver).
  const driversList = await db
    .select({ id: drivers.id })
    .from(drivers)
    .where(eq(drivers.isActive, true));

  let updated = 0;
  let skipped = 0;
  for (const d of driversList) {
    try {
      const [tripAgg] = await db
        .select({
          earn: sql<string>`COALESCE(SUM(${driverPersonalTrips.earnings}),0)::text`,
          cnt: sql<string>`COUNT(*)::text`,
        })
        .from(driverPersonalTrips)
        .where(
          and(
            eq(driverPersonalTrips.driverId, d.id),
            gte(driverPersonalTrips.date, yStartUtc),
            sql`${driverPersonalTrips.date} < ${yEndUtc}`,
          ),
        );
      const [expAgg] = await db
        .select({ exp: sql<string>`COALESCE(SUM(${driverExpenses.amount}),0)::text` })
        .from(driverExpenses)
        .where(
          and(
            eq(driverExpenses.driverId, d.id),
            gte(driverExpenses.date, yStartUtc),
            sql`${driverExpenses.date} < ${yEndUtc}`,
          ),
        );

      const earn = parseFloat(tripAgg?.earn || "0");
      const exp = parseFloat(expAgg?.exp || "0");
      const cnt = parseInt(tripAgg?.cnt || "0");

      // No activity → skip writing a row to keep table clean.
      if (earn === 0 && exp === 0 && cnt === 0) {
        skipped++;
        continue;
      }

      const [existing] = await db
        .select({ id: driverDailyState.id })
        .from(driverDailyState)
        .where(
          and(
            eq(driverDailyState.driverId, d.id),
            sql`${driverDailyState.date} = ${yIsoDate}::date`,
          ),
        )
        .limit(1);
      if (existing) {
        await db
          .update(driverDailyState)
          .set({
            totalEarnings: earn.toFixed(2),
            totalExpenses: exp.toFixed(2),
            updatedAt: new Date(),
          })
          .where(eq(driverDailyState.id, existing.id));
      } else {
        await db.insert(driverDailyState).values({
          driverId: d.id,
          date: yIsoDate,
          state: "summary_sent",
          totalEarnings: earn.toFixed(2),
          totalExpenses: exp.toFixed(2),
        });
      }
      updated++;
    } catch (e: any) {
      console.error(`[Saathi-cron] daily-totals failed driver=${d.id}:`, e?.message || e);
    }
  }
  console.log(`[Saathi-cron] daily-totals tick date=${yIsoDate} updated=${updated} skipped=${skipped}`);
  return { updated, skipped };
}

// ============================================
// Cron registration
// ============================================
let _registered = false;
export function registerSaathiCrons() {
  if (_registered) return;
  _registered = true;

  // Every 30 minutes: check if anyone needs a daily check-in
  cron.schedule("*/30 * * * *", () => {
    runDailyCheckinTick().catch((e) => console.error("[Saathi-cron] daily-checkin error:", e));
  });

  // Sundays 13:00 UTC = 18:30 IST: weekly summary
  cron.schedule("0 13 * * 0", () => {
    runWeeklySummary().catch((e) => console.error("[Saathi-cron] weekly-summary error:", e));
  });

  // Every 30 min: template sender (re-engages cold drivers outside 24h window)
  cron.schedule("*/30 * * * *", () => {
    runSaathiTemplateTick().catch((e) => console.error("[Saathi-cron] template-tick error:", e));
  });

  // 19:15 UTC = 00:45 IST: aggregate yesterday's earnings + expenses per driver
  // into driver_daily_state so "kal kitna kamaya" reads the full-day sum.
  cron.schedule("15 19 * * *", () => {
    runDailyTotalsAggregateTick().catch((e) =>
      console.error("[Saathi-cron] daily-totals error:", e),
    );
  });

  console.log("[Saathi-cron] registered: every 30min check-in + template-tick, Sunday 18:30 IST weekly summary, 00:45 IST daily totals");
}
