/**
 * Saathi Template Sender — re-engages drivers OUTSIDE the 24h Meta window.
 *
 * Why this exists: free-form WhatsApp messages only work for 24h after the
 * driver's last inbound. After that, only pre-approved templates can re-open
 * the conversation. This daemon evaluates each whatsapp-only driver every
 * 30 minutes and, if exactly ONE template-rule fires, sends the matching
 * template (in the driver's preferred language).
 *
 * Hard rules (never bypass):
 *   - Quiet hours 22:00 – 07:00 IST → no template.
 *   - Per-template cooldowns (see PRIORITY table below).
 *   - 3-strike mute: if 3 consecutive templates were ignored (no driver inbound
 *     between them), mute ALL templates for 14 days. Driver is busy or annoyed.
 *   - Mutual exclusivity: only ONE template fires per driver per tick.
 *
 * Cooldown / cooldown tracking is read from coach_messages.metadata.template
 * — no migration required.
 */
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { db } from "../db";
import {
  drivers,
  coachMessages,
  driverPersonalTrips,
  driverExpenses,
  whatsappOrgConfigs,
  organizations,
} from "@shared/schema";
import { sendWhatsappMessage } from "./whatsappService";

// ============================================
// Time helpers (server runs in UTC, drivers think in IST)
// ============================================
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function istNow(): Date {
  return new Date(Date.now() + IST_OFFSET_MS);
}
function istHour(): number {
  return istNow().getUTCHours();
}
function istDateString(d: Date = new Date()): string {
  const ist = new Date(d.getTime() + IST_OFFSET_MS);
  return ist.toISOString().slice(0, 10);
}
function istDay(): number {
  return istNow().getUTCDay(); // 0 = Sunday
}

const QUIET_HOURS_START = 22; // 22:00 IST
const QUIET_HOURS_END = 7;    // 07:00 IST

function inQuietHours(): boolean {
  const h = istHour();
  return h >= QUIET_HOURS_START || h < QUIET_HOURS_END;
}

// ============================================
// Org resolution (cached)
// ============================================
let _saathiOrgId: string | null = null;
async function getSaathiOrgId(): Promise<string | null> {
  if (_saathiOrgId) return _saathiOrgId;
  const rows = await db.select({ id: organizations.id, name: organizations.name }).from(organizations);
  const match = rows.find((r) => (r.name || "").toLowerCase().includes("saathi"));
  if (!match) return null;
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

// ============================================
// Template registry — must match scripts/saathi-templates.json
// ============================================
type TemplateName =
  | "saathi_log_reminder_evening"
  | "saathi_log_reminder_morning"
  | "saathi_weekly_summary"
  | "saathi_silent_3day"
  | "saathi_milestone";
  // RC/insurance/PUC expiry templates exist but require expiry-date data
  // (not yet captured per-driver). They'll be wired when documents have
  // expiry parsing.

interface TemplateRule {
  name: TemplateName;
  cooldownDays: number;       // min days between two sends of THIS template to the same driver
  priority: number;           // lower wins when multiple rules fire
}

const RULES: Record<TemplateName, TemplateRule> = {
  saathi_weekly_summary:        { name: "saathi_weekly_summary",        cooldownDays: 6,  priority: 1 },
  saathi_milestone:             { name: "saathi_milestone",             cooldownDays: 25, priority: 2 },
  saathi_silent_3day:           { name: "saathi_silent_3day",           cooldownDays: 30, priority: 3 },
  saathi_log_reminder_morning:  { name: "saathi_log_reminder_morning",  cooldownDays: 1,  priority: 4 },
  saathi_log_reminder_evening:  { name: "saathi_log_reminder_evening",  cooldownDays: 1,  priority: 5 },
};

// ============================================
// Driver state queries
// ============================================
interface DriverRow {
  id: string;
  phone: string;
  name: string | null;
  lang: string | null;
}

async function lastInboundAt(driverId: string): Promise<Date | null> {
  const [row] = await db
    .select({ at: coachMessages.createdAt })
    .from(coachMessages)
    .where(and(eq(coachMessages.driverId, driverId), eq(coachMessages.role, "driver")))
    .orderBy(desc(coachMessages.createdAt))
    .limit(1);
  return row?.at ?? null;
}

async function lastTemplateSentAt(driverId: string, templateName: string): Promise<Date | null> {
  const [row] = await db
    .select({ at: coachMessages.createdAt })
    .from(coachMessages)
    .where(
      and(
        eq(coachMessages.driverId, driverId),
        eq(coachMessages.role, "coach"),
        sql`${coachMessages.metadata}->>'template' = ${templateName}`,
      ),
    )
    .orderBy(desc(coachMessages.createdAt))
    .limit(1);
  return row?.at ?? null;
}

/**
 * 3-strike check: count of consecutive templates sent to this driver since
 * their last inbound. If ≥3, mute for 14 days from the most recent template.
 */
async function isMuted(driverId: string): Promise<boolean> {
  const since = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
  const lastIn = await lastInboundAt(driverId);
  // Templates sent AFTER last inbound and within last 14 days
  const rows = await db
    .select({ at: coachMessages.createdAt })
    .from(coachMessages)
    .where(
      and(
        eq(coachMessages.driverId, driverId),
        eq(coachMessages.role, "coach"),
        sql`${coachMessages.metadata}->>'template' IS NOT NULL`,
        gte(coachMessages.createdAt, since),
        lastIn ? gte(coachMessages.createdAt, lastIn) : sql`TRUE`,
      ),
    )
    .orderBy(desc(coachMessages.createdAt));
  return rows.length >= 3;
}

async function hasLogOnDate(driverId: string, dateStr: string): Promise<boolean> {
  // dateStr is IST-local YYYY-MM-DD. Compare to UTC timestamps via day window.
  const [y, m, d] = dateStr.split("-").map(Number);
  const startUtc = new Date(Date.UTC(y, m - 1, d, 0, 0, 0) - IST_OFFSET_MS);
  const endUtc = new Date(startUtc.getTime() + 24 * 60 * 60 * 1000);
  const [trip] = await db
    .select({ c: sql<string>`COUNT(*)::text` })
    .from(driverPersonalTrips)
    .where(
      and(
        eq(driverPersonalTrips.driverId, driverId),
        gte(driverPersonalTrips.date, startUtc),
        sql`${driverPersonalTrips.date} < ${endUtc}`,
      ),
    );
  if (Number(trip?.c || 0) > 0) return true;
  const [exp] = await db
    .select({ c: sql<string>`COUNT(*)::text` })
    .from(driverExpenses)
    .where(
      and(
        eq(driverExpenses.driverId, driverId),
        gte(driverExpenses.date, startUtc),
        sql`${driverExpenses.date} < ${endUtc}`,
      ),
    );
  return Number(exp?.c || 0) > 0;
}

async function weekTotals(driverId: string): Promise<{ earn: number; exp: number; trips: number }> {
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const [tripAgg] = await db
    .select({
      earn: sql<string>`COALESCE(SUM(${driverPersonalTrips.earnings}),0)::text`,
      cnt: sql<string>`COUNT(*)::text`,
    })
    .from(driverPersonalTrips)
    .where(and(eq(driverPersonalTrips.driverId, driverId), gte(driverPersonalTrips.date, sevenDaysAgo)));
  const [expAgg] = await db
    .select({ exp: sql<string>`COALESCE(SUM(${driverExpenses.amount}),0)::text` })
    .from(driverExpenses)
    .where(and(eq(driverExpenses.driverId, driverId), gte(driverExpenses.date, sevenDaysAgo)));
  return {
    earn: Math.round(parseFloat(tripAgg?.earn || "0")),
    exp: Math.round(parseFloat(expAgg?.exp || "0")),
    trips: parseInt(tripAgg?.cnt || "0"),
  };
}

// ============================================
// Rule evaluation
// ============================================
interface PickedTemplate {
  name: TemplateName;
  lang: string;
  params: Record<string, string>;
}

async function pickTemplate(driver: DriverRow): Promise<PickedTemplate | null> {
  const lang = (driver.lang || "hi").toLowerCase();
  if (lang !== "hi" && lang !== "kn") return null; // only hi/kn are approved
  const name = driver.name || "bhai";
  const today = istDateString();
  const yesterday = istDateString(new Date(Date.now() - 24 * 60 * 60 * 1000));
  const hour = istHour();
  const day = istDay();

  // Helper: cooldown OK?
  const cooldownOk = async (rule: TemplateRule) => {
    const last = await lastTemplateSentAt(driver.id, rule.name);
    if (!last) return true;
    const days = (Date.now() - last.getTime()) / (24 * 60 * 60 * 1000);
    return days >= rule.cooldownDays;
  };

  // ---- P1: weekly summary, Sunday 18:30–19:30 IST ----
  if (day === 0 && hour === 18 && (await cooldownOk(RULES.saathi_weekly_summary))) {
    const t = await weekTotals(driver.id);
    if (t.earn > 0 || t.exp > 0) {
      return {
        name: "saathi_weekly_summary",
        lang,
        params: {
          "1": name,
          "2": t.earn.toLocaleString("en-IN"),
          "3": t.exp.toLocaleString("en-IN"),
          "4": (t.earn - t.exp).toLocaleString("en-IN"),
          "5": String(t.trips),
        },
      };
    }
  }

  // ---- P3: silent 3+ days, any waking hour, 30-day cooldown ----
  if (await cooldownOk(RULES.saathi_silent_3day)) {
    const lastIn = await lastInboundAt(driver.id);
    if (lastIn) {
      const daysSilent = (Date.now() - lastIn.getTime()) / (24 * 60 * 60 * 1000);
      if (daysSilent >= 3 && hour >= 10 && hour <= 19) {
        return { name: "saathi_silent_3day", lang, params: { "1": name } };
      }
    }
  }

  // ---- P5: log reminder evening, 21:00–21:59 IST, no log today ----
  if (hour === 21 && (await cooldownOk(RULES.saathi_log_reminder_evening))) {
    const logged = await hasLogOnDate(driver.id, today);
    if (!logged) {
      return { name: "saathi_log_reminder_evening", lang, params: { "1": name } };
    }
  }

  // ---- P4: log reminder morning, 07:00–08:59 IST, no log yesterday ----
  if ((hour === 7 || hour === 8) && (await cooldownOk(RULES.saathi_log_reminder_morning))) {
    const loggedYday = await hasLogOnDate(driver.id, yesterday);
    if (!loggedYday) {
      return { name: "saathi_log_reminder_morning", lang, params: { "1": name } };
    }
  }

  return null;
}

// ============================================
// Send + persist
// ============================================
async function sendTemplate(orgId: string, driver: DriverRow, picked: PickedTemplate): Promise<boolean> {
  try {
    const r = await sendWhatsappMessage(orgId, {
      to: driver.phone,
      type: "template",
      templateName: picked.name,
      templateLanguage: picked.lang,
      templateParams: picked.params,
    });
    if (!r.success) {
      console.error(`[Saathi-tpl] send fail driver=${driver.id} tpl=${picked.name}:`, r.errorMessage);
      return false;
    }
    // Render the body locally for the coach_messages log so support can read it.
    const rendered = renderTemplate(picked);
    await db.insert(coachMessages).values({
      driverId: driver.id,
      role: "coach",
      type: "text",
      content: rendered,
      source: "whatsapp",
      whatsappMessageId: r.messageId || null,
      model: "template",
      tokensCost: "0",
      metadata: { template: picked.name, lang: picked.lang, params: picked.params },
    });
    return true;
  } catch (e: any) {
    console.error(`[Saathi-tpl] send error driver=${driver.id} tpl=${picked.name}:`, e?.message || e);
    return false;
  }
}

// Local renderer mirrors scripts/saathi-templates.json bodies. Used only for
// the coach_messages audit log — Meta uses its own approved copy.
function renderTemplate(picked: PickedTemplate): string {
  const { name, lang, params } = picked;
  const bodies: Record<string, Record<string, string>> = {
    saathi_log_reminder_evening: {
      hi: "भाई {1}, आज का हिसाब बता दे? 2 मिनट लगेगा — कितना कमाया, कितना खर्चा।",
      kn: "ಅಣ್ಣ {1}, ಇವತ್ತಿನ ಲೆಕ್ಕ ಹೇಳ್ತೀಯಾ? 2 ನಿಮಿಷ ಸಾಕು — ಎಷ್ಟು ಸಂಪಾದನೆ, ಎಷ್ಟು ಖರ್ಚು.",
    },
    saathi_log_reminder_morning: {
      hi: "सुप्रभात भाई {1} ☀️ कल का हिसाब बंद करना है — कल कितना कमाया, कितना खर्चा हुआ?",
      kn: "ಶುಭೋದಯ ಅಣ್ಣ {1} ☀️ ನಿನ್ನೆಯ ಲೆಕ್ಕ ಮುಚ್ಚಬೇಕು — ನಿನ್ನೆ ಎಷ್ಟು ಸಂಪಾದಿಸಿದೆ, ಎಷ್ಟು ಖರ್ಚಾಯಿತು?",
    },
    saathi_weekly_summary: {
      hi: "भाई {1}, पिछले 7 दिन का हिसाब 📒\nकमाई: ₹{2}\nखर्चा: ₹{3}\nनेट: ₹{4}\n{5} trips इस हफ्ते। चल, अगला हफ्ता और बढ़िया।",
      kn: "ಅಣ್ಣ {1}, ಕಳೆದ 7 ದಿನದ ಲೆಕ್ಕ 📒\nಸಂಪಾದನೆ: ₹{2}\nಖರ್ಚು: ₹{3}\nಒಟ್ಟು: ₹{4}\n{5} trips ಈ ವಾರ. ಮುಂದಿನ ವಾರ ಇನ್ನೂ ಚೆನ್ನಾಗಿ.",
    },
    saathi_silent_3day: {
      hi: "भाई {1}, 3 दिन से बात नहीं हुई। सब ठीक है? गाड़ी, तबीयत, घर — सब ठीक चल रहा है?",
      kn: "ಅಣ್ಣ {1}, 3 ದಿನದಿಂದ ಮಾತಾಡಿಲ್ಲ. ಎಲ್ಲ ಚೆನ್ನಾಗಿದೆಯಾ? ಗಾಡಿ, ಆರೋಗ್ಯ, ಮನೆ — ಎಲ್ಲ ಸರಿಯಾಗಿದೆಯಾ?",
    },
    saathi_milestone: {
      hi: "भाई {1}, इस महीने ₹{2} बचाया तूने 🎯 {3} के सपने की तरफ पहला कदम। शाबाश।",
      kn: "ಅಣ್ಣ {1}, ಈ ತಿಂಗಳು ₹{2} ಉಳಿಸಿದೆ 🎯 {3} ಕನಸಿನತ್ತ ಮೊದಲ ಹೆಜ್ಜೆ. ಇನ್ನೂ ಹೀಗೆ ಒಳ್ಳೆಯದಾಗಲಿ.",
    },
  };
  let body = bodies[name]?.[lang] || `[${name}]`;
  for (const [k, v] of Object.entries(params)) {
    body = body.replaceAll(`{${k}}`, v);
  }
  return body;
}

// ============================================
// Main tick (call from cron, every 30 min)
// ============================================
export async function runSaathiTemplateTick(): Promise<{ sent: number; muted: number; quiet: boolean }> {
  if (inQuietHours()) {
    return { sent: 0, muted: 0, quiet: true };
  }
  const orgId = await getSaathiOrgId();
  if (!orgId) return { sent: 0, muted: 0, quiet: false };

  const driverRows = await db
    .select({
      id: drivers.id,
      phone: drivers.phoneNumber,
      name: drivers.name,
      lang: drivers.preferredLanguage,
    })
    .from(drivers)
    .where(and(eq(drivers.whatsappOnly, true), eq(drivers.isActive, true)));

  let sent = 0;
  let muted = 0;
  for (const d of driverRows) {
    if (await isMuted(d.id)) {
      muted++;
      continue;
    }
    const picked = await pickTemplate(d);
    if (!picked) continue;
    const ok = await sendTemplate(orgId, d, picked);
    if (ok) sent++;
  }
  console.log(
    `[Saathi-tpl] tick istHour=${istHour()} drivers=${driverRows.length} sent=${sent} muted=${muted}`,
  );
  return { sent, muted, quiet: false };
}

// Convenience for ad-hoc admin use / tests
export async function sendOneTemplateToDriver(
  driverId: string,
  templateName: TemplateName,
  params: Record<string, string>,
  lang: "hi" | "kn",
): Promise<boolean> {
  const orgId = await getSaathiOrgId();
  if (!orgId) return false;
  const [d] = await db
    .select({ id: drivers.id, phone: drivers.phoneNumber, name: drivers.name, lang: drivers.preferredLanguage })
    .from(drivers)
    .where(eq(drivers.id, driverId))
    .limit(1);
  if (!d) return false;
  return sendTemplate(orgId, d, { name: templateName, lang, params });
}
